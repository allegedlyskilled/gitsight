# <img src=".claude-plugin/icon.svg" alt="" width="48" align="absmiddle"> gitsight

A Claude Code mod for working in git repos alongside Claude. It adds a `/git` pane with your changes, history, branches and pull requests, and a band above the prompt with the current branch. It also lets you set what Claude may do in each repo, and it saves the working tree before every prompt, so you can review and roll back what Claude changed.

It works with one repo, or with a folder that holds several repos, side by side or grouped one folder down (`repos/api`, `repos/web`).

## Install

```
/plugin marketplace add allegedlyskilled/marketplace
/plugin install gitsight@allegedlyskilled
```

It needs `git`. Pull requests also need the GitHub CLI (`gh`), signed in; without it, that part is hidden and everything else works.

## The band

The band sits above the prompt. It shows the repo, its branch, how far it is ahead of or behind its upstream, and buttons to commit, pull, push and review. When the branch has an open pull request, the band shows its number and check status too. Repos with a remote are fetched in the background every 3 minutes. When other plugins draw bands too, theirs keep their order at the top, and the bands from this marketplace sit below them with gitsight first and threads last, nearest the prompt.

## The pane

`/git` opens the pane. It docks beside the transcript when the terminal is at least 110 columns wide, and opens full screen when it's narrower.

- **Review**: what changed since a save point, file by file, with the diff. Roll back one file or all of them, or keep the changes.
- **Changes**: stage and unstage files or everything at once, read diffs, and commit. ✨ Draft message writes a message with a small model: about the staged changes only, or a short overview when nothing is staged. Commit & push does both at once. It publishes a new branch, and pulls first when the branch is behind. The branch line at the top offers Push when commits are waiting, Sync when there is something to pull, and Publish for a new branch.
- **Graph**: the commit graph. While the last commit isn't pushed, you can undo it (its changes stay staged), reword it, or push it.
- **Branches**: one field to find or create a branch, the branch list, stash and pop, and the repo's open pull requests with their target branch, checks and review state. A pull request can be opened in the browser, checked out, or marked ready or draft. gitsight doesn't merge or close pull requests.
- **Settings**: general settings, the rules (for every repo and per repo), and Activity, a log of the commands gitsight ran.

The commit message box takes Ctrl+Enter to commit (Alt+Enter where the terminal sends Ctrl+Enter as Enter), Enter for a new line, Ctrl+V to paste and Tab to leave. Ctrl+V reads the system clipboard with `wl-paste`, `xclip`, `xsel`, `pbpaste` or PowerShell; the terminal's own paste doesn't reach the box. The box is new; setting `OWN_EDITOR` to `false` in `hooks/register.tsx` brings back Claude Code's own text field.

## Rules

Each git action Claude takes is allowed, asked about, or blocked. The defaults:

| Action | Default |
|---|---|
| Commit | Allow |
| Create branches | Ask, and you can change the name |
| Push | Ask |
| Force push | Block |
| Discard changes | Ask |
| Switch or delete branches | Allow |
| Rewrite or merge history | Ask |

Rewriting history only asks when a remote has the commits involved: `commit --amend`, a soft or mixed `reset` and a plain `rebase <upstream>` run without asking while none of the commits they rewrite or drop is on a remote-tracking branch.

A git command that is only mentioned, in a commit message, a heredoc or a search pattern, isn't checked. Unstaging a file, a dry-run `clean` and `--continue` run without asking.

### Background threads

A prompt from a background agent names it, and can be answered for more than one command: **Allow for this thread**, or **Allow for all threads this session**. Either holds for that rule in that repo until the session ends or you change the rule. Prompts show one at a time, and the ones waiting go by your answer when it covers them. In the main chat the choice is **Allow for this session**, which covers threads too, or always.

Two things threads do run without asking when their rule is Ask:

- **Discards that can be undone.** gitsight takes a save point of the files, then lets the command run, so Review can roll it back. It covers `restore`, `checkout -- <path>`, `reset --hard` and `clean`. It still asks when a save point wouldn't bring everything back: ignored files, stashes, files taken from another commit, a reset to another commit, or a save that failed.
- **Anything local in a thread's own worktree.** In a worktree Claude Code made for that thread, on a branch made for it, the thread may discard, amend, rebase and merge. Pushing, dropping a stash and work on any other branch still ask.

A command gitsight can't read for certain, such as one with a subshell, a loop or a variable, asks. **Allow** and **Block** rules work the same for threads as for the main chat. To have threads ask every time, turn off Fewer prompts from threads under Settings, General.

### Other limits

You can also make a repo read-only for Claude, protect branches so Claude has to branch off before editing, and set a branch prefix (`dev/`) that new branches get. Rules set for every repo apply unless a repo has its own. They're saved for every session, and a session that's already open picks up changes when it restarts.

## Save points

Before each prompt, including queued ones, gitsight records the working tree of every repo as a save point. Untracked files are included; ignored ones aren't. Save points are kept as `refs/gitsight/saves/*`, out of your branches, stash and graph, and only the last 20 per repo are kept, plus the last 20 taken before a thread's discard. A rollback saves the current files first, so it can be undone from Review too. Save points can be turned off in Settings.

## Local telemetry

For working on gitsight itself. Turn on Local telemetry under Settings, General and each hook run and each git or gh command is timed and logged to `telemetry/<time>.jsonl` in the plugin's data folder (`~/.claude/plugins/data/gitsight-<marketplace>/`), with the path shown under the setting. Nothing is sent anywhere, and no repo path, file name, diff or commit message is written: lines hold event names, the command's first word (`git status`), outcomes, durations and error messages, which can name a path.

- The first line, `telemetry.on`, has the plugin version, so you can tell a reload picked up your change. Each reload starts a new file, and the newest 10 are kept.
- Hooks that run on every frame or keystroke, the 5-second look at the repos (`tick`), and git and gh commands get a line only when they fail. They are still counted. A non-zero exit from git is an answer, not a failure.
- The file is rewritten every 5 seconds while there is something new. Its last line, `totals`, has each hook's and command's count, average and longest time in milliseconds, and its errors. A hook's time includes what it waited for, `next` among it.
- `rule.ask` notes each time a rule stopped to ask you: the rule, the command's first word, and whether a background agent ran it.
- Activity, under Settings, still lists the commands gitsight ran in this session with their output.

## Tests

```
claude plugin test gitsight
```

## License

GPL-3.0, see LICENSE.
