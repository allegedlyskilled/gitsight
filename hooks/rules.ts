import type { GitGroup, RepoRules } from '../types'

export const GROUPS: { id: GitGroup; label: string; note: string }[] = [
  { id: 'commit', label: 'Commit', note: 'git commit' },
  { id: 'push', label: 'Push', note: 'git push' },
  { id: 'forcePush', label: 'Force push', note: 'push --force, --force-with-lease, +refspec' },
  { id: 'discard', label: 'Discard changes', note: 'reset --hard, clean, checkout -- <path>, restore, stash drop/clear' },
  { id: 'newBranch', label: 'Create branches', note: 'switch -c, checkout -b, branch <name>, worktree add -b' },
  { id: 'branch', label: 'Switch or delete branches', note: 'switch, checkout <branch>, branch -d/-D/-m' },
  { id: 'history', label: 'Rewrite or merge history', note: 'rebase, merge, cherry-pick, revert, commit --amend, reset <ref>' },
]

// Gentle by default: Claude may commit and switch branches, asks before anything that
// leaves the machine or loses work, and never force-pushes.
export const DEFAULT_RULES: RepoRules = {
  isWritable: true,
  protected: [],
  branchPrefix: '',
  git: { commit: 'allow', newBranch: 'ask', push: 'ask', forcePush: 'block', discard: 'ask', branch: 'allow', history: 'ask' },
}

export type GitCall = { dir: string; args: string[]; text: string }

// Splits a shell command into the git calls it makes, each with the folder it runs in
// (following `cd` and `git -C`).
// shortcut: reads the command text only; git run inside a script, an alias or `sh -c "..."`
// is not seen. Upgrade by also checking the repo's state after the call if that matters.
export function gitCalls(command: string, cwd: string): GitCall[] {
  const calls: GitCall[] = []
  let dir = cwd
  for (const segment of command.split(/&&|\|\||;|\||\n/)) {
    const words = tokens(segment)
    while (words.length > 0 && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[0]!)) words.shift()
    if (words[0] === 'cd' && words[1]) {
      dir = resolve(dir, words[1])
      continue
    }
    if (words[0] === 'sudo' || words[0] === 'command' || words[0] === 'exec') words.shift()
    if (words[0] !== 'git') continue
    let at = 1
    let here = dir
    // Global options before the subcommand.
    while (at < words.length && words[at]!.startsWith('-')) {
      const opt = words[at]!
      if (opt === '-C' && words[at + 1]) {
        here = resolve(here, words[at + 1]!)
        at += 2
      } else if (opt === '-c' || opt === '--git-dir' || opt === '--work-tree' || opt === '--namespace') {
        at += 2
      } else {
        at += 1
      }
    }
    calls.push({ dir: here, args: words.slice(at), text: segment.trim() })
  }

  return calls
}

// The rule group a git call falls in, or null for one that changes nothing Claude's rules
// cover (status, log, diff, add, fetch, stash push...).
export function groupOf(args: string[]): GitGroup | null {
  const [sub = '', ...rest] = args
  const has = (...flags: string[]) => rest.some(a => flags.includes(a))
  const paths = rest.includes('--') || rest.includes('.')
  switch (sub) {
    case 'push':
      return has('-f', '--force', '--force-with-lease', '--force-if-includes', '--mirror', '--delete', '-d') ||
        rest.some(a => a.startsWith('--force-with-lease=') || (a.startsWith('+') && a.length > 1))
        ? 'forcePush'
        : 'push'
    case 'commit':
      return has('--amend') ? 'history' : 'commit'
    case 'reset':
      if (has('--hard', '--merge', '--keep')) return 'discard'
      return rest.some(a => !a.startsWith('-')) && !rest.includes('--') ? 'history' : null
    case 'clean':
      return has('-n', '--dry-run') ? null : 'discard'
    case 'restore':
      return has('--staged', '-S') && !has('--worktree', '-W') ? null : 'discard'
    case 'checkout':
      if (has('-b', '-B')) return 'newBranch'
      if (paths || has('-f', '--force')) return 'discard'
      return rest.length > 0 ? 'branch' : null
    case 'stash':
      return rest[0] === 'drop' || rest[0] === 'clear' ? 'discard' : null
    case 'switch':
      if (has('-c', '-C', '--create', '--force-create')) return 'newBranch'
      return has('--discard-changes', '-f', '--force') ? 'discard' : 'branch'
    case 'worktree':
      return rest[0] === 'add' && rest.some(a => a === '-b' || a === '-B') ? 'newBranch' : null
    case 'branch':
      if (newBranchName(args) !== null) return 'newBranch'
      return has('-d', '-D', '--delete', '-m', '-M', '--move', '-f', '--force') ? 'branch' : null
    case 'rebase':
    case 'merge':
    case 'cherry-pick':
    case 'revert':
    case 'am':
    case 'filter-branch':
    case 'filter-repo':
      return 'history'
    default:
      return null
  }
}

