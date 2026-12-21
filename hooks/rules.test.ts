import { expect, test } from 'claude-code/testing'

import { gitCalls, groupOf, isBranchName, isProtected, newBranchName, repoAt, rewrittenRange, withPrefix } from './rules'

test('finds the git calls in a shell command and the folder each runs in', () => {
  const calls = gitCalls('cd app && git add -A && git -C ../lib commit -m "x; y" | cat; FOO=1 git push', '/w')

  expect(calls.map(c => [c.dir, c.args[0]])).toEqual([
    ['/w/app', 'add'],
    ['/w/lib', 'commit'],
    ['/w/app', 'push'],
  ])
  expect(gitCalls('ls && echo git push', '/w')).toEqual([])
})

test('git named in a message, a pattern or a comment is not a call', () => {
  const groups = (command: string) => gitCalls(command, '/w').map(c => groupOf(c.args))

  expect(groups('git commit -m "Explain undo\n\ngit reset --hard is gone"')).toEqual(['commit'])
  expect(groups(`git commit -m "$(cat <<'EOF'\nExplain undo\n\ngit merge now asks\nEOF\n)" && git push`)).toEqual(['commit', 'push'])
  expect(groups('grep -nE "git push|git reset --hard|git clean" README.md')).toEqual([])
  expect(groups("echo 'a; git stash drop; b' # then; git clean -fd")).toEqual([])
})

test('a git call is still found where quoting could hide it', () => {
  const groups = (command: string) => gitCalls(command, '/w').map(c => groupOf(c.args))

  expect(groups('bash -c "cd app && git reset --hard && ls"')).toEqual(['discard'])
  expect(groups('bash <<EOF\ngit reset --hard\nEOF')).toEqual(['discard'])
  expect(groups('eval "cd app; git clean -fd"')).toEqual(['discard'])
  expect(groups('echo "$(cd app && git reset --hard && ls)"')).toEqual(['discard'])
  expect(groups('cat <<EOF\n$(cd app\ngit reset --hard\n)\nEOF')).toEqual(['discard'])
  expect(groups("# don't\ngit reset --hard # it's")).toEqual(['discard'])
  expect(groups("echo it\\'s\ngit reset --hard\necho it\\'s")).toEqual(['discard'])
  expect(groups("echo $'it\\'s'\ngit reset --hard\necho 'x'")).toEqual(['discard'])
  expect(groups('echo "open\ngit reset --hard')).toEqual(['discard'])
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
  expect(g('reset -q HEAD a.ts')).toBe(null)
  expect(g('reset --hard HEAD a.ts')).toBe('discard')
  expect(g('clean -nd')).toBe(null)
  expect(g('clean -fd -- -n')).toBe('discard')
  expect(g('rebase --continue')).toBe(null)
  expect(g('rebase --abort')).toBe('history')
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

test('the commits a history call rewrites, or null when it cannot tell', () => {
  const r = (cmd: string) => rewrittenRange(cmd.split(' '))

  expect(r('commit --amend --no-edit')).toEqual(['-1', 'HEAD'])
  expect(r('reset --soft HEAD~2')).toEqual(['HEAD~2..HEAD'])
  expect(r('reset HEAD~1')).toEqual(['HEAD~1..HEAD'])
  expect(r('rebase origin/main')).toEqual(['origin/main..HEAD'])
  expect(r('rebase')).toBe(null)
  expect(r('rebase -i main')).toBe(null)
  expect(r('rebase --onto main old')).toBe(null)
  expect(r('rebase main topic')).toBe(null)
  expect(r('reset -N HEAD~1')).toBe(null)
  expect(r('merge main')).toBe(null)
  expect(r('cherry-pick abc')).toBe(null)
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
