import { expect, test } from 'claude-code/testing'

import { gitCalls, groupOf, isBranchName, isProtected, newBranchName, repoAt, withPrefix } from './rules'

test('finds the git calls in a shell command and the folder each runs in', () => {
  const calls = gitCalls('cd app && git add -A && git -C ../lib commit -m "x; y" | cat; FOO=1 git push', '/w')

  expect(calls.map(c => [c.dir, c.args[0]])).toEqual([
    ['/w/app', 'add'],
    ['/w/lib', 'commit'],
    ['/w/app', 'push'],
  ])
  expect(gitCalls('ls && echo git push', '/w')).toEqual([])
})

test('sorts git calls into rule groups', () => {
  const g = (cmd: string) => groupOf(cmd.split(' '))

  expect(g('push')).toBe('push')
  expect(g('push --force-with-lease')).toBe('forcePush')
  expect(g('push origin +main')).toBe('forcePush')
  expect(g('commit -m x')).toBe('commit')
  expect(g('commit --amend')).toBe('history')
  expect(g('reset --hard HEAD')).toBe('discard')
  expect(g('reset HEAD~1')).toBe('history')
  expect(g('reset -- a.ts')).toBe(null)
  expect(g('restore --staged a.ts')).toBe(null)
  expect(g('restore a.ts')).toBe('discard')
  expect(g('checkout -- a.ts')).toBe('discard')
  expect(g('checkout dev')).toBe('branch')
  expect(g('clean -fd')).toBe('discard')
  expect(g('clean -n')).toBe(null)
  expect(g('rebase main')).toBe('history')
  expect(g('status')).toBe(null)
  expect(g('add -A')).toBe(null)
  expect(g('stash drop')).toBe('discard')
  expect(g('stash')).toBe(null)
})

test('protected branch patterns and the innermost repo', () => {
  expect(isProtected(['main', 'release/*'], 'main')).toBe(true)
  expect(isProtected(['main', 'release/*'], 'release/1.2')).toBe(true)
  expect(isProtected(['main'], 'mainline')).toBe(false)
  expect(repoAt(['/w', '/w/app'], '/w/app/src/a.ts')).toBe('/w/app')
  expect(repoAt(['/w/app'], '/w/apple/x')).toBe(undefined)
})

test('branch-creating calls, their new name, and the prefix', () => {
  const g = (cmd: string) => groupOf(cmd.split(' '))

  expect(g('switch -c fix-login')).toBe('newBranch')
  expect(g('checkout -b fix-login main')).toBe('newBranch')
  expect(g('branch fix-login')).toBe('newBranch')
  expect(g('worktree add -b fix ../wt')).toBe('newBranch')
  expect(g('branch -d old')).toBe('branch')
  expect(g('branch')).toBe(null)
  expect(g('switch main')).toBe('branch')
  expect(newBranchName('checkout -b fix-login main'.split(' '))).toBe('fix-login')
  expect(newBranchName('branch -a'.split(' '))).toBe(null)
  expect(withPrefix('dev/*', 'fix')).toBe('dev/fix')
  expect(withPrefix('dev/', 'dev/fix')).toBe('dev/fix')
  expect(withPrefix('', 'fix')).toBe('fix')
  expect(isBranchName('dev/fix-1')).toBe(true)
  expect(isBranchName('a b')).toBe(false)
})