// The commits a history call rewrites or drops, as `git rev-list` arguments: an amend's HEAD,
// a soft or mixed reset's `<ref>..HEAD`, a plain `rebase <upstream>`'s range. Null for any
// other call or form (merge, -i, --onto, a second branch...), which keeps asking.
export function rewrittenRange(args: readonly string[]): string[] | null {
  const [sub, ...rest] = args
  const refs = rest.filter(a => !a.startsWith('-'))
  const flags = rest.filter(a => a.startsWith('-'))
  if (sub === 'commit' && flags.includes('--amend')) return ['-1', 'HEAD']
  // A path given without `--` fails as a ref, and a failure asks.
  if (sub === 'reset' && flags.every(f => ['--soft', '--mixed', '-q', '--quiet'].includes(f)) && refs.length <= 1) {
    return [`${refs[0] ?? 'HEAD'}..HEAD`]
  }
  if (sub === 'rebase' && flags.length === 0 && refs.length === 1) return [`${refs[0]}..HEAD`]
  return null
}

// The name a branch-creating call gives the new branch, or null when it creates none.
export function newBranchName(args: readonly string[]): string | null {
  const [sub, ...rest] = args
  const after = (...flags: string[]) => {
    const i = rest.findIndex(a => flags.includes(a))
    return i >= 0 ? (rest[i + 1] ?? null) : null
  }
  if (sub === 'switch') return after('-c', '-C', '--create', '--force-create')
  if (sub === 'checkout') return after('-b', '-B')
  if (sub === 'worktree' && rest[0] === 'add') return after('-b', '-B')
  if (sub === 'branch') {
    // A bare `git branch <name> [start]`: any flag means a listing, a delete, a move...
    if (rest.length === 0 || rest.some(a => a.startsWith('-'))) return null
    return rest[0] ?? null
  }
  return null
}

// `dev/*` and `dev/` both mean the prefix `dev/`.
export function withPrefix(prefix: string, name: string): string {
  const p = prefix.trim().replace(/\*$/, '')
  return p && !name.startsWith(p) ? `${p}${name}` : name
}

// git's own rules, roughly: no spaces, no control or special characters, no `..`.
export function isBranchName(name: string): boolean {
  return /^[A-Za-z0-9._\/-]+$/.test(name) && !name.includes('..') && !name.startsWith('-') && !name.endsWith('/') && !name.endsWith('.lock')
}

// `main`, `release/*`: a trailing `*` matches any rest of the name.
export function isProtected(patterns: readonly string[], branch: string): boolean {
  return patterns.some(p => (p.endsWith('*') ? branch.startsWith(p.slice(0, -1)) : branch === p))
}

// The innermost of `repos` holding `path`: a checkout nested in another wins.
export function repoAt(repos: readonly string[], path: string): string | undefined {
  return repos.filter(r => path === r || path.startsWith(`${r}/`)).sort((a, b) => b.length - a.length)[0]
}

function tokens(segment: string): string[] {
  const out: string[] = []
  for (const m of segment.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3] ?? '')
  return out
}

function resolve(from: string, to: string): string {
  const parts = (to.startsWith('/') ? to : `${from}/${to}`).split('/')
  const out: string[] = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') out.pop()
    else out.push(part)
  }

  return `/${out.join('/')}`
}
