import type { PullRequest, FileChange, GraphLine, Repo } from '../types'

export type Status = Pick<Repo, 'branch' | 'upstream' | 'ahead' | 'behind' | 'staged' | 'changes'>

// Parses `git status --porcelain=v1 -b -z`.
export function parseStatus(out: string): Status {
  const parts = out.split('\0')
  const status: Status = { branch: '?', upstream: null, ahead: 0, behind: 0, staged: [], changes: [] }

  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? ''
    if (part.startsWith('## ')) {
      Object.assign(status, parseBranch(part.slice(3)))
      continue
    }
    if (part.length < 4) continue
    const x = part[0] ?? ' '
    const y = part[1] ?? ' '
    const path = part.slice(3)
    // A rename or copy carries its old path as the next field.
    if (x === 'R' || x === 'C') i++
    if (x === '?' && y === '?') {
      status.changes.push({ path, code: 'U' })
      continue
    }
    if (x !== ' ' && x !== '!') status.staged.push({ path, code: x })
    if (y !== ' ' && y !== '!') status.changes.push({ path, code: y })
  }

  return status
}

function parseBranch(head: string): Pick<Status, 'branch' | 'upstream' | 'ahead' | 'behind'> {
  if (head.startsWith('No commits yet on ')) {
    return { branch: head.slice('No commits yet on '.length), upstream: null, ahead: 0, behind: 0 }
  }
  if (head.startsWith('HEAD (no branch)')) {
    return { branch: 'HEAD (detached)', upstream: null, ahead: 0, behind: 0 }
  }
  const m = /^(.+?)(?:\.\.\.(\S+))?(?: \[(.*)\])?$/.exec(head)
  const track = m?.[3] ?? ''

  return {
    branch: m?.[1] ?? head,
    upstream: m?.[2] ?? null,
    ahead: Number(/ahead (\d+)/.exec(track)?.[1] ?? 0),
    behind: Number(/behind (\d+)/.exec(track)?.[1] ?? 0),
  }
}

export const GRAPH_FORMAT = '%x01%h%x09%d%x09%s%x09%an'

// Parses `git log --graph --format=GRAPH_FORMAT`; lane-only rows have no \x01.
export function parseGraph(out: string): GraphLine[] {
  return out
    .split('\n')
    .filter(line => line.length > 0)
    .map(line => {
      const at = line.indexOf('\x01')
      if (at < 0) return { lanes: line, sha: '', refs: '', subject: '', author: '' }
      const [sha = '', refs = '', subject = '', author = ''] = line.slice(at + 1).split('\t')

      return { lanes: line.slice(0, at), sha, refs: refs.trim(), subject, author }
    })
}

export function isDirty(repo: Repo): boolean {
  return repo.staged.length + repo.changes.length > 0
}

// Prompt glyphs (starship, powerlevel10k): ⇣ behind, ⇡ ahead.
export function sync(repo: Repo): string {
  if (repo.upstream === null) return 'unpublished'

  return `⇣${repo.behind} ⇡${repo.ahead}`
}

// Prompt glyphs again: + staged, ! modified, ? untracked; a zero count is left out.
export function fileCounts(repo: Repo): string {
  const untracked = repo.changes.filter(f => f.code === 'U').length
  const counts: [string, number][] = [['+', repo.staged.length], ['!', repo.changes.length - untracked], ['?', untracked]]

  return counts.filter(([, n]) => n > 0).map(([glyph, n]) => `${glyph}${n}`).join(' ')
}

// One repo as the sidebar's repo list shows it.
export function summary(repo: Repo): string {
  return [repo.name, repo.branch, sync(repo), fileCounts(repo)].filter(Boolean).join('  ·  ')
}

// shortcut: counts code points, not graphemes or cell widths; wide (CJK, emoji) names overrun.
const len = (text: string) => [...text].length

// Cuts the middle out, so a branch keeps both its prefix and its distinguishing tail.
export function middle(text: string, max: number): string {
  const chars = [...text]
  if (chars.length <= max) return text
  const head = Math.ceil((max - 1) / 2)

  return `${chars.slice(0, head).join('')}…${chars.slice(chars.length - (max - 1 - head)).join('')}`
}

