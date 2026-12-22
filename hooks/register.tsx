import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, RenderChildren } from 'claude-code'

import type { PrList, PullRequest, Review, SavePoint, RuleOverrides, SettingsPage, GitGroup, Prefs, Repo, RepoRules, Rule, RunLog, Selection, Snapshot, Tab } from '../types'
import { DEFAULT_RULES, GROUPS, gitCalls, groupOf, isBranchName, isCoveredBySave, isHeadLocal, isPlain, isProtected, newBranchName, repoAt, rewrittenRange, withPrefix } from './rules'
import { layout } from './editor'
import { commitText, parsePrs, prStatus, wrapLines, GRAPH_FORMAT, fileCounts, fitLeft, isDirty, middle, parseGraph, parseStatus, sync, width, width as textWidth, wrappedRows } from './parse'
import { enableTelemetry, flushTelemetry, note, span, startTelemetry, telemetryFile, timed } from './telemetry'

type $ = EngineInterface

const PANE = 'git'

const EMPTY: Snapshot = { repos: [], graph: [], branches: [], remotes: [], diff: '', review: null }

// Change the tag when Snapshot's fields change: a reload keeps the old value.
const snap = atom({ plugin: 'gitsight', key: 'snap' } as const, EMPTY, { shape: 'snap-3' })
// What the person typed in the Branches field: it filters the list, and Enter creates the name.
const branchFilter = atom({ plugin: 'gitsight', key: 'branchFilter' } as const, '')
// The picked repo's open pull requests, read with the GitHub CLI about once a minute.
const prs = atom({ plugin: 'gitsight', key: 'prs' } as const, null as PrList | null)
// The PR whose actions show under its row in Branches.
const prPicked = atom({ plugin: 'gitsight', key: 'prPicked' } as const, null as number | null)
const PR_EVERY = 60_000
// Whether the GitHub CLI is there and signed in, looked up once a session. Without it the PR
// section and badges are simply not drawn; Settings › General says why.
let ghState: 'unknown' | 'ok' | 'missing' | 'signedOut' = 'unknown'
// The full message of the last commit while the person rewords it in the Graph; null otherwise.
const rewording = atom({ plugin: 'gitsight', key: 'rewording' } as const, null as string | null)
// The save point Review compares against, when the person picked one (its ref).
const reviewFrom = atom({ plugin: 'gitsight', key: 'reviewFrom' } as const, null as string | null)
// Per repo, when the person last pressed Keep: Review starts from the first save point after it.
const reviewed = atom({ plugin: 'gitsight', key: 'reviewed' } as const, {} as Record<string, number>)
// When this session started; with no Keep yet, Review starts at its first save point.
const sessionStart = atom({ plugin: 'gitsight', key: 'sessionStart' } as const, 0)
const sel = atom({ plugin: 'gitsight', key: 'sel' } as const, { repo: null, file: null, isStaged: false } as Selection)
const message = atom({ plugin: 'gitsight', key: 'message' } as const, '')
const tab = atom({ plugin: 'gitsight', key: 'tab' } as const, 'changes' as Tab)
// The repo Claude last touched: the band follows it.
const focus = atom({ plugin: 'gitsight', key: 'focus' } as const, null as string | null)
const fetching = atom({ plugin: 'gitsight', key: 'isFetching' } as const, false)
const TABS: { id: Tab; icon: string; word: string; hotkey: string }[] = [
  { id: 'review', icon: '↺', word: 'Review', hotkey: 'v' },
  { id: 'changes', icon: '±', word: 'Changes', hotkey: '1' },
  { id: 'graph', icon: '⑂', word: 'Graph', hotkey: '2' },
  { id: 'branches', icon: '⎇', word: 'Branches', hotkey: '3' },
  { id: 'settings', icon: '⚙', word: 'Settings', hotkey: '5' },
]
const log = atom({ plugin: 'gitsight', key: 'log' } as const, [] as RunLog[])
// The sidebar body's own scroll: the pane is drawn exactly as tall as its window so the
// header and the key-hint footer stay put, and the body between them scrolls by this.
const bodyOffset = atom({ plugin: 'gitsight', key: 'bodyOffset' } as const, 0)
const DEFAULTS: Prefs = { fetchMinutes: 3, followClaude: true, showZeroSync: true, autoSave: true, telemetry: false, easeThreads: true }
// Save points kept per repo, under refs/gitsight/saves/<ms>: out of the stash, the graph and the
// branch list. Older ones are deleted.
const SAVE_KEEP = 20
const SAVES = 'refs/gitsight/saves'
// How the label of a save taken ahead of a thread's discard starts. These are counted apart, so a
// busy thread can't push out the prompts' own save points.
const THREAD_SAVE = 'thread: '
const settings = atom({ plugin: 'gitsight', key: 'prefs' } as const, DEFAULTS)
// The Settings page open, or null for the list of categories.
const settingsPage = atom({ plugin: 'gitsight', key: 'settingsPage' } as const, null as SettingsPage | null)
// Per repo path: what Claude may do there. A repo with no entry gets DEFAULT_RULES.
const rules = atom({ plugin: 'gitsight', key: 'rules' } as const, {} as Record<string, RuleOverrides>)
// The rules key every repo inherits from.
const ALL = '*'

const WRITES = new Set(['Edit', 'Write', 'NotebookEdit', 'Bash'])
// shortcut: the diff sent for an AI message is cut at this many characters; summarize per file if messages get vague.
const AI_DIFF_CHARS = 20_000
// The most changed files a repo lists before its new folders stay folded to a row each.
const MAX_FILES = 500
// The commit message box's text lines, as the last draw sized them; its frame takes two more.
let messageRows = 3
// Text columns inside the message box as last drawn, at most git's customary 72.
let messageCols = 72
// Trial: the message box is gitsight's own editor (hooks/editor.tsx) rather than the engine's
// Input, whose key hint takes a column beside the text. false brings the Input back.
const OWN_EDITOR = true
// Times the focus ring has left the message box, so the editor drops its cursor.
let messageBlurs = 0
// The last paste: the editor puts its cursor after the pasted text when it sees this value.
let pasted: { length: number; cursor: number } | null = null
// The longest message the box holds: a Client's props carry at most 100000 characters.
const PASTE_MAX = 20_000
// The clipboard command that worked last, tried first next time.
let clipboardCommand: string[] | null = null
const CLIPBOARD_COMMANDS = [
  ['wl-paste', '--no-newline', '--type', 'text/plain'],
  ['xclip', '-selection', 'clipboard', '-o', '-t', 'UTF8_STRING'],
  ['xsel', '--clipboard', '--output'],
  ['pbpaste'],
  ['powershell.exe', '-NoProfile', '-Command', 'Get-Clipboard'],
]

// The system clipboard's text, from the first of the usual tools that answers; null if none.
// shortcut: reads the clipboard of the machine gitsight runs on, so over SSH it is the remote one.
async function readClipboard($: $): Promise<string | null> {
  for (const argv of clipboardCommand ? [clipboardCommand, ...CLIPBOARD_COMMANDS] : CLIPBOARD_COMMANDS) {
    const r = await $.process.run(argv, { timeoutMs: 3000 }).catch(() => null)
    if (r && r.exitCode === 0) {
      clipboardCommand = argv
      return r.stdout
    }
  }

  return null
}
// Columns the focused field's key hint takes at its right, with its gap.
// shortcut: measured from the rendered field, not read from the engine; recheck if the hint changes.
const HINT_COLS = 24
// Whether the message box holds the focus ring: unfocused, gitsight draws the text itself,
// wrapped in full; the engine's field only shows each line's start until it is focused.
const editing = atom({ plugin: 'gitsight', key: 'isEditingMessage' } as const, false)

// Module state: a reload starts these over, and session.start runs again to fill them.
// The refresh in flight: a caller that arrives meanwhile waits for it, and so reads fresh data.
let refreshing: Promise<void> | null = null
let isFetching = false
let lastFetchAt = 0
let focused: string | null = null
// The body window's size and its last scrollable row, as the last draw measured them.
let viewRows = 20
let maxOffset = 0
// Repos whose last background fetch failed: logged once, not every three minutes.
const fetchFailed = new Set<string>()

// The session's folder is a workspace: itself if it is a repo, plus the repos inside it. Started
// inside a repo's subfolder, that repo comes last, after any the subfolder holds.
async function findRepos($: $, cwd: string): Promise<string[]> {
  const top = await $.process.run(['git', '-C', cwd, 'rev-parse', '--show-toplevel'])
  const root = top.exitCode === 0 ? top.stdout.trim() : null
  const nested = await nestedRepos($, cwd, 2)
  if (root === null) return nested

  return root === cwd ? [cwd, ...nested] : [...nested, root]
}

// shortcut: two levels deep, and not inside a repo it found; scan deeper if workspaces nest further.
async function nestedRepos($: $, dir: string, depth: number): Promise<string[]> {
  const folders = (await $.fs.list(dir)).filter(entry => entry.kind === 'dir')
  const found = await Promise.all(
    folders.map(async ({ name }) => {
      const path = `${dir}/${name}`
      if (await $.fs.exists(`${path}/.git`)) return [path]
      // A hidden folder may be a repo, but what it holds (caches, worktrees) is not the workspace's.
      if (depth === 1 || name.startsWith('.') || name === 'node_modules') return []
      // A folder that cannot be read hides only itself.
      return nestedRepos($, path, depth - 1).catch(() => [])
    }),
  )

  return found.flat()
}

async function git($: $, repo: string, args: string[], timeoutMs = 30_000, env: Record<string, string> = {}) {
  return ran(
    `git ${args[0]}`,
    $.process.run(['git', '-C', repo, ...args], {
      // No prompt may ever wait on a person: a remote that needs a password or an SSH
      // passphrase fails fast instead of hanging until the timeout.
      env: { GIT_TERMINAL_PROMPT: '0', GIT_SSH_COMMAND: 'ssh -o BatchMode=yes', ...env },
      timeoutMs,
    }),
  )
}

// A command's time in the local telemetry, under its first word only. A non-zero exit is an answer, not a failure.
function ran<T>(name: string, run: Promise<T>): Promise<T> {
  const t = performance.now()
  return run.then(
    r => (timed(name, performance.now() - t), r),
    err => {
      timed(name, performance.now() - t, err)
      throw err
    },
  )
}

// Adds a line to Activity, stamped with the time; the last 50 are kept.
async function record($: $, repo: string, entry: RunLog) {
  const at = await $.clock.now()
  await update($, log, list => [...list, { ...entry, repo, at }].slice(-50))
}

// A write the person asked for: logged for Git Output, toasted, then refreshed.
async function act($: $, repo: string, args: string[], done: string, timeoutMs?: number) {
  const r = await git($, repo, args, timeoutMs).catch(err => ({ exitCode: 1, stdout: '', stderr: String(err) }))
  const entry: RunLog = { argv: `git ${args.join(' ')}`, exitCode: r.exitCode, stderr: r.stderr.trim().slice(-500) }
  await record($, repo, entry)
  $.ui.toast(r.exitCode === 0 ? done : `git ${args[0]} failed: ${lastLine(r.stderr || r.stdout)}`)
  await refresh($)

  return r.exitCode === 0
}

