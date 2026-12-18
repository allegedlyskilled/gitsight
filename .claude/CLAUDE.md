# gitsight

## Trying a change before release

Start the session with this repo loaded, and it reloads by itself when a file is saved (or, for Claude's own edits, when the turn ends):

```
claude --plugin-dir <path to this repo>
```

Add `--continue` to pick up the last conversation. There is nothing to copy and no `/reload-plugins` to type. Run the tests before ending a turn that edits `hooks/`: `claude plugin test .`

### In a session started without it

`/reload-plugins` reloads the installed copy, not this repo, and only the person can type it.

1. Run the tests.
2. Find the installed version with `claude plugin list`. Its files are in `~/.claude/plugins/cache/allegedlyskilled/gitsight/<version>/`.
3. Compare that folder's `hooks/` with this repo's. Apart from earlier copies made this way, only your change should differ.
4. Copy the changed files from `hooks/` into it.
5. Ask for `/reload-plugins`.

Copy again after every edit. The installed copy keeps its old version number, and reinstalling or updating replaces it, so this is never a substitute for a release.
