export type FileChange = { path: string; code: string }

export type Repo = {
  name: string
  path: string
  branch: string
  upstream: string | null
  ahead: number
  behind: number
  staged: FileChange[]
  changes: FileChange[]
}

export type GraphLine = { lanes: string; sha: string; refs: string; subject: string; author: string }

export type Snapshot = {
  repos: Repo[]
  graph: GraphLine[]
  branches: string[]
  remotes: string[]
  diff: string
  review: Review | null
}

// The working tree recorded as a prompt started running: a commit on HEAD under
// refs/gitsight/saves/<at>, labelled with the prompt's first line.
export type SavePoint = { ref: string; at: number; label: string; tree: string; head: string }
// What changed in one repo since a save point, compared tree to tree (`tree`: the current one).
export type Review = {
  repo: string
  saves: SavePoint[]
  from: SavePoint | null
  tree: string
  files: { path: string; code: string; added: number; removed: number }[]
  commits: number
}

// An open pull request as `gh` reports it.
export type PullRequest = {
  number: number
  title: string
  head: string
  base: string
  isDraft: boolean
  review: string
  checks: 'pass' | 'fail' | 'pending' | 'none'
  failing: number
  url: string
  author: string
}
// A repo's open PRs, or why there are none to show (`note`: gh missing, signed out, no GitHub remote).
export type PrList = { repo: string; list: PullRequest[]; note: string; at: number }

export type Selection = { repo: string | null; file: string | null; isStaged: boolean }

export type Tab = 'review' | 'changes' | 'graph' | 'branches' | 'settings'
export type SettingsPage = 'general' | 'globalRules' | 'rules' | 'log'

// Kept across sessions in $.store, mirrored in state for drawing.
export type Prefs = { fetchMinutes: number; followClaude: boolean; showZeroSync: boolean; autoSave: boolean; telemetry: boolean; easeThreads: boolean }

// What Claude may do in one repo; kept across sessions in $.store, keyed by the repo's path.
export type GitGroup = 'commit' | 'newBranch' | 'push' | 'forcePush' | 'discard' | 'branch' | 'history'
export type Rule = 'allow' | 'ask' | 'block'
export type RepoRules = { isWritable: boolean; protected: string[]; branchPrefix: string; git: Record<GitGroup, Rule> }
// What one level changes: the global rules ('*') or a repo's own. Unset fields are inherited.
export type RuleOverrides = { isWritable?: boolean; protected?: string[]; branchPrefix?: string; git?: Partial<Record<GitGroup, Rule>> }

// `at`: epoch ms; entries from before it was kept have none.
// `repo`: the repo's path. Entries kept from before these were recorded have neither.
export type RunLog = { argv: string; exitCode: number; stderr: string; at?: number; repo?: string }

declare module 'claude-code' {
  interface PluginState {
    'gitsight': {
      snap: Shaped<Snapshot>
      sel: Selection
      message: string
      tab: Tab
      log: RunLog[]
      focus: string | null
      isFetching: boolean
      isEditingMessage: boolean
      settingsPage: SettingsPage | null
      bodyOffset: number
      prefs: Prefs
      rules: Record<string, RuleOverrides>
      reviewFrom: string | null
      reviewed: Record<string, number>
      sessionStart: number
      rewording: string | null
      branchFilter: string
      prs: PrList | null
      prPicked: number | null
    }
  }
}
