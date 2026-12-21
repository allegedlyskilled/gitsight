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

// Text handed to another shell is code even inside quotes, and $'...' has quoting rules of its
// own: with either in it, a command is cut at every separator, so nothing in it is missed.
const OTHER_SHELL = /\$'|\b(eval|(ba|z|da|k|fi)?sh)\b/
const HEREDOC = /(?<!<)<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1([^\n]*)\n([\s\S]*?)\n[ \t]*\2[ \t]*(?=\n|\)|$)/g
const SEPARATOR = /&&|\|\||[;|\n]/g
// An escaped character, a comment, a quoted string or a separator, whichever comes first.
const PIECE = /\\[\s\S]|(?<=^|[\s;&|])#[^\n]*|"(?:[^"\\]|\\[\s\S])*"|'[^']*'|&&|\|\||[;|\n]/g

// A shell command cut into its simple commands. A separator in a quoted string, a comment or a
// heredoc is text, so a commit message or a grep pattern naming a git command is not a call.
function segments(command: string): string[] {
  if (OTHER_SHELL.test(command)) return command.split(SEPARATOR)
  // A heredoc with an unquoted end mark, and a "string", still run what is in $( ) or backticks.
  const runs = (text: string) => /\$\(|`/.test(text)
  const text = command.replace(HEREDOC, (all, quote: string, _end, rest: string, body: string) => (quote || !runs(body) ? `<<_${rest}\n` : all))
  const out: string[] = []
  let from = 0
  const cut = (at: number, length: number) => {
    out.push(text.slice(from, at))
    from = at + length
  }
  for (const m of text.matchAll(PIECE)) {
    if (/^(&&|\|\||[;|\n])$/.test(m[0])) cut(m.index, m[0].length)
    else if (m[0].startsWith('"') && runs(m[0])) for (const s of m[0].matchAll(SEPARATOR)) cut(m.index + s.index, s[0].length)
  }

  return [...out, text.slice(from)]
}

// Splits a shell command into the git calls it makes, each with the folder it runs in
// (following `cd` and `git -C`).
// shortcut: reads the command text only; git run inside a script, an alias or `sh -c "..."`
// is not seen. Upgrade by also checking the repo's state after the call if that matters.
export function gitCalls(command: string, cwd: string): GitCall[] {
  const calls: GitCall[] = []
  let dir = cwd
  for (const segment of segments(command)) {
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
      return movesBranch(rest) ? 'history' : null
    case 'clean':
      return (rest.includes('--') ? rest.slice(0, rest.indexOf('--')) : rest).some(a => a === '--dry-run' || /^-[a-z]*n[a-z]*$/i.test(a)) ? null : 'discard'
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
      // Carries on with a step that was already let through.
      return has('--continue') ? null : 'history'
    default:
      return null
  }
}

// Whether a soft or mixed reset names a commit. One name may be a ref; two are a ref and a path,
// which only unstages the path, unless the shell has yet to fill one of them in.
function movesBranch(rest: readonly string[]): boolean {
  const names = rest.filter(a => !a.startsWith('-'))
  const dashes = rest.indexOf('--')
  if (names.some(a => /[$`]/.test(a))) return true
  return names.length === 1 && (dashes < 0 || dashes === rest.length - 1)
}

// A discard whose loss a save point of the working tree brings back. Left out, so they ask:
// ignored files and nested repos (clean -x, -ff), stashes, files taken from another commit (they
// can overwrite an ignored one), and anything that moves the branch.
export function isCoveredBySave(args: readonly string[]): boolean {
  const [sub, ...rest] = args
  const dashes = rest.indexOf('--')
  const flags = (dashes < 0 ? rest : rest.slice(0, dashes)).filter(a => a.startsWith('-'))
  const first = rest.find(a => a === '--' || !a.startsWith('-'))
  const only = (allowed: RegExp) => flags.every(f => allowed.test(f))
  switch (sub) {
    case 'restore':
      return only(/^(-[SWq]+|--staged|--worktree|--quiet)$/)
    case 'checkout':
      return only(/^(-[fq]+|--force|--quiet)$/) && (first === undefined ? flags.length > 0 : first === '--' || first === '.')
    case 'reset':
      return flags.includes('--hard') && only(/^(--hard|-q|--quiet)$/) && dashes < 0 && rest.every(a => a.startsWith('-') || a === 'HEAD')
    case 'clean':
      return only(/^(-[fdq]+|--force|--quiet)$/) && flags.join('').replace('--force', 'f').split('f').length === 2
    default:
      return false
  }
}

// A discard or history call that touches only the checkout it runs in and the branch checked out
// there. Stashes and other branches belong to every worktree of the repo.
export function isHeadLocal(args: readonly string[]): boolean {
  const [sub = '', ...rest] = args
  const names = rest.filter(a => !a.startsWith('-'))
  if (sub === 'rebase') return names.length <= 1 && !rest.some(a => /^(--onto|--update-refs|--exec|-x|--root)/.test(a))
  if (sub === 'checkout') return isCoveredBySave(args)
  if (sub === 'commit') return rest.includes('--amend')
  return ['reset', 'clean', 'restore', 'merge', 'cherry-pick', 'revert', 'am'].includes(sub)
}

// Whether each git call in a command surely runs, in the folder gitCalls gives it. Anything that
// could move it elsewhere (a subshell, a loop, a variable, a cd that may be skipped) says no.
export function isPlain(command: string): boolean {
  if (OTHER_SHELL.test(command) || /[\\`$(){}]|\b(do|then|else|elif|pushd|popd|alias|function|case)\b|\bGIT_|--git-dir|--work-tree|\s-c\s/.test(command)) return false
  if (/(^|[^&>])&(?![&>])/.test(command)) return false
  const cds = command.match(/\bcd\b/g)?.length ?? 0
  return cds === 0 || (cds === 1 && /^\s*cd\s+[^\s~-][^\s;&|]*\s*(&&|;|\n)/.test(command))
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
  let isTarget = false
  for (const m of segment.matchAll(/"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g)) {
    const bare = m[3]
    if (isTarget) {
      isTarget = false
      continue
    }
    // Not arguments: a comment, a line continuation, a trailing & and redirections.
    if (bare?.startsWith('#')) break
    if (bare === '\\' || bare === '&') continue
    const redirect = bare === undefined ? null : /^(?:\d*|&)(?:>>?|<{1,3})(.*)$/.exec(bare)
    if (redirect) {
      isTarget = redirect[1] === ''
      continue
    }
    out.push(m[1] ?? m[2] ?? bare ?? '')
  }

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