// Runs the GitHub CLI in a repo, never waiting on a prompt (a missing login fails at once).
function gh($: $, repo: string, args: string[], timeoutMs = 30_000) {
  return ran(`gh ${args[0]}`, $.process.run(['gh', ...args], { cwd: repo, env: { GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', NO_COLOR: '1' }, timeoutMs }))
}

async function ghReady($: $, repo: string): Promise<boolean> {
  if (ghState === 'unknown') {
    const version = await gh($, repo, ['--version']).catch(() => null)
    if (!version || version.exitCode !== 0) ghState = 'missing'
    else ghState = (await gh($, repo, ['auth', 'status'])).exitCode === 0 ? 'ok' : 'signedOut'
  }

  return ghState === 'ok'
}

// The repo's open PRs, at most once a minute unless `isForced` (after a PR action).
async function loadPrs($: $, repo: Repo, isForced = false) {
  const now = await $.clock.now()
  const had = await read($, prs)
  if (!isForced && had?.repo === repo.path && now - had.at < PR_EVERY) return
  const set = (list: PullRequest[], note: string) => update($, prs, () => ({ repo: repo.path, list, note, at: now }))
  if (!(await ghReady($, repo.path))) return set([], ghState === 'missing' ? 'GitHub CLI not found' : 'GitHub CLI not signed in')
  const remotes = await git($, repo.path, ['remote', '-v'])
  if (!remotes.stdout.includes('github.com')) return set([], 'no GitHub remote')
  const r = await gh($, repo.path, [
    'pr', 'list', '--state', 'open', '--limit', '50',
    '--json', 'number,title,headRefName,baseRefName,isDraft,reviewDecision,statusCheckRollup,url,author',
  ])
  if (r.exitCode !== 0) return set([], lastLine(r.stderr) || 'gh pr list failed')
  await set(parsePrs(r.stdout), '')
}

// A PR action the person pressed: logged, toasted, then the list read again.
async function prAct($: $, repo: Repo, args: string[], done: string) {
  const r = await gh($, repo.path, args, 120_000).catch(err => ({ exitCode: 1, stdout: '', stderr: String(err) }))
  await record($, repo.path, { argv: `gh ${args.join(' ')}`, exitCode: r.exitCode, stderr: r.stderr.trim().slice(-500) })
  $.ui.toast(r.exitCode === 0 ? done.replace('{out}', lastLine(r.stdout)) : `gh ${args[0]} ${args[1] ?? ''} failed: ${lastLine(r.stderr || r.stdout)}`)
  await loadPrs($, repo, true)
  await refresh($)
}

// Ready for review, or back to draft: other people see it, so it asks first.
async function toggleDraft($: $, repo: Repo, pr: PullRequest) {
  const to = pr.isDraft ? 'ready for review' : 'a draft'
  const answer = await $.ui.ask(`Mark #${pr.number} "${pr.title}" as ${to} on GitHub?`, { header: 'PR', options: ['Yes', 'Cancel'] }).catch(() => 'Cancel')
  if (answer !== 'Yes') return
  await prAct($, repo, pr.isDraft ? ['pr', 'ready', String(pr.number)] : ['pr', 'ready', String(pr.number), '--undo'], `#${pr.number} is now ${to}`)
}

// Opens a PR from the current branch: the person picks its target, then ready or draft. The
// title and description come from the branch's commits (gh's --fill).
async function createPr($: $, repo: Repo) {
  if (repo.upstream === null) return $.ui.toast(`Publish ${repo.branch} first (the band's ☁ Publish)`)
  const head = (await git($, repo.path, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).stdout.trim().replace(/^origin\//, '') || 'main'
  const others = (await read($, snap)).branches.filter(b => b !== repo.branch && b !== head).slice(0, 2)
  const base = await $.ui
    .ask(`Open a pull request from ${repo.branch} into which branch? (Other: type one)`, { header: 'PR target', options: [head, ...others] })
    .catch(() => '')
  if (!base.trim()) return
  const kind = await $.ui
    .ask(`Create the PR ${repo.branch} → ${base.trim()} on GitHub as:`, { header: 'New PR', options: ['Ready for review', 'Draft', 'Cancel'] })
    .catch(() => 'Cancel')
  if (kind === 'Cancel') return
  await prAct(
    $,
    repo,
    ['pr', 'create', '--fill', '--base', base.trim(), '--head', repo.branch, ...(kind === 'Draft' ? ['--draft'] : [])],
    'Opened {out}',
  )
}

function refresh($: $): Promise<void> {
  refreshing ??= look($).finally(() => {
    refreshing = null
  })

  return refreshing
}

async function look($: $) {
  {
    const repos: Repo[] = []
    // Looked for on every refresh, under the project root (a shell cd does not move it), so a
    // repo cloned or deleted mid-session shows up or goes.
    for (const path of await findRepos($, await $.session.root())) {
      const args = ['status', '--porcelain=v1', '-b', '-z']
      const r = await git($, path, args)
      if (r.exitCode !== 0) continue
      let status = parseStatus(r.stdout)
      // Git folds a new folder into one row, which hides its files and has no diff. The full list
      // is a second call so that status.showUntrackedFiles=no, which folds nothing, still holds.
      if (status.changes.some(f => f.code === 'U' && f.path.endsWith('/'))) {
        const all = await git($, path, [...args, '-uall'])
        const full = parseStatus(all.stdout)
        if (all.exitCode === 0 && !all.isStdoutTruncated && full.changes.length <= MAX_FILES) status = full
      }
      repos.push({ name: path.split('/').pop() ?? path, path, ...status })
    }
    const s = await read($, sel)
    const repo = repos.find(one => one.path === s.repo) ?? repos[0]
    if (!repo) {
      await update($, snap, () => EMPTY)
      return
    }
    if (s.repo !== repo.path) await update($, sel, () => ({ repo: repo.path, file: null, isStaged: false }))

    const graph = await git($, repo.path, ['log', '--graph', '--decorate=short', '--color=never', '-n', '40', `--format=${GRAPH_FORMAT}`])
    const refs = (await git($, repo.path, ['for-each-ref', '--sort=-committerdate', '--format=%(refname)', 'refs/heads', 'refs/remotes'])).stdout.split('\n')
    const review = await reviewOf($, repo).catch(() => null)
    void loadPrs($, repo).catch(() => undefined)
    const diff = await diffOf($, repo, await read($, sel), review)
    await update($, snap, () => ({
      review,
      repos,
      graph: graph.exitCode === 0 ? parseGraph(graph.stdout) : [],
      branches: refs.filter(r => r.startsWith('refs/heads/')).map(r => r.slice('refs/heads/'.length)),
      remotes: refs.filter(r => r.startsWith('refs/remotes/') && !r.endsWith('/HEAD')).map(r => r.slice('refs/remotes/'.length)),
      diff,
    }))
  }
}

// Saves the whole working tree, untracked files included, as a stash entry without touching
// the working tree, the index or the branch: a save point to come back to with Stash pop.
// Built in a throwaway index, because `git stash` itself would clear the changes it saves.
// Runs git in a repo and answers its output, or throws with git's last error line.
async function must($: $, repo: string, args: string[], env: Record<string, string> = {}): Promise<string> {
  const r = await git($, repo, args, 60_000, env)
  if (r.exitCode !== 0) throw new Error(lastLine(r.stderr) || `git ${args[0]} failed`)
  return r.stdout.trim()
}

// The whole working tree, untracked files included (ignored ones not), as a tree object. Built in
// a copy of the index, so the person's staging is untouched and unchanged files are not rehashed.
async function treeOf($: $, repo: string): Promise<string> {
  const dir = await must($, repo, ['rev-parse', '--absolute-git-dir'])
  // A name of its own each time: threads and the refresh may build one at the same moment.
  const env = { GIT_INDEX_FILE: `${dir}/gitsight-tree-index-${Math.random().toString(36).slice(2)}` }
  try {
    const copied = await $.process.run(['cp', `${dir}/index`, env.GIT_INDEX_FILE])
    if (copied.exitCode !== 0) await must($, repo, ['read-tree', 'HEAD'], env)
    await must($, repo, ['add', '-A'], env)
    return await must($, repo, ['write-tree'], env)
  } finally {
    await $.process.run(['rm', '-f', env.GIT_INDEX_FILE])
  }
}

async function snapshot($: $, repo: Repo) {
  const head = (await git($, repo.path, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim()
  if (!head) return $.ui.toast(`${repo.name} has no commits yet: commit once before a snapshot`)
  const when = new Date(await $.clock.now()).toISOString().slice(0, 16).replace('T', ' ')
  const label = `gitsight snapshot on ${repo.branch}, ${when} UTC`
  const run = (args: string[]) => must($, repo.path, args)
  let error = ''
  try {
    const tree = await treeOf($, repo.path)
    // A stash entry is a commit of the tree with HEAD and an index commit as its parents.
    const index = await run(['commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', `index on ${repo.branch}`])
    const work = await run(['commit-tree', tree, '-p', 'HEAD', '-p', index, '-m', label])
    await run(['stash', 'store', '-m', label, work])
  } catch (err) {
    error = err instanceof Error ? err.message : String(err)
  }
  await record($, repo.path, { argv: 'snapshot (stash store)', exitCode: error ? 1 : 0, stderr: error })
  $.ui.toast(error ? `Snapshot failed: ${error}` : `Snapshot saved in ${repo.name}'s stash; Stash pop brings it back`)
}

// A repo's save points, newest first.
async function savesOf($: $, repo: string): Promise<SavePoint[]> {
  const r = await git($, repo, ['for-each-ref', '--sort=-refname', '--format=%(refname)%09%(tree)%09%(parent)%09%(subject)', SAVES])
  return r.stdout
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [ref = '', tree = '', head = '', subject = ''] = line.split('\t')
      return { ref, tree, head: head.split(' ')[0] ?? '', at: Number(ref.split('/').pop()) || 0, label: subject.replace(/^gitsight save: /, '') }
    })
}

// Records the working tree before Claude runs: a commit of it on HEAD, under refs/gitsight/saves.
// An unchanged tree on an unchanged HEAD is not saved again, unless `isForced`. False in a repo
// with no commit yet, where nothing can be saved.
async function savePoint($: $, repo: string, label: string, isForced = false): Promise<boolean> {
  const head = (await git($, repo, ['rev-parse', '--verify', '-q', 'HEAD'])).stdout.trim()
  if (!head) return false
  const tree = await treeOf($, repo)
  const saves = await savesOf($, repo)
  if (!isForced && saves[0]?.tree === tree && saves[0]?.head === head) return true
  const commit = await must($, repo, ['commit-tree', tree, '-p', head, '-m', `gitsight save: ${label}`])
  const at = Math.max(await $.clock.now(), (saves[0]?.at ?? 0) + 1)
  // The empty old value: another save made in the same millisecond is never replaced.
  await must($, repo, ['update-ref', `${SAVES}/${at}`, commit, ''])
  const alike = saves.filter(s => s.label.startsWith(THREAD_SAVE) === label.startsWith(THREAD_SAVE))
  for (const old of alike.slice(SAVE_KEEP - 1)) await git($, repo, ['update-ref', '-d', old.ref])

  return true
}

// What changed in a repo since the save point Review compares against: the picked one, else the
// first one after the last Keep (or the session's start).
async function reviewOf($: $, repo: Repo): Promise<Review | null> {
  const saves = await savesOf($, repo.path)
  const since = Math.max((await read($, reviewed))[repo.path] ?? 0, await read($, sessionStart))
  const picked = await read($, reviewFrom)
  const batch = saves.filter(p => p.at >= since)
  const from = saves.find(p => p.ref === picked) ?? batch.at(-1) ?? null
  if (!from) return { repo: repo.path, saves: batch, from: null, tree: '', files: [], commits: 0 }
  const tree = await treeOf($, repo.path)
  const counts = await git($, repo.path, ['diff', '--numstat', '--no-renames', from.tree, tree])
  const kinds = await git($, repo.path, ['diff', '--name-status', '--no-renames', from.tree, tree])
  const lines = new Map<string, [number, number]>()
  for (const line of counts.stdout.split('\n')) {
    const [added = '', removed = '', path] = line.split('\t')
    if (path) lines.set(path, [Number(added) || 0, Number(removed) || 0])
  }
  const files = kinds.stdout
    .split('\n')
    .filter(Boolean)
    .map(line => {
      const [code = 'M', path = ''] = line.split('\t')
      const [added, removed] = lines.get(path) ?? [0, 0]
      return { path, code, added, removed }
    })
  const commits = Number((await git($, repo.path, ['rev-list', '--count', `${from.head}..HEAD`])).stdout.trim()) || 0

  return { repo: repo.path, saves: batch.some(p => p.ref === from.ref) ? batch : [from, ...batch], from, tree, files, commits }
}

// Puts files back as they were at the Review's save point: a file added since is deleted, the
// rest restored from the save's tree. The current state is saved first, so this can be undone.
// The index and HEAD are left alone: commits made since stay, the files show as changed against them.
async function rollBack($: $, repo: Repo, paths: string[]) {
  const review = (await read($, snap)).review
  if (!review?.from || review.repo !== repo.path) return
  const files = review.files.filter(f => paths.includes(f.path))
  if (files.length === 0) return
  if (files.length > 1) {
    const answer = await $.ui
      .ask(`Roll back ${files.length} files in ${repo.name} to how they were before "${review.from.label}"? Your current files are saved first.`, {
        header: 'Roll back',
        options: ['Roll back', 'Cancel'],
      })
      .catch(() => 'Cancel')
    if (answer !== 'Roll back') return
  }
  let error = ''
  try {
    await savePoint($, repo.path, 'before roll back', true)
    for (const f of files) {
      if (f.code === 'A') await $.process.run(['rm', '-f', '--', `${repo.path}/${f.path}`])
      else await must($, repo.path, ['restore', `--source=${review.from.tree}`, '--worktree', '--', f.path])
    }
  } catch (err) {
    error = err instanceof Error ? err.message : String(err)
  }
  await record($, repo.path, { argv: `roll back ${files.length} file(s) to "${review.from!.label}"`, exitCode: error ? 1 : 0, stderr: error })
  $.ui.toast(error ? `Roll back failed: ${error}` : `Rolled back ${files.length} file(s); "before roll back" in Review undoes it`)
  await select($, { file: null })
  await refresh($)
}

// Takes back the branch's last commit; its changes stay staged, nothing on disk changes.
async function undoCommit($: $, repo: Repo) {
  if (repo.upstream !== null && repo.ahead === 0) return $.ui.toast('That commit is pushed: undoing it would rewrite shared history')
  await act($, repo.path, ['reset', '--soft', 'HEAD~1'], 'Undid the last commit; its changes are staged')
}

async function startReword($: $, repo: Repo) {
  const text = await git($, repo.path, ['log', '-1', '--format=%B'])
  await update($, rewording, () => text.stdout.trimEnd())
  await $.ui.focus({ requestId: PANE, key: 'g-message' }).catch(() => undefined)
}

async function saveReword($: $, repo: Repo, text: string) {
  if (text.trim() === '') return $.ui.toast('A commit message cannot be empty')
  if (repo.upstream !== null && repo.ahead === 0) return $.ui.toast('That commit is pushed: rewording it would rewrite shared history')
  await update($, rewording, () => null)
  await act($, repo.path, ['commit', '--amend', '--only', '-m', text.trimEnd()], 'Reworded the last commit')
}

// Accepts what is there: Review starts again from the next save point.
async function keep($: $, repo: Repo) {
  const next = { ...(await read($, reviewed)), [repo.path]: await $.clock.now() }
  await update($, reviewed, () => next)
  await update($, reviewFrom, () => null)
  await $.store.set('reviewed', next)
  await refresh($)
}

async function diffOf($: $, repo: Repo, s: Selection, review: Review | null = null): Promise<string> {
  if (s.file === null) return ''
  // Review shows a file against its save point, tree to tree, new files included.
  const isReview = (await read($, tab)) === 'review' && review?.from && review.repo === repo.path
  if (isReview) {
    const r = await git($, repo.path, ['diff', review.from!.tree, review.tree, '--', s.file])
    const at = r.stdout.indexOf('@@')
    return at < 0 ? '' : r.stdout.slice(at)
  }
  const isUntracked = repo.changes.some(f => f.path === s.file && f.code === 'U')
  const args = isUntracked
    ? ['diff', '--no-index', '--', '/dev/null', s.file]
    : s.isStaged
        ? ['diff', '--cached', '--', s.file]
        : ['diff', '--', s.file]
  const r = await git($, repo.path, args)
  const at = r.stdout.indexOf('@@')

  // The Code element reads hunks: drop the header lines before the first one.
  return at < 0 ? '' : r.stdout.slice(at)
}

async function selected($: $): Promise<Repo | undefined> {
  const s = await read($, sel)
  const { repos } = await read($, snap)

  return repos.find(one => one.path === s.repo) ?? repos[0]
}

// `isPushing`: pushes the commit too, or publishes a branch with no upstream.
async function commit($: $, text: string, isPushing = false) {
  const repo = await selected($)
  if (!repo) return
  if (text.trim() === '') return $.ui.toast('Write a commit message first')
  if (repo.staged.length === 0) return $.ui.toast('Stage files first')
  // Pulled first: once there is a new commit, a branch that is behind no longer fast-forwards.
  if (isPushing && repo.behind > 0 && !(await pull($, repo))) return
  if (!(await act($, repo.path, ['commit', '-m', commitText(wrapLines(text, 72))], `Committed to ${repo.branch}`))) return
  await update($, message, () => '')
  if (isPushing) await (repo.upstream === null ? syncRepo($, repo) : push($, repo))
}

// Each acts on the repo it is handed (a band row's own), else on the one selected in the sidebar.
async function pull($: $, of?: Repo): Promise<boolean> {
  const repo = of ?? (await selected($))
  if (!repo) return false
  if (repo.upstream === null) {
    $.ui.toast(`${repo.branch} has no upstream: git push -u origin HEAD`)
    return false
  }

  return act($, repo.path, ['pull', '--ff-only'], `Pulled ${repo.branch}`, 120_000)
}

async function push($: $, of?: Repo) {
  const repo = of ?? (await selected($))
  if (!repo) return
  if (repo.upstream === null) return $.ui.toast(`${repo.branch} has no upstream: git push -u origin HEAD`)
  await act($, repo.path, ['push'], `Pushed ${repo.branch}`, 120_000)
}

// The band's ↓↑ value, pressed: publishes a branch with no upstream, fetches one already in
// step, else pulls (fast-forward only) and then pushes what is waiting.
async function syncRepo($: $, repo: Repo) {
  if (repo.upstream === null) return void (await act($, repo.path, ['push', '-u', 'origin', 'HEAD'], `Published ${repo.branch}`, 120_000))
  if (repo.ahead + repo.behind === 0) return fetch($, repo)
  if ((await pull($, repo)) && repo.ahead > 0) await push($, repo)
}

// What pushing this repo means now, as a button label, or null with nothing to push.
// `hasCommits`: a repo with no commit yet has nothing to publish.
// shortcut: this list is copied in gitsight and threads; keep both in step, and add any new allegedlyskilled band mod to it.
const BANDS = ['gitsight', 'threads']
// An installed plugin may be named `name@marketplace`; the part before the @ is what BANDS lists.
const bandRank = (r: { plugin: string }) => BANDS.indexOf(r.plugin.split('@')[0]!)
// Every third-party row in its order, then ours in BANDS order. Idempotent, so both mods can run it.
export function orderBands<R extends { plugin: string }>(rows: readonly R[]): R[] {
  return [...rows.filter(r => bandRank(r) < 0), ...rows.filter(r => bandRank(r) >= 0).sort((a, b) => bandRank(a) - bandRank(b))]
}

export function pushLabel(repo: Pick<Repo, 'upstream' | 'ahead' | 'behind'>, hasCommits: boolean): string | null {
  if (repo.upstream === null) return hasCommits ? '[☁ Publish]' : null
  if (repo.ahead === 0) return null
  return repo.behind > 0 ? `[⇅ Pull ${repo.behind}, push ${repo.ahead}]` : `[↑ Push ${repo.ahead}]`
}

async function fetch($: $, of?: Repo) {
  const repo = of ?? (await selected($))
  if (repo) await act($, repo.path, ['fetch', '--all', '--prune'], `Fetched ${repo.name}`, 120_000)
}

// Fetches every repo that tracks a remote, quietly: no toasts, and a failure goes to the
// Output tab once per repo until a fetch there works again.
async function autoFetch($: $) {
  if (isFetching) return
  isFetching = true
  lastFetchAt = await $.clock.now()
  // The band dims ⇣⇡ meanwhile: the last known counts, marked stale, never a spinner.
  await update($, fetching, () => true)
  try {
    const { repos } = await read($, snap)
    for (const repo of repos) {
      if (repo.upstream === null) continue
      const r = await git($, repo.path, ['fetch', '--all', '--prune', '--quiet'], 120_000).catch(err => ({
        exitCode: 1,
        stderr: String(err),
      }))
      if (r.exitCode === 0) {
        fetchFailed.delete(repo.path)
        continue
      }
      if (fetchFailed.has(repo.path)) continue
      fetchFailed.add(repo.path)
      const entry: RunLog = { argv: 'git fetch (background)', exitCode: r.exitCode, stderr: r.stderr.trim().slice(-500) }
      await record($, repo.path, entry)
    }
    await refresh($)
  } finally {
    isFetching = false
    await update($, fetching, () => false)
  }
}

async function aiMessage($: $) {
  const repo = await selected($)
  if (!repo) return
  // Something staged: the message is about exactly that, whatever else is unstaged. Nothing
  // staged: a short overview of all the changes.
  const isStaged = repo.staged.length > 0
  if (!isStaged && repo.changes.length === 0) return $.ui.toast('Nothing to describe: no changes')
  const diff = await git($, repo.path, isStaged ? ['diff', '--cached'] : ['diff'])
  const untracked = repo.changes.filter(f => f.code === 'U').map(f => f.path)
  $.ui.toast('Drafting a commit message…')
  const r = await $.model.complete({
    model: 'haiku',
    maxTokens: 300,
    system: isStaged
      ? 'You write git commit messages. Describe only the staged changes you are given, nothing else. Reply with the message only: a subject line under 72 characters in the imperative mood, then optionally a blank line and a short body.'
      : 'You write git commit messages. Give a short, simple overview of all the changes you are given. Reply with the message only: one subject line under 72 characters in the imperative mood, and at most two short body lines after a blank line.',
    prompt: isStaged
      ? `Staged diff:\n\n${diff.stdout.slice(0, AI_DIFF_CHARS)}`
      : `Unstaged diff:\n\n${diff.stdout.slice(0, AI_DIFF_CHARS)}${untracked.length > 0 ? `\n\nNew files: ${untracked.join(', ')}` : ''}`,
  })
  if (!r.isAnswered) return $.ui.toast(`No message drafted: ${r.reason}`)
  await update($, message, () => wrapLines(r.text.trim(), messageCols))
}



async function select($: $, next: Partial<Selection>) {
  await update($, sel, s => ({ ...s, ...next }))
  if (next.repo !== undefined) return refresh($)
  const repo = await selected($)
  if (!repo) return
  const diff = await diffOf($, repo, await read($, sel), (await read($, snap)).review)
  await update($, snap, s => ({ ...s, diff }))
}

async function setSetting($: $, change: Partial<Prefs>) {
  const next = { ...(await read($, settings)), ...change }
  await update($, settings, () => next)
  await $.store.set('settings', next)
  note('setting', change)
  if (change.telemetry !== undefined) await enableTelemetry($, change.telemetry)
}

// The 5 s look at every repo, timed as `tick`, so a failing one shows in the telemetry.
async function tick($: $): Promise<void> {
  const t = performance.now()
  await refresh($).then(
    () => timed('tick', performance.now() - t),
    err => timed('tick', performance.now() - t, err),
  )
}

async function loadSettings($: $) {
  const saved = (await $.store.get('settings')) as Partial<Prefs> | undefined
  await update($, settings, () => ({ ...DEFAULTS, ...(saved ?? {}) }))
  const savedReviewed = (await $.store.get('reviewed')) as Record<string, number> | undefined
  await update($, reviewed, () => savedReviewed ?? {})
  const savedRules = (await $.store.get('rules')) as Record<string, RuleOverrides> | undefined
  await update($, rules, () => savedRules ?? {})
}

function merge(base: RepoRules, over: RuleOverrides | undefined): RepoRules {
  return over ? { ...base, ...over, git: { ...base.git, ...over.git } } : base
}

// A repo's rules: the built-in defaults, then the global rules, then its own.
function rulesOf(all: Record<string, RuleOverrides>, repo: string): RepoRules {
  return merge(merge(DEFAULT_RULES, all[ALL]), repo === ALL ? undefined : all[repo])
}

async function setRules($: $, key: string, patch: RuleOverrides | null) {
  // From the store, so a rule another open session saved is kept.
  const saved = (await $.store.get('rules').catch(() => undefined)) as Record<string, RuleOverrides> | undefined
  const all = saved ?? (await read($, rules))
  const { [key]: own, ...rest } = all
  const next = patch === null ? rest : { ...rest, [key]: { ...own, ...patch, git: { ...own?.git, ...patch.git } } }
  // A rule set anew ends the session's answers to it.
  for (const g of grants) if (patch === null || GROUPS.some(({ id }) => patch.git?.[id] && g.endsWith(`|${id}`))) grants.delete(g)
  await update($, rules, () => next)
  await $.store.set('rules', next)
}

async function noteRule($: $, repo: string, argv: string, reason: string) {
  await record($, repo, { argv, exitCode: 1, stderr: reason })
}

// The answers that hold for the session, as `<who>|<repo>|<rule>`: who is a thread's id, `threads`
// for all of them, or `all` for the main chat too.
const grants = new Set<string>()
// The rule prompt on screen, if any: the others wait for its answer.
let asking: object | null = null

// Asks the person about a call under an Ask rule, one prompt at a time; true lets it run. A call
// that waited goes by the answer given meanwhile, when that covers it.
async function isAllowed($: $, signal: AbortSignal, agentId: string | undefined, repo: Repo, group: GitGroup, command: string): Promise<boolean> {
  const name = GROUPS.find(g => g.id === group)?.label ?? group
  const mine = {}
  let canWait = true
  for (;;) {
    const rule = rulesOf(await read($, rules), repo.path).git[group]
    if (rule === 'block' || signal.aborted) return false
    if (rule === 'allow' || ['all', ...(agentId === undefined ? [] : ['threads', agentId])].some(who => grants.has(`${who}|${repo.path}|${group}`))) return true
    if (asking === null || !canWait) break
    // A process, because a hook's time limit stands still only while an engine call is running.
    canWait = await $.process.run(['sleep', '1'], { timeoutMs: 5000 }).then(r => r.exitCode === 0, () => false)
  }
  asking = mine
  const release = () => {
    if (asking === mine) asking = null
  }
  // A stopped thread must not keep the others waiting.
  signal.addEventListener('abort', release, { once: true })
  try {
    note('rule.ask', { group, command: command.split(' ')[1], isThread: agentId !== undefined })
    const who = agentId === undefined ? 'Claude' : `Thread "${await threadName($, agentId)}"`
    const options = agentId === undefined
      ? ['Allow once', 'Allow for this session', `Always allow ${name} in ${repo.name}`, 'Block']
      : ['Allow once', 'Allow for this thread', 'Allow for all threads this session', 'Block']
    const answer = await $.ui.ask(`${who} wants to run \`${command}\` in ${repo.name} (${name}). Allow it?`, options).catch(() => 'Block')
    const at = options.indexOf(answer)
    if (at < 0 || at === 3) return false
    if (at === 2 && agentId === undefined) await setRules($, repo.path, { git: { [group]: 'allow' } })
    else if (at > 0) grants.add(`${agentId === undefined ? 'all' : at === 1 ? agentId : 'threads'}|${repo.path}|${group}`)
    return true
  } finally {
    release()
  }
}

async function threadName($: $, agentId: string): Promise<string> {
  const agent = (await $.agent.list().catch(() => [])).find(a => a.id === agentId)
  return (agent?.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 50) || 'unnamed'
}

const topOf = ($: $, dir: string) => must($, dir, ['rev-parse', '--show-toplevel'])

// The worktree Claude Code made for this thread, while a branch no older than the thread is
// checked out in it (or none): nothing done there reaches the person's files or branches. Null
// for any other thread, and whenever git can't say.
async function ownWorktree($: $, agentId: string | undefined): Promise<string | null> {
  if (agentId === undefined) return null
  try {
    const agent = (await $.agent.list()).find(a => a.id === agentId)
    if (!agent?.cwd.includes('/.claude/worktrees/')) return null
    const top = await topOf($, agent.cwd)
    // A session started in a worktree lists it as a repo: that one is the person's.
    if (!top.includes('/.claude/worktrees/') || (await read($, snap)).repos.some(r => r.path === top)) return null
    const head = await git($, top, ['symbolic-ref', '-q', 'HEAD'])
    if (head.exitCode === 1) return top
    const moves = await must($, top, ['log', '-g', '--date=unix', '--format=%gd', head.stdout.trim()])
    const madeAt = Number(/@\{(\d+)\}$/.exec(moves.split('\n').at(-1) ?? '')?.[1]) * 1000
    // The worktree is made just before the thread starts.
    return madeAt >= agent.startTime - 60_000 ? top : null
  } catch {
    return null
  }
}

// A save point of the repo ahead of a thread's discard. False when it isn't surely saved: another
// checkout than the one the pane shows, no commit yet, or git failing.
async function isSavedFirst($: $, repo: Repo, dir: string, command: string): Promise<boolean> {
  try {
    if ((await topOf($, dir)) !== (await topOf($, repo.path))) return false
    if (!(await savePoint($, repo.path, `${THREAD_SAVE}before ${command}`))) return false
    await record($, repo.path, { argv: `saved, then a thread ran: ${command}`, exitCode: 0, stderr: '' })
    return true
  } catch {
    return false
  }
}

// Checks one of Claude's tool calls against the rules of the repo it touches; answers the
// reason to refuse it, or null to let it run.
async function guard($: $, e: { tool: string; agentId?: string } & Record<string, unknown>, signal: AbortSignal): Promise<string | { command: string } | null> {
  const { repos } = await read($, snap)
  const paths = repos.map(r => r.path)
  const all = await read($, rules)
  const byPath = (path: string) => repos.find(r => r.path === path)

  if (e.tool === 'Edit' || e.tool === 'Write' || e.tool === 'NotebookEdit') {
    const file = String(e.file_path ?? e.notebook_path ?? '')
    const repo = byPath(repoAt(paths, file) ?? '')
    if (!repo) return null
    const r = rulesOf(all, repo.path)
    if (!r.isWritable) return `gitsight: ${repo.name} is read-only for Claude (its repo scope). Ask the person before working there.`
    // `repo.branch` is the main checkout's: a thread's own worktree is on a branch of its own.
    const own = isProtected(r.protected, repo.branch) ? await ownWorktree($, e.agentId) : null
    if (isProtected(r.protected, repo.branch) && !(own && file.startsWith(`${own}/`))) {
      return `gitsight: ${repo.name} is on protected branch ${repo.branch}. Create a branch first (git switch -c <topic>), then edit.`
    }
    return null
  }
  if (e.tool !== 'Bash') return null

  let command = String(e.command ?? '')
  // The repo is looked at before the command runs: true while no earlier git call in it could
  // have moved HEAD or a remote ref.
  let isAsSeen = true
  // True while no earlier git call could have changed which branch is checked out.
  let isOnBranch = true
  const isEased = e.agentId !== undefined && (await read($, settings)).easeThreads && isPlain(command)
  for (const call of gitCalls(command, await $.session.cwd())) {
    const group = groupOf(call.args)
    const wasAsSeen = isAsSeen
    const wasOnBranch = isOnBranch
    // A commit is on this list too: it only adds one no remote has.
    isAsSeen &&= ['add', 'commit', 'status', 'diff', 'log', 'show', 'rev-parse', 'ls-files'].includes(call.args[0] ?? '') || isCoveredBySave(call.args)
    isOnBranch &&= isAsSeen || ['commit', 'fetch', 'merge', 'cherry-pick', 'revert', 'reset', 'clean', 'stash', 'add', 'status', 'diff', 'log', 'show'].includes(call.args[0] ?? '')
    if (group === null) continue
    const repo = byPath(repoAt(paths, call.dir) ?? '')
    if (!repo) continue
    const r = rulesOf(all, repo.path)
    const what = `git ${call.args.join(' ')}`.slice(0, 120)
    if (!r.isWritable) return refuse($, repo.path, what, `gitsight: ${repo.name} is read-only for Claude (its repo scope).`)
    const isOwn = async () => wasOnBranch && isPlain(command) && (await topOf($, call.dir).catch(() => '')) === (await ownWorktree($, e.agentId))
    if (group === 'commit' && isProtected(r.protected, repo.branch) && !(await isOwn())) {
      return refuse($, repo.path, what, `gitsight: ${repo.name} is on protected branch ${repo.branch}; commit on a branch of your own.`)
    }
    const rule: Rule = r.git[group]
    if (rule === 'block') return refuse($, repo.path, what, `gitsight: "${GROUPS.find(g => g.id === group)?.label ?? group}" is blocked for Claude in ${repo.name}. Ask the person to run it.`)
    const branch = group === 'newBranch' ? newBranchName(call.args) : null
    if (branch !== null) {
      // The prefix applies whatever the rule; Ask lets the person name the branch.
      let wanted = withPrefix(r.branchPrefix, branch)
      if (rule === 'ask') {
        const answer = await $.ui
          .ask(`Claude wants to create branch \`${branch}\` in ${repo.name}. What should it be called? (Other: type a name)`, {
            header: 'Branch',
            options: [wanted, 'Block'],
          })
          .catch(() => 'Block')
        if (answer === 'Block') return refuse($, repo.path, what, `gitsight: the person declined creating branch ${branch} in ${repo.name}.`)
        wanted = answer.trim()
      }
      if (!isBranchName(wanted)) return refuse($, repo.path, what, `gitsight: "${wanted}" is not a usable branch name.`)
      if (wanted !== branch) {
        // shortcut: swaps the first whole-word match of the name in that git call's text; a name
        // also used earlier in the same call (e.g. as a start point) would be the one swapped.
        const swapped = call.text.replace(new RegExp(`(^|\\s)${branch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=\\s|$)`), `$1${wanted}`)
        // A quoted or unusual form isn't rewritten: Claude is told the name to run it with.
        if (swapped === call.text) return refuse($, repo.path, what, `gitsight: create this branch as ${wanted} instead of ${branch}.`)
        command = command.replace(call.text, swapped)
        await noteRule($, repo.path, `renamed: ${branch} → ${wanted}`, '')
      }
      continue
    }
    if (rule === 'ask') {
      // Rewriting commits no remote has yet changes nobody else's history.
      if (group === 'history' && wasAsSeen && (await isUnpushed($, call.dir, call.args))) continue
      if (isEased && isHeadLocal(call.args) && (await isOwn())) continue
      if (isEased && wasAsSeen && isCoveredBySave(call.args) && (await isSavedFirst($, repo, call.dir, what))) continue
      if (!(await isAllowed($, signal, e.agentId, repo, group, what))) return refuse($, repo.path, what, `gitsight: the person declined ${what} in ${repo.name}.`)
    }
  }

  return command === String(e.command ?? '') ? null : { command }
}

// Whether no remote-tracking ref holds any commit a history call rewrites or drops; false
// whenever git can't say. Run in the call's own folder, so a worktree checks its own HEAD.
async function isUnpushed($: $, dir: string, args: string[]): Promise<boolean> {
  const range = rewrittenRange(args)
  if (range === null) return false
  const count = async (extra: string[]) => {
    const r = await git($, dir, ['rev-list', '--count', ...range, ...extra], 10_000).catch(() => null)
    const n = r?.stdout.trim() ?? ''
    return r?.exitCode === 0 && /^\d+$/.test(n) ? n : null
  }
  const all = await count([])

  return all !== null && all === (await count(['--not', '--remotes']))
}

async function refuse($: $, repo: string, what: string, reason: string): Promise<string> {
  await noteRule($, repo, `blocked: ${what}`, reason)

  return reason
}

// Keeps a body row in the window: ↑/↓ move the focus ring, the body follows it.
async function reveal($: $, line: number) {
  await update($, bodyOffset, at => Math.min(maxOffset, Math.max(0, line < at ? line : line >= at + viewRows ? line - viewRows + 1 : at)))
}

// Uncommitted changes that a switch would overwrite make git refuse; the toast says so.
async function checkout($: $, repo: Repo, value: string) {
  const [kind, ...rest] = value.split(':')
  const b = rest.join(':')
  if (kind === 'local' && b === repo.branch) return
  await act($, repo.path, kind === 'remote' ? ['switch', '--track', b] : ['switch', b], `Switched to ${b}`)
}

// Opens the sidebar. Transparent: the surface paints nothing under it, so its background is
// exactly the transcript's.
// The terminal's width as the band last saw it: below DOCK_COLUMNS the surface can't dock the
// pane beside the transcript and seats it above the prompt instead.
let terminalColumns = Number.POSITIVE_INFINITY
const DOCK_COLUMNS = 110
// Rows asked for when seated above the prompt: more than the default third.
const INLINE_ROWS = 30
// Where the surface last seated the pane, and whether the person left full screen since the
// last open (then it stays inline until they ask again).
let seat = 'none'
let hasLeftFull = false

// Seated above the prompt, the person's first touch takes the whole window: a plugin may only
// go full screen answering their input.
async function growIfInline($: $, key?: string): Promise<boolean> {
  if (seat !== 'inline' || hasLeftFull || key === 'escape') return false
  await openGit($, undefined, undefined, true)
  return true
}

async function openGit($: $, at?: Tab, repo?: Repo, isFull = terminalColumns < DOCK_COLUMNS) {
  if (at) {
    await update($, tab, () => at)
    await update($, settingsPage, () => null)
  }
  if (repo) await update($, sel, s => (s.repo === repo.path ? s : { repo: repo.path, file: null, isStaged: false }))
  await update($, bodyOffset, () => 0)
  hasLeftFull = false
  seat = 'none'
  const { isPlaced } = await $.ui.open({
    id: PANE,
    title: 'Git',
    focus: true,
    backgroundColor: 'transparent',
    rows: INLINE_ROWS,
    ...(isFull ? { placement: 'full' as const } : {}),
  })
  // The surface grants focus only from an empty prompt; from a band press it may refuse, and
  // then the person's first click in the pane gives it.
  await $.ui.focus({ requestId: PANE, key: `tab-${await read($, tab)}` }).catch(() => undefined)
  void refresh($).catch(() => undefined)

  return isPlaced
}

// Row keys of the current tab, top to bottom: what ↑/↓ walk through.
async function openPage($: $, requestId: string, page: SettingsPage | null) {
  const from = await read($, settingsPage)
  await update($, settingsPage, () => page)
  await update($, bodyOffset, () => 0)
  // Focus lands on Back inside a page, and on the category just left when going back.
  const left = from === 'rules' ? `set:repo:${(await read($, sel)).repo}` : `set:page:${from ?? 'general'}`
  await $.ui.focus({ requestId, key: page ? 'set:back' : left }).catch(() => undefined)
}

// The Branches list as row keys: the current branch, the other local ones most recent first,
// then remote branches with no local one of their name; narrowed to names holding `filter`.
function branchRows(data: Snapshot, repo: Repo, filter: string): string[] {
  const remoteOnly = data.remotes.filter(r => !data.branches.includes(r.slice(r.indexOf('/') + 1)))
  const rows = [
    `local:${repo.branch}`,
    ...data.branches.filter(b => b !== repo.branch).map(b => `local:${b}`),
    ...remoteOnly.map(r => `remote:${r}`),
  ]
  const f = filter.toLowerCase()

  return f ? rows.filter(v => v.slice(v.indexOf(':') + 1).toLowerCase().includes(f)) : rows
}

// The PR rows of the Branches view: the current branch's first, narrowed by the find field
// (a number, title, or either branch name).
function prRowsOf(list: readonly PullRequest[], repo: Repo, filter: string): PullRequest[] {
  const f = filter.replace(/^#/, '').toLowerCase()
  const shown = f ? list.filter(p => `${p.number} ${p.title} ${p.head} ${p.base}`.toLowerCase().includes(f)) : [...list]

  return [...shown.filter(p => p.head === repo.branch), ...shown.filter(p => p.head !== repo.branch)]
}

function rowKeys(data: Snapshot, repo: Repo, at: Tab, filter = '', prList: readonly PullRequest[] = []): string[] {
  if (at === 'review') return (data.review?.files ?? []).map(f => `v:${f.path}`)
  if (at === 'changes') return ['message', ...repo.staged.map(f => `s:${f.path}`), ...repo.changes.map(f => `c:${f.path}`)]
  if (at === 'branches') return ['new-branch', ...branchRows(data, repo, filter), ...prRowsOf(prList, repo, filter).map(p => `pr:${p.number}`)]

  return []
}

function rowLine(data: Snapshot, repo: Repo, at: Tab, key: string): number {
  if (at === 'changes') {
    if (key === 'message') return 0
    const staged = repo.staged.findIndex(f => `s:${f.path}` === key)
    const top = messageRows + 2 + 2
    if (staged >= 0) return top + 1 + staged
    const head = repo.staged.length > 0 ? top + 3 + repo.staged.length : top + 1
    return head + Math.max(0, repo.changes.findIndex(f => `c:${f.path}` === key))
  }
  if (at === 'branches') {
    // The framed field (three lines), the list's title, then its rows.
    if (key === 'new-branch') return 2
    return 5 + Math.max(0, branchRows(data, repo, '').indexOf(key))
  }

  return 0
}

async function stageToggle($: $, repo: Repo, key: string) {
  const path = key.slice(2)
  if (key.startsWith('s:')) await act($, repo.path, ['restore', '--staged', '--', path], `Unstaged ${path}`)
  if (key.startsWith('c:')) await act($, repo.path, ['add', '--', path], `Staged ${path}`)
}

export const register: Register = on => {
  on('session.start', ($, e, next) =>
    span('session.start', async () => {
      await $.command.register({ name: 'git', description: 'Open the git source control pane' })
      const now = await $.clock.now()
      await update($, sessionStart, at => at || now)
      // Nothing here holds up the session's start: the first look and fetch run behind it.
      void loadSettings($)
        .then(async () => startTelemetry($, (await read($, settings)).telemetry))
        .then(() => refresh($))
        .then(async () => ((await read($, settings)).fetchMinutes > 0 ? autoFetch($) : undefined))
        .catch(() => undefined)
      $.clock.every(5000, () => void tick($))
      $.clock.every(60_000, async () => {
        const { fetchMinutes } = await read($, settings)
        const isDue = fetchMinutes > 0 && (await $.clock.now()) - lastFetchAt >= fetchMinutes * 60_000
        if (isDue) void autoFetch($).catch(() => undefined)
      })

      return next(e)
    }),
  )

  on('session.end', ($, e, next) =>
    span('session.end', async () => {
      await flushTelemetry($)
      return next(e)
    }),
  )

  on('command.run', { command: 'git' }, ($) =>
    span('command.run git', async () => {
      const review = (await read($, snap)).review
      const isPlaced = await openGit($, review && review.files.length > 0 ? 'review' : 'changes')

      return { text: isPlaced ? 'Git opened.' : 'Git is open but this surface is not showing it right now.' }
    }),
  )

  // The sidebar's focus ring: remembered so ↑/↓ know where they start.
  on('ui.focus', { component: 'Pane', requestId: PANE }, ($, e, next) =>
    span(`ui.focus Pane ${PANE}`, async () => {
      if (focused === 'message' && e.element !== 'message') messageBlurs++
      focused = e.element ?? null
      await update($, editing, () => focused === 'message')
      if (focused === 'message' && !OWN_EDITOR) await update($, message, text => wrapLines(text, messageCols))
      if (e.origin.kind === 'person') void growIfInline($).catch(() => undefined)

      return next(e)
    }),
  ).catch(($, e, next) => next(e))

  // The message editor's posts: each change of its text, and Enter.
  on('ui.message', { component: 'Pane', requestId: PANE }, ($, e, next) =>
    span(`ui.message Pane ${PANE}`, async () => {
      if (e.element !== 'message') return next(e)
      const data = e.data as { kind?: string; text?: string }
      if (typeof data.text !== 'string') return {}
      if (data.kind === 'input') await update($, message, () => data.text!)
      if (data.kind === 'submit') await commit($, data.text)
      if (data.kind === 'leave') {
        messageBlurs++
        await $.ui.focus({ requestId: PANE, key: 'commit' }).catch(() => undefined)
      }
      if (data.kind === 'paste') {
        const { from, to } = e.data as { from: number; to: number }
        const raw = await readClipboard($)
        if (raw === null) return $.ui.toast('Could not read the clipboard (needs wl-paste, xclip, xsel, pbpaste or PowerShell)'), {}
        // A message, not a file: binary is refused and a long paste is cut, well under what a
        // Client's props may carry.
        if (raw === '' || raw.includes('\u0000')) return $.ui.toast('The clipboard holds no text to paste'), {}
        const clip = raw.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, '').slice(0, PASTE_MAX - (data.text.length - (to - from)))
        if (clip.length === 0) return $.ui.toast(`The message is at its ${PASTE_MAX}-character limit`), {}
        if (clip.length < raw.length) $.ui.toast(`Pasted the first ${clip.length} characters`)
        const text = data.text.slice(0, from) + clip + data.text.slice(to)
        pasted = { length: text.length, cursor: from + clip.length }
        await update($, message, () => text)
      }
      if (data.kind === 'copy') {
        const r = await $.ui.copy({ text: data.text, surface: e.surface })
        $.ui.toast(r.isCopied ? 'Copied' : `Not copied: ${r.reason}`)
      }

      return {}
    }),
  )

  // Escape is left to the engine: the pane opens with closeOnEscape.
  on('ui.key', { component: 'Pane', requestId: PANE }, ($, e, next) =>
    span(`ui.key Pane ${PANE}`, async () => {
      const isTyping = focused === 'message' || focused === 'new-branch' || focused === 'g-message'
      if (e.ctrl || e.meta) return next(e)
      if (await growIfInline($, e.key)) return {}
      const data = await read($, snap)
      const s = await read($, sel)
      if (e.key === 'escape' && isTyping) {
        const after: Record<string, string> = { message: 'commit', 'new-branch': `local:${data.repos.find(one => one.path === s.repo)?.branch ?? ''}`, 'g-message': 'g-cancel' }
        await update($, editing, () => false)
        await $.ui.focus({ requestId: PANE, key: after[focused ?? ''] ?? 'tab-changes' }).catch(() => undefined)
        return {}
      }
      if (e.key === 'escape') {
        if (s.file !== null) await select($, { file: null })
        else if ((await read($, tab)) === 'settings' && (await read($, settingsPage)) !== null) await openPage($, e.requestId, null)
        else await $.ui.close({ id: PANE })
        return {}
      }
      // Nothing of ours to scroll (it all fits, or the app scrolls the pane itself): the key goes on.
      if ((e.key === 'pageup' || e.key === 'pagedown') && maxOffset > 0) {
        await update($, bodyOffset, at => Math.min(maxOffset, Math.max(0, at + (e.key === 'pagedown' ? viewRows - 1 : 1 - viewRows))))
        return {}
      }
      const repo = data.repos.find(one => one.path === s.repo) ?? data.repos[0]
      if (!repo) return next(e)
      const at = await read($, tab)

      if ((e.key === 'left' || e.key === 'right') && !isTyping) {
        const i = TABS.findIndex(t => t.id === at)
        const to = TABS[(i + (e.key === 'right' ? 1 : TABS.length - 1)) % TABS.length]!.id
        await update($, tab, () => to)
        await update($, settingsPage, () => null)
        await update($, bodyOffset, () => 0)
        void refresh($).catch(() => undefined)
        const first = rowKeys(data, repo, to)[0]
        await $.ui.focus({ requestId: e.requestId, key: first ?? `tab-${to}` }).catch(() => undefined)
        return {}
      }
      if ((e.key === 'up' || e.key === 'down') && isTyping) return next(e)
      // No single-letter actions: while the pane holds the keys, a prompt typed into it would fire
      // them (a stray c committed). Commit, push and the rest take a press or Enter on their button.
      if (e.key === 'up' || e.key === 'down') {
        const prList = await read($, prs)
        const keys = rowKeys(data, repo, at, await read($, branchFilter), prList?.repo === repo.path ? prList.list : [])
        if (keys.length === 0) return next(e)
        const i = focused === null ? -1 : keys.indexOf(focused)
        const to = keys[Math.min(keys.length - 1, Math.max(0, i + (e.key === 'down' ? 1 : -1)))]!
        await $.ui.focus({ requestId: e.requestId, key: to }).catch(() => undefined)
        await reveal($, rowLine(data, repo, at, to))
        if (to.startsWith('s:') || to.startsWith('c:')) await select($, { file: to.slice(2), isStaged: to.startsWith('s:') })
        return {}
      }
      if (e.key === ' ' && focused && (focused.startsWith('s:') || focused.startsWith('c:'))) {
        await stageToggle($, repo, focused)
        return {}
      }

      return next(e)
    }),
  )

  on('ui.scroll', { component: 'Pane', requestId: PANE }, ($, e, next) =>
    span(`ui.scroll Pane ${PANE}`, async () => {
      await update($, bodyOffset, at => Math.min(maxOffset, Math.max(0, at + e.by)))

      return next(e)
    }),
  ).catch(($, e, next) => next(e))

  // As each main-loop turn starts (a queued prompt as it is taken up), before Claude can change
  // anything: a save point of every repo, for Review and rollback.
  on('turn.start', ($, e, next) =>
    span('turn.start', async () => {
      if (e.agentId === undefined && (await read($, settings)).autoSave) {
        const label = (e.text.trim().split('\n')[0] ?? '').slice(0, 60) || 'continued turn'
        for (const repo of (await read($, snap)).repos) await savePoint($, repo.path, label).catch(() => undefined)
      }

      return next(e)
    }),
  )

  on('tool.call', ($, e, next) =>
    span('tool.call', async () => {
      // Subagents and the main loop alike: the rules are about the repo, not who asks.
      const verdict = await guard($, e as unknown as { tool: string } & Record<string, unknown>, next.signal)
      if (typeof verdict === 'string') return { deny: verdict }
      if (verdict !== null && e.tool === 'Bash') return next({ ...e, command: verdict.command })
      const path =
        e.tool === 'Edit' || e.tool === 'Write'
          ? e.file_path
          : e.tool === 'NotebookEdit'
            ? e.notebook_path
            : e.tool === 'Bash'
              ? await $.session.cwd()
              : null
      if (path !== null) {
        // The innermost repo holding the path: a checkout nested in another wins.
        const repo = (await read($, snap)).repos
          .filter(r => path === r.path || path.startsWith(`${r.path}/`))
          .sort((a, b) => b.path.length - a.path.length)[0]
        if (repo) await update($, focus, () => repo.path)
      }
      const ran = await next(e)
      // In the background: the tool's result goes back to Claude without waiting on git, and a
      // failed refresh can never fail the call it follows.
      if (WRITES.has(e.tool)) void refresh($).catch(() => undefined)

      return ran
    }),
  ).catch(($, e, next) => {
    const command = e.tool === 'Bash' ? String((e as { command?: unknown }).command ?? '') : ''
    if (/\bgit\b/.test(command)) return { deny: 'gitsight: its rules check failed on this git command, so it was not run. Try again, and tell the person if it keeps failing.' }
    return next(e)
  })

  // Third-party bands stay on top in their order; ours sit below them in BANDS order. threads runs the same function.
  on('ui.render', { component: 'AbovePromptList' }, ($, e, next) =>
    span('ui.render AbovePromptList', async () => {
      const rows = e.props.rows
      if (!rows.some(r => bandRank(r) === BANDS.indexOf('gitsight'))) return next(e)
      return next({ ...e, props: { ...e.props, rows: orderBands(rows) } })
    }),
  ).catch(($, e, next) => next(e))

  on('ui.render', { component: 'AbovePrompt' }, ($, e, next) =>
    span('ui.render AbovePrompt', async () => {
      const isTerminal = e.surface === 'terminal'
      if (isTerminal) terminalColumns = e.props.bodyColumns
      // The apps dock the pane at any width; only a narrow terminal needs the whole window.
      const open = (at: Tab, one?: Repo) => openGit($, at, one, isTerminal && e.props.bodyColumns < DOCK_COLUMNS)
      const data = await read($, snap)
      if (e.props.hasSurvey || data.repos.length === 0) return next(e)
      const { Box, Button, Text } = $.ui.resolve(e)
      const s = await read($, sel)
      const at = await read($, focus)
      // One repo, the one Claude is working in; until it touches one, the sidebar's pick.
      const prefs = await read($, settings)
      const repo = data.repos.find(r => prefs.followClaude && r.path === at) ?? data.repos.find(r => r.path === s.repo) ?? data.repos[0]!
      const isStale = await read($, fetching)
      const others = data.repos.filter(r => r !== repo)
      const othersDirty = others.filter(isDirty).length

      // Only the next steps that make sense now, in the plain-word style of the rows around it.
      const actions: { key: string; label: string; press: () => unknown }[] = []
      const prList = await read($, prs)
      const ownPrs = prList?.repo === repo.path ? prList.list.filter(p => p.head === repo.branch) : []
      if (ownPrs.length > 0) {
        const first = ownPrs[0]!
        const mark = { pass: ' ✓', fail: ' ✗', pending: ' ◌', none: '' }[first.checks]
        actions.push({ key: 'pr', label: `#${first.number}${mark}${ownPrs.length > 1 ? ` +${ownPrs.length - 1}` : ''}`, press: () => open('branches', repo) })
      }
      const toReview = data.review?.repo === repo.path ? data.review.files.length : 0
      if (toReview > 0) actions.push({ key: 'review', label: `Review ${toReview}`, press: () => open('review', repo) })
      if (isDirty(repo)) {
        actions.push({ key: 'snapshot', label: 'Snapshot', press: () => snapshot($, repo) })
        actions.push({ key: 'commit', label: 'Commit', press: () => open('changes', repo) })
      }
      if (repo.upstream === null && !repo.branch.startsWith('HEAD')) {
        actions.push({ key: 'publish', label: 'Publish', press: () => syncRepo($, repo) })
      } else if (repo.behind > 0) {
        actions.push({ key: 'pull', label: `Pull ${repo.behind}`, press: () => pull($, repo) })
      } else if (repo.ahead > 0) {
        actions.push({ key: 'push', label: `Push ${repo.ahead}`, press: () => push($, repo) })
      }
      if (others.length > 0) {
        const label = `+${others.length} repo${others.length > 1 ? 's' : ''}${othersDirty > 0 ? ` · ${othersDirty} dirty` : ''}`
        actions.push({ key: 'repos', label, press: () => open('changes') })
      }

      // The buttons keep their width; the left side gives way (see fitLeft).
      const right = actions.reduce((n, a) => n + width(a.label) + 2, 0)
      const bandRules = rulesOf(await read($, rules), repo.path)
      // Shown in the warning colour: a real limit on what Claude may do here.
      const limit = !bandRules.isWritable ? 'read-only' : isProtected(bandRules.protected, repo.branch) ? 'protected' : ''
      const isInStep = repo.upstream !== null && repo.ahead + repo.behind === 0
      const syncText = isInStep && !prefs.showZeroSync ? '' : sync(repo)
      const left = fitLeft(repo.name, repo.branch, syncText, fileCounts(repo), e.props.bodyColumns - right - 2 - (limit ? limit.length + 2 : 0))
      // A rule fills whatever width the band lays this row out at: an over-long line wraps and
      // the one-row box hides the rest, so the edge always matches the rows around it.
      // The apps frame each band themselves, in a font whose dashes don't fit a count of columns.
      const rule = isTerminal && (
        <Box height={1} overflow="hidden">
          <Text dimColor>{'─'.repeat(e.props.bodyColumns + 10)}</Text>
        </Box>
      )
      const dot = <Text dimColor>{isTerminal ? '  ·  ' : '·'}</Text>

      // Always one line, whatever the number of repos: the full list lives in the sidebar.
      // Bands stack with no gap between plugins, so dim rules set this one apart.
      return (
        <Box flexDirection="column">
          {rule}
          <Box justifyContent="space-between">
            {/* Each value is its own button: name opens the sidebar on this repo, the branch opens
                Branches, ⇣⇡ syncs (publishes, pulls then pushes, or fetches when in step), the
                counts open Changes. */}
            <Box gap={isTerminal ? 0 : 1}>
              <Button key="name" plain onPress={() => open('changes', repo)}>
                <Text bold>{`▣ ${repo.name}`}</Text>
              </Button>
              {dot}
              <Button key="branch" plain onPress={() => open('branches', repo)}>
                {left.branch}
              </Button>
              {limit ? <Text color="warning">{isTerminal ? `  ${limit}` : limit}</Text> : null}
              {left.sync ? dot : null}
              {left.sync ? (
                <Button key="sync" plain dimColor={isStale || repo.ahead + repo.behind === 0} onPress={() => syncRepo($, repo)}>
                  {left.sync}
                </Button>
              ) : null}
              {left.counts ? dot : null}
              {left.counts ? (
                <Button key="counts" plain onPress={() => open('changes', repo)}>
                  {left.counts}
                </Button>
              ) : null}
            </Box>
            <Box gap={2}>
              {actions.map(a => (
                <Button key={a.key} label={a.label} plain onPress={a.press} />
              ))}
            </Box>
          </Box>
        </Box>
      )
    }),
  )

  on('ui.render', { component: 'Pane', requestId: PANE }, ($, e) =>
    span(`ui.render Pane ${PANE}`, async () => {
      // The apps seat, frame and scroll the pane themselves: everything seat-related is the terminal's.
      const isTerminal = e.surface === 'terminal'
      if (isTerminal) {
        // Full, then inline with nothing asking the person: they pressed Esc (the surface keeps that
        // key to leave full screen), so the pane closes rather than shrinking. A dialog that pushes
        // it inline covers the prompt, and then it stays.
        if (seat === 'full' && e.props.placement === 'inline') {
          hasLeftFull = true
          if (!e.props.isPromptCovered) void $.ui.close({ id: PANE }).catch(() => undefined)
        }
        // Docked, then inline: the window got too narrow to dock. Close rather than squeeze it above
        // the prompt; /git or a band button reopens it full screen.
        if (seat === 'dock' && e.props.placement === 'inline') void $.ui.close({ id: PANE }).catch(() => undefined)
        seat = e.props.placement
      }
      const data = await read($, snap)
      const s = await read($, sel)
      const repo = data.repos.find(one => one.path === s.repo) ?? data.repos[0]
      const elements = $.ui.resolve(e)
      const { Box, Button, Code, Input, Text } = elements
      // Surfaces without Client keep the engine's Input for the message.
      const Client = 'Client' in elements ? elements.Client : null
      if (!repo) return <Text dimColor>No git repositories in this folder.</Text>
      const width = e.props.bodyColumns
      // Same dim rule as the band's, so every line in the view matches.
      const rule = isTerminal && (
        <Box height={1} overflow="hidden">
          <Text dimColor>{'─'.repeat(width + 10)}</Text>
        </Box>
      )

      // A tab kept from an older version of the code (atoms outlive a reload) falls back to Changes.
      const kept = await read($, tab)
      const current: Tab = TABS.some(t => t.id === kept) ? kept : 'changes'
      const runs = await read($, log)
      const draft = await read($, message)
      const isEditing = (await read($, editing)) && focused === 'message'
      // Lines the message wraps to inside the frame (2 cells of border, 2 of padding).
      const textCols = Math.max(10, width - 4 - 4)
      // The focused field keeps a column at its right for its own key hint (⏎ commit · \⏎ new
      // line) and cuts lines longer than what's left, so the text is broken to that width while
      // typing, and to the box's full width otherwise.
      messageCols = OWN_EDITOR ? 72 : Math.max(20, textCols - HINT_COLS)
      const shownDraft = isEditing ? draft : wrapLines(draft, textCols)
      // The own editor soft-wraps; its rows plus a spare and its key-help line.
      messageRows = OWN_EDITOR
        ? Math.min(15, Math.max(3, layout(draft, textCols - 1).length + 2))
        : Math.min(14, Math.max(3, shownDraft.split('\n').length + (isEditing ? 1 : 0)))
      const inner = Math.max(20, width - 4)
      // Off the terminal a count of columns misses the edge, so rows take the pane's own width.
      const fillWidth = isTerminal ? inner : '100%'
      const blank = <Text> </Text>
      const heading = (title: string) => <Text bold>{title}</Text>
      // A section title: small caps label and a rule to the edge, so it can't be mistaken for an entry.
      type Action = { key: string; label: string; press: () => unknown; isDim?: boolean }
      // A dim capitalised title ruled to the edge; actions, if any, end the rule at the right.
      const section = (title: string, actions: Action[] = [], isTight = false) => {
        const actionCols = actions.length === 0 ? 0 : 1 + actions.reduce((n, a) => n + textWidth(a.label), 0) + 2 * (actions.length - 1)

        return (
          <Box flexDirection="column">
            <Box width={fillWidth} gap={1} justifyContent="space-between">
              <Text dimColor wrap="truncate-end">
                {isTerminal ? `${title.toUpperCase()} ${'─'.repeat(Math.max(0, inner - title.length - 1 - actionCols))}` : title.toUpperCase()}
              </Text>
              {actions.length > 0 && (
                <Box gap={2}>
                  {actions.map(a => (
                    <Button key={a.key} plain dimColor={a.isDim ?? true} label={a.label} onPress={a.press} />
                  ))}
                </Box>
              )}
            </Box>
            {!isTight && blank}
          </Box>
        )
      }
      const diffHeading = (title: string) => (
        <Box width={fillWidth} justifyContent="space-between">
          <Text bold wrap="truncate-end">{title}</Text>
          <Button key="close-diff" label="✕ Close diff" plain dimColor onPress={() => select($, { file: null })} />
        </Box>
      )
      // A list's title with its whole-list action at the right, over the rows' own [+]/[−].
      const listHeading = (title: string, key: string, label: string, press: () => unknown) => (
        <Box key={`row-${key}`} width={fillWidth} justifyContent="space-between">
          <Text bold>{title}</Text>
          <Button key={key} label={label} plain dimColor onPress={press} />
        </Box>
      )
      // Plain rows with a ❯ on the picked one, as Claude Code's own lists draw.
      const fileRow = (f: { path: string; code: string }, isStaged: boolean) => {
        const isPicked = s.file === f.path && s.isStaged === isStaged
        const key = `${isStaged ? 's' : 'c'}:${f.path}`

        return (
          <Box key={`row-${key}`} width={fillWidth} justifyContent="space-between">
            <Button key={key} plain onPress={() => select($, { file: f.path, isStaged })}>
              <Text color={isPicked ? 'permission' : undefined}>{isPicked ? '❯ ' : '  '}</Text>
              <Text color={codeColor(f.code)}>{f.code}</Text>
              <Text bold={isPicked}>{`  ${baseName(f.path)}`}</Text>
              <Text dimColor>{dirName(f.path) ? `  ${dirName(f.path)}` : ''}</Text>
            </Button>
            <Button
              key={`${isStaged ? 'unstage' : 'stage'}:${f.path}`}
              label={isStaged ? '[−]' : '[+]'}
              plain
              dimColor
              onPress={() =>
                isStaged
                  ? act($, repo.path, ['restore', '--staged', '--', f.path], `Unstaged ${f.path}`)
                  : act($, repo.path, ['add', '--', f.path], `Staged ${f.path}`)
              }
            />
          </Box>
        )
      }

      // The graph's newest commit, and the push the repo needs: Changes and Graph both offer it.
      const head = data.graph.find(line => line.sha !== '')
      const toPush = pushLabel(repo, head !== undefined)
      // Lit once pressing it would commit: files staged and a message written.
      const canCommit = repo.staged.length > 0 && draft.trim() !== ''
      const commitLabel = repo.staged.length > 0 ? ` ✓ Commit ${repo.staged.length} ` : ' ✓ Commit '
      // The message's buttons stay on one line: their words shorten until the row fits (✨ takes two cells).
      const words =
        [
          { push: '↑ Commit & push', clear: '✕ Clear', draft: '✨ Draft message' },
          { push: '↑ & push', clear: '✕', draft: '✨ Draft' },
        ].find(w => textWidth(commitLabel + w.push + w.draft) + 1 + 4 + (draft === '' ? 0 : textWidth(w.clear) + 2) <= inner) ?? { push: '↑ & push', clear: '✕', draft: '✨' }
      const changes = (
        <Box flexDirection="column">
          {/* Same key either way, so the focus ring moving onto it swaps in the field. */}
          <Box borderStyle="round" borderDimColor={!isEditing} borderColor={isEditing ? 'permission' : undefined} width={fillWidth} paddingX={1} flexDirection="column">
            {OWN_EDITOR && Client ? (
              // Its cursor, wrapping and mouse count in monospaced cells.
              <Box mono>
                <Client
                  key="message"
                  module="./editor.tsx"
                  width={textCols}
                  height={messageRows}
                  props={{
                    // Control characters (from a binary paste, say) are refused by the surface: never handed over.
                    value: draft.slice(0, PASTE_MAX).replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ''),
                    placeholder: `Message (commit on ${repo.branch})`,
                    hint: [
                      ['Ctrl+Enter', 'commit'],
                      ['Enter', 'new line'],
                      ['Ctrl+V', 'paste'],
                      ['Tab', 'leave'],
                    ],
                    blurs: messageBlurs,
                    ...(pasted ? { cursor: pasted.cursor, cursorForLength: pasted.length } : {}),
                  }}
                />
              </Box>
            ) : isEditing ? (
              <Input
                key="message"
                rows={messageRows}
                placeholder={`Message (commit on ${repo.branch})`}
                value={draft}
                submitLabel="commit"
                onInput={text => void update($, message, () => text)}
                onSubmit={text => void commit($, text)}
              />
            ) : (
              <Box height={messageRows} flexDirection="column">
                <Button
                  key="message"
                  plain
                  onPress={() => {
                    focused = 'message'
                    return update($, editing, () => true)
                  }}
                >
                  {draft === '' ? <Text dimColor>{`Message (commit on ${repo.branch})`}</Text> : <Text wrap="wrap">{shownDraft}</Text>}
                </Button>
              </Box>
            )}
          </Box>
          <Box width={fillWidth} justifyContent="space-between">
            <Box gap={2}>
              <Button key="commit" plain onPress={() => commit($, draft)}>
                {canCommit ? (
                  <Text bold backgroundColor="permission" color="inverseText">{commitLabel}</Text>
                ) : (
                  <Text dimColor>{commitLabel}</Text>
                )}
              </Button>
              <Button key="commit-push" plain dimColor={!canCommit} label={words.push} onPress={() => commit($, draft, true)} />
            </Box>
            <Box gap={2}>
              {draft !== '' && <Button key="clear-message" plain dimColor label={words.clear} onPress={() => update($, message, () => '')} />}
              <Button key="ai" plain dimColor={!isDirty(repo)} label={words.draft} onPress={() => aiMessage($)} />
            </Box>
          </Box>
          {blank}
          {repo.staged.length > 0 &&
            listHeading(`Staged · ${repo.staged.length}`, 'unstage-all', '[− all]', () =>
              act($, repo.path, ['restore', '--staged', '--', '.'], 'Unstaged everything'),
            )}
          {repo.staged.map(f => fileRow(f, true))}
          {repo.staged.length > 0 && blank}
          {repo.changes.length > 0
            ? listHeading(`Changes · ${repo.changes.length}`, 'stage-all', '[+ all]', () => act($, repo.path, ['add', '-A'], 'Staged everything'))
            : heading('Changes · 0')}
          {repo.changes.length === 0 && <Text dimColor>  Working tree clean.</Text>}
          {repo.changes.map(f => fileRow(f, false))}
          {s.file !== null && blank}
          {s.file !== null && diffHeading(`${s.file}${s.isStaged ? ' · staged' : ''}`)}
          {s.file !== null &&
            (data.diff === '' ? (
              <Text dimColor>  No textual diff.</Text>
            ) : (
              <Code source={data.diff} format="diff" path={s.file} wrap="truncate-end" />
            ))}
        </Box>
      )

      // The branch's last commit, while it is only here: undo it (its changes go back to staged)
      // or reword it. A pushed commit is left alone, since changing it would rewrite shared history.
      const isUnpushed = repo.upstream === null || repo.ahead > 0
      const reword = await read($, rewording)
      const lastCommit =
        head && isUnpushed ? (
          <Box flexDirection="column">
            {section('Last commit')}
            <Text wrap="truncate-end">
              <Text color="suggestion">{`${head.sha}  `}</Text>
              {head.subject}
            </Text>
            <Text dimColor>{repo.upstream === null ? 'Not published yet' : `Not pushed · ${repo.ahead} ahead of ${repo.upstream}`}</Text>
            {blank}
            {reword === null ? (
              <Box gap={2}>
                <Button key="g-undo" plain label="[↶ Undo commit]" onPress={() => undoCommit($, repo)} />
                <Button key="g-reword" plain label="[✎ Reword]" onPress={() => startReword($, repo)} />
                {toPush !== null && <Button key="g-push" plain label={toPush} onPress={() => syncRepo($, repo)} />}
              </Box>
            ) : (
              <Box flexDirection="column">
                <Box borderStyle="round" borderColor="permission" width={fillWidth} paddingX={1}>
                  <Input
                    key="g-message"
                    rows={Math.min(8, Math.max(3, reword.split('\n').length + 1))}
                    value={reword}
                    submitLabel="save"
                    onInput={text => void update($, rewording, () => text)}
                    onSubmit={text => void saveReword($, repo, text)}
                  />
                </Box>
                <Button key="g-cancel" plain dimColor label="Cancel" onPress={() => update($, rewording, () => null)} />
              </Box>
            )}
            {blank}
            {section('History')}
          </Box>
        ) : null
      const graph = (
        <Box flexDirection="column">
          {lastCommit}
          {data.graph.map(line => (
            <Text wrap="truncate-end">
              <Text color="permission">{line.lanes}</Text>
              {line.refs ? <Text color="suggestion">{line.refs} </Text> : ''}
              {line.subject}
              {line.author ? <Text dimColor> {line.author}</Text> : ''}
            </Text>
          ))}
        </Box>
      )

      // One list, current branch first then most recent, a remote branch only when there is no
      // local one of its name. The field above it filters as you type; Enter switches to the one
      // match or creates the name. Pull, push and fetch live on the band's ⇣⇡.
      const filter = (await read($, branchFilter)).trim()
      const allBranches = branchRows(data, repo, '')
      const shown = branchRows(data, repo, filter)
      const exact = shown.find(v => v.slice(v.indexOf(':') + 1) === filter)
      // Pull requests: their own list, since one branch can have several, each into a different
      // target. The current branch's come first; the find field narrows these too.
      const prData = await read($, prs)
      const picked = await read($, prPicked)
      const prRows = prRowsOf(prData?.repo === repo.path ? prData.list : [], repo, filter)
      const prSection =
        prData?.repo === repo.path && prData.note === '' ? (
          <Box flexDirection="column">
            {blank}
            {blank}
            {section(`Pull requests · ${prRows.length}`, [{ key: 'pr-new', label: '[+ PR]', press: () => createPr($, repo) }])}
            {prRows.length === 0 && <Text dimColor>{filter ? '  No PR matches.' : '  No open pull requests.'}</Text>}
            {prRows.map(pr => {
              const isPicked = pr.number === picked
              const isOwn = pr.head === repo.branch

              return (
                <Box key={`row-pr:${pr.number}`} flexDirection="column">
                  <Box width={fillWidth} justifyContent="space-between">
                    <Button key={`pr:${pr.number}`} plain dimColor={!isOwn && !isPicked} onPress={() => update($, prPicked, at => (at === pr.number ? null : pr.number))}>
                      <Text color={isPicked ? 'permission' : undefined}>{isPicked ? '❯ ' : '  '}</Text>
                      <Text color="suggestion">{`#${pr.number}  `}</Text>
                      {pr.title}
                    </Button>
                    <Text color={pr.checks === 'fail' ? 'error' : pr.checks === 'pass' ? 'success' : undefined} dimColor={pr.checks !== 'fail'} wrap="truncate-start">
                      {prStatus(pr)}
                    </Text>
                  </Box>
                  <Text dimColor wrap="truncate-end">{`      ${pr.head} → ${pr.base}${pr.author ? `  · ${pr.author}` : ''}`}</Text>
                  {isPicked && (
                    <Box gap={2} paddingLeft={6}>
                      <Button key={`pr-open:${pr.number}`} plain label="[↗ Open]" onPress={() => prAct($, repo, ['pr', 'view', String(pr.number), '--web'], `Opened #${pr.number} in the browser`)} />
                      {!isOwn && (
                        <Button key={`pr-checkout:${pr.number}`} plain label="[⇄ Check out]" onPress={() => prAct($, repo, ['pr', 'checkout', String(pr.number)], `Checked out #${pr.number}`)} />
                      )}
                      <Button key={`pr-draft:${pr.number}`} plain label={pr.isDraft ? '[Ready for review]' : '[Convert to draft]'} onPress={() => toggleDraft($, repo, pr)} />
                    </Box>
                  )}
                </Box>
              )
            })}
          </Box>
        ) : null
      const branches = (
        <Box flexDirection="column">
          {section(filter ? `Branches · ${shown.length} of ${allBranches.length}` : `Branches · ${allBranches.length}`, [
            { key: 'b-stash', label: '[⊟ Stash]', press: () => act($, repo.path, ['stash', 'push', '-u'], 'Stashed changes') },
            { key: 'b-pop', label: '[⊞ Pop]', press: () => act($, repo.path, ['stash', 'pop'], 'Popped stash') },
          ], true)}
          <Box borderStyle="round" borderDimColor width={fillWidth} paddingX={1}>
            <Input
              key="new-branch"
              placeholder="Find or create a branch"
              value={filter}
              submitLabel={!filter ? 'create' : exact || shown.length === 1 ? 'switch' : 'create'}
              onInput={text => void update($, branchFilter, () => text)}
              onSubmit={text => {
                const name = text.trim()
                if (!name) return
                void update($, branchFilter, () => '')
                const target = exact ?? (shown.length === 1 ? shown[0] : undefined)
                if (target) void checkout($, repo, target)
                else void act($, repo.path, ['switch', '-c', name], `Switched to new branch ${name}`)
              }}
            />
          </Box>
          {blank}
          {shown.map(v => {
            const name = v.slice(v.indexOf(':') + 1)
            const isCurrent = v === `local:${repo.branch}`

            return (
              <Button key={v} plain dimColor={!isCurrent} onPress={() => checkout($, repo, v)}>
                {isCurrent ? <Text bold>{`❯ ${name}`}</Text> : `  ${name}`}
                {isCurrent ? <Text dimColor>{`  current  ${sync(repo)}`}</Text> : v.startsWith('remote:') ? <Text dimColor>{'  remote'}</Text> : ''}
              </Button>
            )
          })}
          {filter && !exact && <Text dimColor wrap="truncate-end">{`  Enter creates ${filter} from ${repo.branch}`}</Text>}
          {prSection}
        </Box>
      )

      const prefs = await read($, settings)
      const repoRules = rulesOf(await read($, rules), repo.path)
      const choice = (key: string, label: string, isOn: boolean, press: () => unknown) => (
        <Button key={key} plain dimColor={!isOn} onPress={press}>
          {isOn ? <Text bold color="permission">{`● ${label}`}</Text> : `○ ${label}`}
        </Button>
      )
      const setting = (title: string, note: string, choices: ReturnType<typeof choice>[]) => (
        <Box flexDirection="column">
          {heading(title)}
          <Text dimColor wrap="wrap">{`  ${note}`}</Text>
          <Box gap={2} paddingLeft={2}>
            {choices}
          </Box>
          {blank}
        </Box>
      )
      const page = await read($, settingsPage)
      const allRules = await read($, rules)
      const failures = runs.filter(r => r.exitCode !== 0).length
      const category = (key: string, title: string, note: string, press: () => unknown, isWarning = false) => (
        <Box key={`row-${key}`} flexDirection="column">
          <Button key={key} plain onPress={press}>
            <Text bold>{title}</Text>
            <Text dimColor>{'  ›'}</Text>
          </Button>
          <Text dimColor color={isWarning ? 'warning' : undefined} wrap="truncate-end">{`  ${note}`}</Text>
          {blank}
        </Box>
      )
      const categoryList = (
        <Box flexDirection="column">
          {section('Global')}
          {category('set:page:general', 'General', 'Background fetch, the band, save points', () => openPage($, PANE, 'general'))}
          {category('set:page:globalRules', 'Rules for every repo', 'What Claude may edit, protected branches, git commands', () =>
            openPage($, PANE, 'globalRules'),
          )}
          {category('set:page:log', 'Activity', failures > 0 ? `${failures} failed or refused` : `${runs.length} commands run`, () => openPage($, PANE, 'log'), failures > 0)}
          {section('Repos')}
          {data.repos.map(one =>
            category(`set:repo:${one.path}`, one.name, allRules[one.path] ? 'Some rules differ from the global ones' : 'Follows the global rules', async () => {
              await select($, { repo: one.path, file: null })
              await openPage($, PANE, 'rules')
            }),
          )}
        </Box>
      )
      const back = (title: string) => (
        <Box flexDirection="column">
          <Box gap={2}>
            <Button key="set:back" plain onPress={() => openPage($, PANE, null)}>
              <Text bold color="permission">[‹ Back]</Text>
            </Button>
            <Text>
              <Text dimColor>{'Settings › '}</Text>
              <Text bold>{title}</Text>
            </Text>
          </Box>
          {blank}
        </Box>
      )
      const logPage = (
        <Box flexDirection="column">
          {back('Activity')}
          {!runs.some(run => run.repo === repo.path) && <Text dimColor>Nothing run yet in this repo. Commands gitsight runs, and calls the rules refused, show here.</Text>}
          {/* A log: one line per command, newest first, time and outcome in fixed columns; a
              failure's error sits indented under it. */}
          {[...runs].filter(run => run.repo === repo.path).reverse().map((run, i) => {
            const time = run.at ? new Date(run.at).toTimeString().slice(0, 8) : '--:--:--'
            const isFailed = run.exitCode !== 0

            return (
              <Box key={`log-${i}`} flexDirection="column">
                <Text wrap="truncate-end">
                  <Text dimColor>{`${time}  `}</Text>
                  {isFailed ? <Text color="error">{'✗ '}</Text> : <Text color="success">{'✓ '}</Text>}
                  {run.argv.replace(/\s*\n\s*/g, ' ⏎ ')}
                </Text>
                {isFailed && run.stderr && (
                  <Text color="error" dimColor wrap="truncate-end">{`            ${lastLine(run.stderr)}`}</Text>
                )}
              </Box>
            )
          })}
        </Box>
      )
      const generalPage = (
        <Box flexDirection="column">
          {back('General')}
          {setting(
            'Background fetch',
            'Fetches every repo with a remote, so ⇣⇡ stay current. Downloads refs only.',
            [0, 1, 3, 10].map(m =>
              choice(`set:fetch:${m}`, m === 0 ? 'Off' : `${m} min`, prefs.fetchMinutes === m, () => setSetting($, { fetchMinutes: m })),
            ),
          )}
          {setting('Band follows Claude', 'The band shows the repo Claude last worked in. Off: the repo picked here.', [
            choice('set:follow:on', 'On', prefs.followClaude, () => setSetting($, { followClaude: true })),
            choice('set:follow:off', 'Off', !prefs.followClaude, () => setSetting($, { followClaude: false })),
          ])}
          {setting('Show ⇣0 ⇡0 when in step', 'Off: the band shows ahead/behind only when there is something to pull or push.', [
            choice('set:zero:on', 'On', prefs.showZeroSync, () => setSetting($, { showZeroSync: true })),
            choice('set:zero:off', 'Off', !prefs.showZeroSync, () => setSetting($, { showZeroSync: false })),
          ])}
          {setting(
            'Save points before each prompt',
            'Records every repo as each prompt starts running, so Review can show and roll back what Claude changed. The newest 20 are kept, outside the stash.',
            [
              choice('set:auto:on', 'On', prefs.autoSave, () => setSetting($, { autoSave: true })),
              choice('set:auto:off', 'Off', !prefs.autoSave, () => setSetting($, { autoSave: false })),
            ],
          )}
          {setting(
            'Fewer prompts from threads',
            'Background threads only: a discard is saved first and runs, and a thread in a worktree of its own may discard and rewrite there. Off: they ask like the main chat.',
            [
              choice('set:ease:on', 'On', prefs.easeThreads, () => setSetting($, { easeThreads: true })),
              choice('set:ease:off', 'Off', !prefs.easeThreads, () => setSetting($, { easeThreads: false })),
            ],
          )}
          {setting(
            'Local telemetry',
            `Logs which hooks and git commands ran, their timings and errors, to a file on this machine. Nothing is sent anywhere.${prefs.telemetry && telemetryFile() ? ` ${telemetryFile()}` : ''}`,
            [
              choice('set:telemetry:on', 'On', prefs.telemetry, () => setSetting($, { telemetry: true })),
              choice('set:telemetry:off', 'Off', !prefs.telemetry, () => setSetting($, { telemetry: false })),
            ],
          )}
          {heading('Pull requests')}
          <Text dimColor wrap="wrap">
            {ghState === 'ok'
              ? '  Shown under Branches, read with the GitHub CLI about once a minute.'
              : ghState === 'missing'
                ? '  Need the GitHub CLI (gh), which was not found. Install it from cli.github.com, then run gh auth login.'
                : ghState === 'signedOut'
                  ? '  The GitHub CLI is installed but signed out: run gh auth login.'
                  : '  Checking for the GitHub CLI…'}
          </Text>
        </Box>
      )
      // One table: a label column, then the choices; no notes under each row.
      const ruleRow = (key: string, label: string, control: RenderChildren) => (
        <Box key={key} gap={2} alignItems="center">
          <Box width={27} flexShrink={0}>
            <Text>{label}</Text>
          </Box>
          {control}
        </Box>
      )
      const rulesPage = (key: string, title: string) => {
        const r = rulesOf(allRules, key)
        const own = key === ALL ? undefined : allRules[key]
        // In a repo's page a bold label marks a rule that differs from the global one.
        const label = (text: string, isOwn: boolean) => (isOwn ? <Text bold color="permission">{text}</Text> : <Text>{text}</Text>)
        const row = (rowKey: string, text: string, isOwn: boolean, control: RenderChildren) => (
          <Box key={rowKey} gap={2} alignItems="center">
            <Box width={27} flexShrink={0}>
              {label(text, isOwn)}
            </Box>
            {control}
          </Box>
        )
        const k = key === ALL ? 'all' : 'rule'

        return (
          <Box flexDirection="column">
            {back(title)}
            {key === ALL ? (
              <Text dimColor wrap="wrap">Every repo follows these unless its own rules say otherwise.</Text>
            ) : (
              <Box gap={2}>
                <Text dimColor>{own ? 'Highlighted rows differ from the global rules.' : 'Follows the global rules.'}</Text>
                {own ? <Button key={`${k}:reset`} plain label="[Use global rules]" onPress={() => setRules($, key, null)} /> : ''}
              </Box>
            )}
            {blank}
            {section('Access')}
            {row(`row-${k}:write`, 'Claude may edit files', own?.isWritable !== undefined, [
              choice(`${k}:write:on`, 'On', r.isWritable, () => setRules($, key, { isWritable: true })),
              choice(`${k}:write:off`, 'Off', !r.isWritable, () => setRules($, key, { isWritable: false })),
            ])}
            {row(
              `row-${k}:protected`,
              'Protected branches',
              own?.protected !== undefined,
              <Box borderStyle="round" borderDimColor flexGrow={1} paddingX={1}>
                <Input
                  key={`${k}:protected`}
                  placeholder="main, release/*"
                  value={r.protected.join(', ')}
                  submitLabel="save"
                  onSubmit={text => void setRules($, key, { protected: text.split(',').map(t => t.trim()).filter(Boolean) })}
                />
              </Box>,
            )}
            {row(
              `row-${k}:prefix`,
              'Branch prefix',
              own?.branchPrefix !== undefined,
              <Box borderStyle="round" borderDimColor flexGrow={1} paddingX={1}>
                <Input
                  key={`${k}:prefix`}
                  placeholder="dev/*"
                  value={r.branchPrefix}
                  submitLabel="save"
                  onSubmit={text => void setRules($, key, { branchPrefix: text.trim() })}
                />
              </Box>,
            )}
            {blank}
            {section('Git commands')}
            {GROUPS.map(g =>
              row(
                `row-${k}:${g.id}`,
                g.label,
                own?.git?.[g.id] !== undefined,
                (['allow', 'ask', 'block'] as const).map(v =>
                  choice(`${k}:${g.id}:${v}`, v === 'allow' ? 'Allow' : v === 'ask' ? 'Ask' : 'Block', r.git[g.id] === v, () =>
                    setRules($, key, { git: { [g.id]: v } }),
                  ),
                ),
              ),
            )}
          </Box>
        )
      }
      const settingsBody = page === 'general' ? generalPage : page === 'rules' ? rulesPage(repo.path, `Rules for ${repo.name}`) : page === 'globalRules' ? rulesPage(ALL, 'Rules for every repo') : page === 'log' ? logPage : categoryList

      const review = data.review?.repo === repo.path ? data.review : null
      const hm = (ms: number) => {
        const d = new Date(ms)
        return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
      }
      const pickedReview = review?.files.find(f => f.path === s.file)
      const reviewBody = !review?.from ? (
        <Text dimColor wrap="wrap">
          {prefs.autoSave
            ? 'Nothing to review yet. A save point is recorded before each prompt runs; what Claude changes after it shows here.'
            : 'Auto-save is off (Settings › General), so there are no save points to review against.'}
        </Text>
      ) : (
        <Box flexDirection="column">
          {section('Since')}
          {review.saves.map(p => (
            <Button key={`v-from:${p.ref}`} plain dimColor={p.ref !== review.from!.ref} onPress={() => update($, reviewFrom, () => p.ref).then(() => refresh($))}>
              {p.ref === review.from!.ref ? <Text bold color="permission">{'● '}</Text> : '○ '}
              <Text dimColor>{`${hm(p.at)}  `}</Text>
              {p.label}
            </Button>
          ))}
          {blank}
          {section(`Changed · ${review.files.length}`)}
          {review.files.length === 0 && <Text dimColor>No changes since this save point.</Text>}
          {review.files.map(f => {
            const isPicked = f === pickedReview

            return (
              <Box key={`row-v:${f.path}`} width={fillWidth} justifyContent="space-between">
                <Button key={`v:${f.path}`} plain onPress={() => select($, { file: f.path, isStaged: false })}>
                  <Text color={isPicked ? 'permission' : undefined}>{isPicked ? '❯ ' : '  '}</Text>
                  <Text color={codeColor(f.code)}>{f.code}</Text>
                  <Text bold={isPicked}>{`  ${baseName(f.path)}`}</Text>
                  <Text dimColor>{dirName(f.path) ? `  ${dirName(f.path)}` : ''}</Text>
                  <Text dimColor>{f.added + f.removed > 0 ? `  +${f.added} −${f.removed}` : ''}</Text>
                </Button>
                <Button key={`v-undo:${f.path}`} label="[↺]" plain dimColor onPress={() => rollBack($, repo, [f.path])} />
              </Box>
            )
          })}
          {review.commits > 0 && (
            <Text color="warning" wrap="wrap">{`${review.commits} commit${review.commits === 1 ? '' : 's'} made since; rolling back restores files only.`}</Text>
          )}
          {blank}
          {review.files.length > 0 && (
            <Box gap={2}>
              <Button key="v-rollback" plain onPress={() => rollBack($, repo, review.files.map(f => f.path))}>
                <Text bold backgroundColor="permission" color="inverseText">{` ↺ Roll back ${review.files.length} `}</Text>
              </Button>
              <Button key="v-keep" plain label="✓ Keep" onPress={() => keep($, repo)} />
            </Box>
          )}
          {pickedReview && blank}
          {pickedReview && diffHeading(`${pickedReview.path} · since ${hm(review.from.at)}`)}
          {pickedReview &&
            (data.diff === '' ? <Text dimColor>  No textual diff.</Text> : <Code source={data.diff} format="diff" path={pickedReview.path} wrap="truncate-end" />)}
        </Box>
      )

      const body = { review: reviewBody, changes, graph, branches, settings: settingsBody }[current]
      const hints = {
        review: 'enter diff · ↺ rolls back',
        changes: 'space stage · enter opens',
        graph: head && isUnpushed ? 'enter picks' : '',
        branches: 'enter switch',
        settings: page ? 'enter picks · esc back' : 'enter opens',
      }[current]

      const diffLines = data.diff === '' ? 1 : data.diff.split('\n').length
      const bodyLines = {
        review: review?.from ? 6 + review.saves.length + review.files.length + (pickedReview ? 2 + diffLines : 0) : 2,
        changes: messageRows + 7 + (repo.staged.length > 0 ? 2 + repo.staged.length : 0) + Math.max(1, repo.changes.length) + (s.file !== null ? 2 + diffLines : 0),
        graph: data.graph.length + (head && isUnpushed ? 10 + (reword === null ? 0 : 6) : 0),
        branches: 7 + shown.length + (prSection ? 4 + prRows.length * 2 + (picked !== null ? 1 : 0) : 0),
        settings: page === 'rules' || page === 'globalRules' ? 16 + GROUPS.length : page === 'log' ? 3 + runs.length : page === 'general' ? 18 : 14 + data.repos.length * 3,
      }[current]
      // Header: rule, tabs, rule, repos (as many lines as they wrap to), blank, then the branch
      // line and a blank in Review and Changes; Graph and Branches show it in their rows. Footer: rule, hints.
      const hasRepos = current !== 'settings' || page === 'log'
      const hasBranchLine = current === 'review' || current === 'changes'
      // Nothing to pull or push: no button. Behind: the counts beside it say which way, so one word does.
      const branchAction = repo.upstream !== null && repo.behind > 0 ? '[⇅ Sync]' : toPush
      const repoWidths = data.repos.map(one => textWidth(one.name) + (one === repo ? 2 : 0) + (isDirty(one) ? 1 : 0))
      const headerRows = 4 + (hasRepos ? wrappedRows(repoWidths, 2, width - 2) : 0) + (hasBranchLine ? 2 : 0)
      const isInField = focused === 'message' || focused === 'new-branch' || focused === 'g-message'
      const hintText = isInField
        ? 'esc leave field'
        : [hints, '←→ tabs', '↑↓ rows', s.file !== null ? 'esc close diff' : current === 'settings' && page ? '' : 'esc close'].filter(Boolean).join(' · ')
      const hintRows = Math.max(1, Math.ceil(textWidth(hintText) / Math.max(1, width - 2)))
      if (isTerminal) {
        viewRows = Math.max(3, e.props.scroll.bodyRows - headerRows - 1 - hintRows)
        maxOffset = Math.max(0, bodyLines - viewRows)
      }
      const offset = Math.max(0, Math.min(await read($, bodyOffset), maxOffset)) || 0

      // The tab row fits the sidebar's width: icons and words while they fit, then words only,
      // then only the open tab keeps its word. The pane's own title already says Git.
      const tabText = (t: (typeof TABS)[number], fit: 'full' | 'words' | 'icons') =>
        fit === 'full' ? `${t.icon} ${t.word}` : fit === 'words' || t.id === current ? t.word : t.icon
      const rowWidth = (fit: 'full' | 'words' | 'icons') =>
        TABS.reduce((n, t) => n + textWidth(tabText(t, fit)) + 3, 0)
      const fit = (['full', 'words', 'icons'] as const).find(f => rowWidth(f) <= width - 2) ?? 'icons'

      // Laid out as Claude Code's own /plugin screen, drawn exactly as tall as the pane's window:
      // a rule, the tabs, a rule, the repo picker, the branch line, then the body (which scrolls by
      // bodyOffset under a fixed header) and the key hints pinned at the bottom. Off the terminal it
      // is as tall as it needs, for the app to scroll, with no rules or key hints.
      return (
        <Box flexDirection="column" height={isTerminal ? e.props.scroll.bodyRows : undefined} paddingX={1}>
          {rule}
          <Box gap={1}>
            {TABS.map(t => (
              <Button
                key={`tab-${t.id}`}
                {...(isTerminal || t.id !== current ? { plain: true as const } : { variant: 'primary' as const })}
                onPress={async () => {
                  await update($, tab, () => t.id)
                  await update($, settingsPage, () => null)
                  await update($, bodyOffset, () => 0)
                  void refresh($).catch(() => undefined)
                }}
              >
                {!isTerminal ? (
                  tabText(t, fit)
                ) : t.id === current ? (
                  <Text bold backgroundColor="permission" color="inverseText">{` ${tabText(t, fit)} `}</Text>
                ) : (
                  <Text>{` ${tabText(t, fit)} `}</Text>
                )}
              </Button>
            ))}
          </Box>
          {rule || blank}
          {/* The repos, the open one marked. */}
          {hasRepos && (
            <Box flexWrap="wrap" columnGap={2}>
              {data.repos.map(one => (
                <Button key={`repo:${one.path}`} plain dimColor={one !== repo} onPress={() => select($, { repo: one.path, file: null })}>
                  {one === repo ? <Text bold>{`❯ ${one.name}`}</Text> : one.name}
                  {isDirty(one) ? '*' : ''}
                </Button>
              ))}
            </Box>
          )}
          {blank}
          {/* Over the scrolling body, so it stays in sight; a long branch loses its middle, never its sync. */}
          {hasBranchLine && (
            <Box width={fillWidth} justifyContent="space-between">
              <Box flexShrink={1}>
                <Text wrap="truncate-end">
                  <Text color="permission">⎇ </Text>
                  <Text bold>{middle(repo.branch, Math.max(8, inner - 4 - textWidth(sync(repo)) - (branchAction === null ? 0 : textWidth(branchAction) + 2)))}</Text>
                  {'  '}
                  {repo.upstream === null ? (
                    <Text dimColor>{sync(repo)}</Text>
                  ) : (
                    <Text>
                      <Text color={repo.behind > 0 ? 'warning' : undefined} dimColor={repo.behind === 0}>{`⇣${repo.behind} `}</Text>
                      <Text color={repo.ahead > 0 ? 'suggestion' : undefined} dimColor={repo.ahead === 0}>{`⇡${repo.ahead}`}</Text>
                    </Text>
                  )}
                </Text>
              </Box>
              {branchAction !== null && (
                <Box flexShrink={0}>
                  <Button key="push" plain onPress={() => syncRepo($, repo)}>
                    <Text bold color="permission">{branchAction}</Text>
                  </Button>
                </Box>
              )}
            </Box>
          )}
          {hasBranchLine && blank}
          {isTerminal ? (
            <Box flexDirection="column" flexGrow={1} flexShrink={1} overflow="hidden">
              <Box flexDirection="column" flexShrink={0} marginTop={-offset}>
                {body}
              </Box>
            </Box>
          ) : (
            body
          )}
          {rule}
          {/* Too narrow to dock, the pane sits above the prompt; this takes the whole window instead. */}
          {!isTerminal ? null : e.props.placement === 'inline' ? (
            <Box justifyContent="space-between" gap={2}>
              <Box flexShrink={1}>
                <Text dimColor wrap="wrap">{hintText}</Text>
              </Box>
              <Button key="full" plain onPress={() => openGit($, undefined, undefined, true)}>
                <Text bold color="permission">[⤢ Full screen]</Text>
              </Button>
            </Box>
          ) : (
            <Text dimColor wrap="wrap">{hintText}</Text>
          )}
        </Box>
      )
    }),
  )
}

function codeColor(code: string): string {
  if (code === 'M') return 'yellow'
  if (code === 'A' || code === 'U') return 'green'
  if (code === 'D') return 'red'

  return 'cyan'
}

function syncLabel(repo: Repo): string {
  return repo.upstream === null ? '☁ Publish' : sync(repo)
}

function baseName(path: string): string {
  return path.split('/').filter(Boolean).pop() ?? path
}

function dirName(path: string): string {
  return path.split('/').filter(Boolean).slice(0, -1).join('/')
}

function lastLine(text: string): string {
  return text.trim().split('\n').pop() ?? ''
}

function unique(list: string[]): string[] {
  return [...new Set(list)]
}
