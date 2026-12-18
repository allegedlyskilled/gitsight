import { expect, test } from 'claude-code/testing'

import { applyKey, applyKeyToSelection, layout } from './editor'
import { orderBands, pushLabel } from './register'
import { fileCounts, fitLeft, middle, commitText, parseGraph, parsePrs, parseStatus, prStatus, summary, wrapLines, wrappedRows } from './parse'

test('status: branch with upstream, ahead and behind, staged, renamed and untracked files', () => {
  const out = [
    '## dev/new...origin/dev/new [ahead 2, behind 1]',
    'M  src/a.ts',
    ' M src/b.ts',
    'MM src/c.ts',
    'R  new name.ts',
    'old name.ts',
    '?? notes.md',
    '',
  ].join('\0')
  const s = parseStatus(out)

  expect(s.branch).toBe('dev/new')
  expect(s.upstream).toBe('origin/dev/new')
  expect(s.ahead).toBe(2)
  expect(s.behind).toBe(1)
  expect(s.staged.map(f => `${f.code} ${f.path}`)).toEqual(['M src/a.ts', 'M src/c.ts', 'R new name.ts'])
  expect(s.changes.map(f => `${f.code} ${f.path}`)).toEqual(['M src/b.ts', 'M src/c.ts', 'U notes.md'])
})

test('status: no upstream, detached HEAD and a fresh repo', () => {
  expect(parseStatus('## main\0').upstream).toBe(null)
  expect(parseStatus('## HEAD (no branch)\0').branch).toBe('HEAD (detached)')
  expect(parseStatus('## No commits yet on main\0').branch).toBe('main')
})

test('graph: commit rows and lane-only rows', () => {
  const lines = parseGraph('* \x01abc1234\t (HEAD -> main, origin/main)\tFix it\tAda\n|\\  \n| * \x01def5678\t\tSide\tBo\n')

  expect(lines[0]).toEqual({ lanes: '* ', sha: 'abc1234', refs: '(HEAD -> main, origin/main)', subject: 'Fix it', author: 'Ada' })
  expect(lines[1]?.subject).toBe('')
  expect(lines[2]?.lanes).toBe('| * ')
})

const REPO = { name: 'app', path: '/x/app', branch: 'main', upstream: 'origin/main', ahead: 2, behind: 1, staged: [], changes: [{ path: 'a', code: 'M' }] }

test('repo text: prompt glyphs, zero file counts left out', () => {
  expect(summary(REPO)).toBe('app  ·  main  ·  ⇣1 ⇡2  ·  !1')
  expect(summary({ ...REPO, ahead: 0, behind: 0, changes: [] })).toBe('app  ·  main  ·  ⇣0 ⇡0')
  expect(summary({ ...REPO, upstream: null, changes: [] })).toBe('app  ·  main  ·  unpublished')
  expect(fileCounts({ ...REPO, staged: [{ path: 'b', code: 'A' }], changes: [{ path: 'a', code: 'M' }, { path: 'n', code: 'U' }] })).toBe('+1 !1 ?1')
})

test('long names: the branch loses its middle, counts give way first', () => {
  expect(middle('dev/place-rewrite-q7w2', 12)).toBe('dev/pl…-q7w2')
  expect(middle('main', 12)).toBe('main')
  const wide = fitLeft('app', 'dev/place-rewrite-q7w2', '⇣0 ⇡1', '+1 !2', 60)
  expect(wide).toEqual({ branch: 'dev/place-rewrite-q7w2', sync: '⇣0 ⇡1', counts: '+1 !2' })
  const narrow = fitLeft('app', 'dev/place-rewrite-q7w2', '⇣0 ⇡1', '+1 !2', 34)
  expect(narrow.counts).toBe('')
  expect(narrow.sync).toBe('⇣0 ⇡1')
  expect(narrow.branch).toMatch(/^dev\/.*….*q7w2$/)
  expect(fitLeft('app', 'dev/place-rewrite-q7w2', '⇣0 ⇡1', '+1 !2', 14).branch.length).toBe(8)
})

test('a wrapping row counts the lines it takes', () => {
  expect(wrappedRows([], 2, 20)).toBe(1)
  expect(wrappedRows([9, 9], 2, 20)).toBe(1)
  expect(wrappedRows([9, 10], 2, 20)).toBe(2)
  expect(wrappedRows([30, 5, 5], 2, 20)).toBe(2)
})

test('a long commit message line breaks at spaces to fit the box', () => {
  expect(wrapLines('Subject\n\nAdds a pane that shows the repo status and its changes', 20)).toBe(
    'Subject\n\nAdds a pane that\nshows the repo\nstatus and its\nchanges',
  )
  expect(wrapLines('short', 20)).toBe('short')
})