// The lines a wrapping row takes: items of these widths, `gap` apart, in `room` columns.
export function wrappedRows(widths: readonly number[], gap: number, room: number): number {
  let rows = 1
  let used = 0
  for (const w of widths) {
    if (used > 0 && used + gap + w > room) {
      rows++
      used = 0
    }
    used += (used > 0 ? gap : 0) + w
  }

  return rows
}

// Fits the band's left side into `room` columns: file counts go first, then sync, then the
// branch is cut in the middle (never under 8); a name still too long is cut by the Text.
export function fitLeft(name: string, branch: string, syncText: string, counts: string, room: number) {
  const shown = { sync: syncText, counts }
  const used = () => len(`▣ ${name}  ·  `) + (shown.sync ? len(shown.sync) + 5 : 0) + (shown.counts ? len(shown.counts) + 5 : 0)
  if (room - used() < len(branch) && shown.counts) shown.counts = ''
  if (room - used() < Math.min(12, len(branch)) && shown.sync) shown.sync = ''

  return { ...shown, branch: middle(branch, Math.max(8, room - used())) }
}

export function width(text: string): number {
  return len(text)
}

// Breaks lines longer than `cols` at spaces. The engine's field shows only the start of a long
// line, and git's convention keeps a commit body's lines short anyway.
export function wrapLines(text: string, cols: number): string {
  const isItem = (line: string) => /^\s*([-*•]|\d+[.)])\s/.test(line)
  const joined = text.split('\n').reduce<string[]>((out, line, i) => {
    const prev = out[out.length - 1]
    if (i > 0 && prev && line.trim() && !isItem(line) && !/^\s/.test(line)) out[out.length - 1] = `${prev} ${line.trim()}`
    else out.push(line)
    return out
  }, [])

  return joined
    .flatMap(line => {
      if (line.length <= cols) return [line]
      const out: string[] = []
      let at = ''
      for (const word of line.split(' ')) {
        if (at && at.length + 1 + word.length > cols) {
          out.push(at)
          at = word
        } else at = at ? `${at} ${word}` : word
      }
      return [...out, at]
    })
    .join('\n')
}

// `gh pr list --json` rows as the Branches view draws them. Checks fold to one state: any
// failure fails, anything still running is pending, skipped and neutral count as passing.
export function parsePrs(json: string): PullRequest[] {
  const rows = JSON.parse(json) as {
    number: number
    title: string
    headRefName: string
    baseRefName: string
    isDraft: boolean
    reviewDecision: string | null
    url: string
    author?: { login?: string }
    statusCheckRollup?: { status?: string; conclusion?: string | null; state?: string }[]
  }[]

  return rows.map(r => {
    const checks = r.statusCheckRollup ?? []
    const failing = checks.filter(c => ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(c.conclusion ?? c.state ?? '')).length
    const isPending = checks.some(c => (c.status !== undefined && c.status !== 'COMPLETED') || c.state === 'PENDING' || c.state === 'EXPECTED')

    return {
      number: r.number,
      title: r.title,
      head: r.headRefName,
      base: r.baseRefName,
      isDraft: r.isDraft,
      review: r.reviewDecision ?? '',
      checks: checks.length === 0 ? 'none' : failing > 0 ? 'fail' : isPending ? 'pending' : 'pass',
      failing,
      url: r.url,
      author: r.author?.login ?? '',
    }
  })
}

// A PR's state in a few cells: checks, then review or draft.
export function prStatus(pr: PullRequest): string {
  const checks = { pass: '✓', fail: `✗ ${pr.failing} failing`, pending: '◌ running', none: '' }[pr.checks]
  const review = pr.isDraft
    ? 'draft'
    : { APPROVED: 'approved', CHANGES_REQUESTED: 'changes requested', REVIEW_REQUIRED: 'needs review' }[pr.review] ?? ''

  return [checks, review].filter(Boolean).join(' · ')
}

// The message as committed: the first paragraph, broken over lines to fit the box, is joined
// back into the one-line subject git expects; the body keeps its lines.
export function commitText(text: string): string {
  const lines = text.trim().split('\n')
  const blank = lines.findIndex(line => line.trim() === '')
  const subject = (blank === -1 ? lines : lines.slice(0, blank)).map(line => line.trim()).join(' ')

  return blank === -1 ? subject : [subject, ...lines.slice(blank)].join('\n')
}
