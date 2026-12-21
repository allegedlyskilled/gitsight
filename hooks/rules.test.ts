import { expect, test } from 'claude-code/testing'

import { gitCalls, groupOf, isBranchName, isCoveredBySave, isHeadLocal, isPlain, isProtected, newBranchName, repoAt, rewrittenRange, withPrefix } from './rules'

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

test('a reset that moves the branch asks whatever trails it', () => {
  const g = (command: string) => gitCalls(command, '/w').map(c => groupOf(c.args))

  for (const tail of ['', ' 2>&1 | tail -1', ' > /dev/null', ' >/dev/null 2>&1', ' &', ' # undo it', ' --']) {
    expect(g(`git reset HEAD~1${tail}`)).toEqual(['history'])
  }
  expect(g('git reset \\\n  HEAD~1')).toEqual(['history'])
  expect(g('git reset $(git rev-parse HEAD~1)')).toEqual(['history'])
  expect(g('git commit -m "a > b" --amend')).toEqual(['history'])
})

test('a discard a save point covers, and the ones it does not', () => {
  const s = (cmd: string) => isCoveredBySave(cmd.split(' '))

  for (const cmd of ['restore a.ts', 'restore -SW .', 'restore --staged --worktree a.ts', 'checkout -- a.ts', 'checkout .', 'checkout -f', 'reset --hard', 'reset -q --hard HEAD', 'clean -fd', 'clean -f -d src']) {
    expect([cmd, s(cmd)]).toEqual([cmd, true])
  }
  for (const cmd of ['clean -fdx', 'clean -fX', 'clean -ffd', 'clean -f -f', 'stash drop', 'stash clear', 'reset --hard HEAD~1', 'reset --hard origin/main', 'restore --source=dev .env', 'restore -s dev .env', 'checkout dev -- .env', 'checkout -f dev', 'switch -f dev', 'rebase main', 'push']) {
    expect([cmd, s(cmd)]).toEqual([cmd, false])
  }
})

test('calls that only move the branch they run on', () => {
  const l = (cmd: string) => isHeadLocal(cmd.split(' '))

  for (const cmd of ['commit --amend --no-edit', 'reset --hard HEAD~2', 'reset HEAD~1', 'rebase origin/main', 'merge main', 'cherry-pick abc', 'revert abc', 'clean -fdx', 'restore .', 'checkout -- a.ts']) {
    expect([cmd, l(cmd)]).toEqual([cmd, true])
  }
  for (const cmd of ['rebase main topic', 'rebase --onto a b', 'rebase --update-refs main', 'filter-branch --all', 'filter-repo', 'stash drop', 'stash clear', 'push', 'switch -f dev', 'checkout -f dev', 'branch -D dev']) {
    expect([cmd, l(cmd)]).toEqual([cmd, false])
  }
})

test('a command is plain only when each git call surely runs in the folder it seems to', () => {
  for (const cmd of ['git restore .', 'cd app && git restore . && git clean -fd', 'cd app\ngit reset --hard 2>&1 | tail -3', 'git -C app restore . >/dev/null', 'npm test; git checkout -- a.ts']) {
    expect([cmd, isPlain(cmd)]).toEqual([cmd, true])
  }
  for (const cmd of ['cd $X && git restore .', '(cd app && git restore .)', 'cd app | git restore .', 'cd app || git restore .', 'test -d app && cd app; git restore .', 'for d in a; do cd $d; git restore .; done', 'cd; git restore .', 'cd - && git restore .', 'cd ~/app && git restore .', 'pushd app; git restore .', 'GIT_DIR=/x/.git git reset --hard', 'git --work-tree=/x restore .', 'git -c core.worktree=/x restore .', 'bash -c "git restore ."', 'cd app & git restore .']) {
    expect([cmd, isPlain(cmd)]).toEqual([cmd, false])
  }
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