test('gh PR rows: checks fold to one state, review and draft read in words', () => {
  const pr = (rollup: object[], extra: object = {}) =>
    JSON.stringify([{ number: 12, title: 'T', headRefName: 'dev/x', baseRefName: 'main', isDraft: false, reviewDecision: 'APPROVED', url: 'u', author: { login: 'a' }, statusCheckRollup: rollup, ...extra }])
  const done = (conclusion: string) => ({ __typename: 'CheckRun', status: 'COMPLETED', conclusion })

  const [passing] = parsePrs(pr([done('SUCCESS'), done('SKIPPED')]))
  expect(passing).toMatchObject({ number: 12, head: 'dev/x', base: 'main', checks: 'pass' })
  expect(prStatus(passing!)).toBe('✓ · approved')
  expect(prStatus(parsePrs(pr([done('SUCCESS'), done('FAILURE')]))[0]!)).toBe('✗ 1 failing · approved')
  expect(parsePrs(pr([{ __typename: 'CheckRun', status: 'IN_PROGRESS', conclusion: null }]))[0]?.checks).toBe('pending')
  expect(prStatus(parsePrs(pr([], { isDraft: true }))[0]!)).toBe('draft')
})

test('re-flowing a message joins a body paragraph broken at an older width, and keeps lists', () => {
  expect(wrapLines('Subject\n\nAdds a pane\nthat shows\n\n- one\n- two', 40)).toBe('Subject\n\nAdds a pane that shows\n\n- one\n- two')
})

test('a long subject is broken to fit the box but committed as one line', () => {
  const shown = wrapLines('Add a plugin for git status, graph and band\n\nBody line', 20)
  expect(shown).toBe('Add a plugin for git\nstatus, graph and\nband\n\nBody line')
  expect(commitText(shown)).toBe('Add a plugin for git status, graph and band\n\nBody line')
  expect(commitText('Just a subject')).toBe('Just a subject')
})

test('the message editor soft-wraps at spaces and edits like a text box', () => {
  expect(layout('one two three', 7).map(r => 'one two three'.slice(r.start, r.end))).toEqual(['one two', 'three'])
  expect(layout('abcdefghij', 4).length).toBe(3)

  expect(applyKey('ab', 2, { key: 'c' }, 20)).toEqual({ text: 'abc', cursor: 3 })
  expect(applyKey('abc', 1, { key: 'backspace' }, 20)).toEqual({ text: 'bc', cursor: 0 })
  // Enter writes a line; Ctrl+Enter, Ctrl+J or Alt+Enter commits.
  expect(applyKey('a', 1, { key: 'return' }, 20)).toEqual({ text: 'a\n', cursor: 2 })
  expect(applyKey('a', 1, { key: 'return', ctrl: true }, 20)).toBe('submit')
  expect(applyKey('a', 1, { key: 'j', ctrl: true }, 20)).toBe('submit')
  expect(applyKey('a', 1, { key: 'return', meta: true }, 20)).toBe('submit')
  expect(applyKey('one two', 7, { key: 'backspace', ctrl: true }, 20)).toEqual({ text: 'one ', cursor: 4 })
  // Up keeps the column on the row above.
  expect(applyKey('abc\ndef', 6, { key: 'up' }, 20)).toEqual({ text: 'abc\ndef', cursor: 2 })
  // Several characters at once (a paste) go in whole.
  expect(applyKey('', 0, { key: 'pasted\r\ntext' }, 20)).toEqual({ text: 'pasted\ntext', cursor: 11 })
})

test('typing over a selection replaces it; backspace deletes it; arrows ignore it', () => {
  expect(applyKeyToSelection('hello world', [0, 5], { key: 'H' }, 40)).toEqual({ text: 'H world', cursor: 1 })
  expect(applyKeyToSelection('hello world', [5, 11], { key: 'backspace' }, 40)).toEqual({ text: 'hello', cursor: 5 })
  expect(applyKeyToSelection('hello', [0, 2], { key: 'left' }, 40)).toBeNull()
})

test('the push button says what pushing will do, and hides with nothing to push', () => {
  expect(pushLabel({ upstream: null, ahead: 0, behind: 0 }, true)).toBe('[☁ Publish]')
  expect(pushLabel({ upstream: null, ahead: 0, behind: 0 }, false)).toBeNull()
  expect(pushLabel({ upstream: 'origin/main', ahead: 0, behind: 3 }, true)).toBeNull()
  expect(pushLabel({ upstream: 'origin/main', ahead: 2, behind: 0 }, true)).toBe('[↑ Push 2]')
  expect(pushLabel({ upstream: 'origin/main', ahead: 2, behind: 1 }, true)).toBe('[⇅ Pull 1, push 2]')
})

test('orderBands is idempotent, drops nothing, and leaves a list with none of ours alone', () => {
  const rows = (names: string[]) => names.map(plugin => ({ plugin }))
  const names = (rs: { plugin: string }[]) => rs.map(r => r.plugin)
  for (const input of [['threads', 'gitsight', 'ponytail'], ['gitsight', 'a', 'threads', 'b'], ['a', 'b']]) {
    const once = orderBands(rows(input))
    expect(names(once).slice().sort()).toEqual(input.slice().sort())
    expect(names(orderBands(once))).toEqual(names(once))
  }
  expect(names(orderBands(rows(['threads', 'gitsight', 'ponytail'])))).toEqual(['ponytail', 'gitsight', 'threads'])
  expect(names(orderBands(rows(['b', 'a'])))).toEqual(['b', 'a'])
})
