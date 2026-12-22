import { expect, test } from 'claude-code/testing'

const OUT: Record<string, string> = {
  status: '## main...origin/main [ahead 1]\0 M src/a.ts\0A  src/b.ts\0?? notes.md\0',
  log: '* \x01abc1234\t (HEAD -> main, origin/main)\tFix it\tAda\n* \x01def5678\t\tStart\tBo\n',
  'for-each-ref': 'refs/heads/main\nrefs/heads/dev/x\nrefs/remotes/origin/main\nrefs/remotes/origin/HEAD\n',
  diff: 'diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n-old\n+new\n same\n',
}

const BAND = {
  plugin: 'gitsight',
  surface: 'terminal',
  component: 'AbovePrompt',
  props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 40, bodyColumns: 80, scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

const PANE = {
  plugin: 'gitsight',
  surface: 'terminal',
  component: 'Pane',
  requestId: 'git',
  props: { title: 'Git', isFocused: true, bodyColumns: 80, placement: 'dock', scroll: { offset: 0, bodyRows: 40 }, view: {} },
} as const

type Run = (argv: readonly string[]) => { exitCode: number; stdout: string; stderr?: string } | undefined

// A workspace /w holding the repos `dirs` (a path such as `repos/api` for a nested one); `run`
// answers git calls first, OUT the rest.
async function start($: any, on: any, dirs = ['app'], run: Run = () => undefined, isRepoRoot = false, saved: unknown[] = [], stored: Record<string, unknown> = {}, toolCalls: any[] = []) {
  on('command.register', () => ({ value: { command: 'git' } }))
  on('session.start', (_: unknown, e: { cwd: string }) => ({ cwd: e.cwd }))
  on('fs.list', (_: unknown, e: { path: string }) => {
    const below = dirs.map(dir => `/w/${dir}`).filter(path => path.startsWith(`${e.path}/`))
    const names = [...new Set(below.map(path => path.slice(e.path.length + 1).split('/')[0]!))]
    return { value: names.map(name => ({ name, kind: 'dir', size: 0, mtimeMs: 0, isLink: false })) }
  })
  on('fs.exists', (_: unknown, e: { path: string }) => ({ value: !e.path.endsWith('/.git') || dirs.some(dir => e.path === `/w/${dir}/.git`) }))
  on('session.root', () => ({ value: '/w' }))
  on('session.cwd', () => ({ value: '/w/app' }))
  on('clock.now', () => ({ value: 0 }))
  on('ui.toast', () => ({ value: undefined }))
  on('store.get', (_: unknown, e: { key: string }) => ({ value: stored[e.key] }))
  on('store.set', (_: unknown, e: { key: string; value: unknown }) => {
    saved.push(e.value)
    stored[e.key] = e.value
    return { value: { isSet: true, version: 1 } }
  })
  on('ui.focus', () => ({}))
  on('clock.every', () => ({ value: undefined }))
  on('tool.call', (_: unknown, e: unknown) => {
    toolCalls.push(e)
    return { result: {} }
  })
  on('prompt.submit', (_: unknown, e: { text: string }) => ({ text: e.text }))
  on('turn.start', (_: unknown, e: { turnId: string }) => ({ turnId: e.turnId }))
  on('process.run', (_: unknown, e: { readonly argv: readonly string[] }) => {
    const sub = e.argv[3] ?? ''
    const own = run(e.argv)
    const r = own ?? (sub === 'rev-parse' && e.argv[4] === '--show-toplevel'
      ? { exitCode: isRepoRoot ? 0 : 128, stdout: isRepoRoot ? '/w\n' : '' }
      : { exitCode: 0, stdout: OUT[sub] ?? '' })
    return { value: { stderr: '', isStdoutTruncated: false, isStderrTruncated: false, ...r } }
  })
  await $.session.start({ cwd: '/w', surface: 'terminal', isInteractive: true })
  // The first look at the repos runs behind session.start.
  await settle(() => false)
}

// The test runtime has timers; its types do not declare them.
declare const setTimeout: (run: () => void, ms: number) => unknown

async function settle(isDone: () => boolean) {
  for (let i = 0; i < 100 && !isDone(); i++) await new Promise<void>(r => setTimeout(r, 2))
}

test('the band is one line for one repo, with only the next steps that apply', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /▣ app/ })).toBeDefined()
  expect((await ui.find({ key: 'sync' }))?.text).toMatch(/⇣0 ⇡1/)
  expect((await ui.find({ key: 'counts' }))?.text).toMatch(/\+1 !1 \?1/)
  expect(await ui.find({ key: 'snapshot' })).toBeDefined()
  expect(await ui.find({ key: 'commit' })).toBeDefined()
  expect(await ui.find({ key: 'push' })).toBeDefined()
  expect(await ui.find({ key: 'pull' })).toBeUndefined()
  expect(await ui.find({ key: 'repos' })).toBeUndefined()
  await ui.unmount()
})

test('Push on the band pushes the repo it shows', async ($, on) => {
  const ran: string[] = []
  await start($, on, ['app'], argv => {
    if (argv[3] === 'push' || argv[3] === 'pull') ran.push(argv.slice(1).join(' '))
    return undefined
  })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'push' })

  expect(ran).toEqual(['-C /w/app push'])
  await ui.unmount()
})

test('a workspace that is itself a repo shows one repo and counts the rest', async ($, on) => {
  await start($, on, ['inner'], () => undefined, true)
  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /▣ w/ })).toBeDefined()
  expect((await ui.find({ key: 'repos' }))?.text).toMatch(/\+1 repo · 1 dirty/)
  await ui.unmount()
})

test('a repo whose folder name starts with a dot is listed', async ($, on) => {
  await start($, on, ['.github'])
  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /▣ \.github/ })).toBeDefined()
  await ui.unmount()
})

test('repos grouped in a folder are listed, but not those in hidden folders, node_modules or deeper', async ($, on) => {
  await start($, on, ['repos/api', 'repos/web', '.cache/tool', 'node_modules/dep', 'a/b/deep'])
  const ui = await $.ui.mount(PANE)
  for (const dir of ['repos/api', 'repos/web']) expect(await ui.find({ key: `repo:/w/${dir}` })).toBeDefined()
  for (const dir of ['.cache/tool', 'node_modules/dep', 'a/b/deep']) expect(await ui.find({ key: `repo:/w/${dir}` })).toBeUndefined()
  await ui.unmount()
})

test('a workspace inside another repo shows its own repos first, follows edits to them, and lists the outer one', async ($, on) => {
  await start($, on, ['repos/api', 'repos/web'], argv =>
    argv[2] === '/w' && argv[4] === '--show-toplevel' ? { exitCode: 0, stdout: '/outer\n' } : undefined,
  )
  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ type: 'Text', text: /▣ api/ })).toBeDefined()
  expect((await ui.find({ key: 'repos' }))?.text).toMatch(/\+2 repos/)
  await $.tool.call({ tool: 'Edit', file_path: '/w/repos/web/x.ts', old_string: 'a', new_string: 'b' })
  expect(await ui.find({ type: 'Text', text: /▣ web/ })).toBeDefined()
  await ui.unmount()
})

test('a plain subfolder of a repo shows that repo', async ($, on) => {
  await start($, on, [], argv => (argv[2] === '/w' && argv[4] === '--show-toplevel' ? { exitCode: 0, stdout: '/outer\n' } : undefined))
  const ui = await $.ui.mount(BAND)
  expect(await ui.find({ type: 'Text', text: /▣ outer/ })).toBeDefined()
  await ui.unmount()
})

test('the band follows the repo Claude edits', async ($, on) => {
  await start($, on, ['app', 'lib'])
  await $.tool.call({ tool: 'Edit', file_path: '/w/lib/x.ts', old_string: 'a', new_string: 'b' })
  const ui = await $.ui.mount(BAND)

  expect(await ui.find({ type: 'Text', text: /▣ lib/ })).toBeDefined()
  expect((await ui.find({ key: 'repos' }))?.text).toMatch(/\+1 repo · 1 dirty/)
  await ui.unmount()
})

test('a turn records a save point of every repo before it runs, and keeps the newest 20', async ($, on) => {
  const ran: string[] = []
  const saves = Array.from({ length: 20 }, (_, i) => `refs/gitsight/saves/${100 - i}\toldtree\thead0\tgitsight save: p${i}`)
  await start($, on, ['app'], argv => {
    const args = argv.slice(3).join(' ')
    if (argv[0] === 'git') ran.push(args)
    if (args === 'rev-parse --verify -q HEAD') return { exitCode: 0, stdout: 'head1\n' }
    if (args === 'rev-parse --absolute-git-dir') return { exitCode: 0, stdout: '/w/app/.git\n' }
    if (args === 'write-tree') return { exitCode: 0, stdout: 'tree1\n' }
    if (argv[3] === 'commit-tree') return { exitCode: 0, stdout: 'save1\n' }
    if (argv[3] === 'for-each-ref' && argv.includes('refs/gitsight/saves')) return { exitCode: 0, stdout: saves.join('\n') }
    return undefined
  })
  await $.turn.start({ text: 'fix the login bug\nand more', turnId: 't1' } as any)

  expect(ran).toContain('commit-tree tree1 -p head1 -m gitsight save: fix the login bug')
  expect(ran.some(a => /^update-ref refs\/gitsight\/saves\/\d+ save1 $/.test(a))).toBe(true)
  expect(ran.filter(a => a.startsWith('update-ref -d'))).toEqual(['update-ref -d refs/gitsight/saves/81'])
  expect(ran.some(a => a.startsWith('stash'))).toBe(false)
})

test('Review lists what changed since the save point, and ↺ rolls one file back after saving the current state', async ($, on) => {
  const ran: string[] = []
  const files = new Map([['--numstat', '3\t1\tsrc/a.ts\n1\t0\tsrc/new.ts\n'], ['--name-status', 'M\tsrc/a.ts\nA\tsrc/new.ts\n']])
  await start($, on, ['app'], argv => {
    const args = argv.slice(3).join(' ')
    ran.push(argv[0] === 'git' ? args : argv.join(' '))
    if (args === 'rev-parse --verify -q HEAD') return { exitCode: 0, stdout: 'head1\n' }
    if (args === 'rev-parse --absolute-git-dir') return { exitCode: 0, stdout: '/w/app/.git\n' }
    if (args === 'write-tree') return { exitCode: 0, stdout: 'now1\n' }
    if (argv[3] === 'commit-tree') return { exitCode: 0, stdout: 'save2\n' }
    if (argv[3] === 'for-each-ref' && argv.includes('refs/gitsight/saves')) return { exitCode: 0, stdout: 'refs/gitsight/saves/5\tsavetree\thead1\tgitsight save: fix the login bug\n' }
    if (argv[3] === 'diff' && files.has(argv[4]!)) return { exitCode: 0, stdout: files.get(argv[4]!)! }
    if (argv[3] === 'rev-list') return { exitCode: 0, stdout: '0\n' }
    return undefined
  })
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-review' })

  expect((await ui.find({ key: 'v-from:refs/gitsight/saves/5' }))?.text).toMatch(/fix the login bug/)
  expect((await ui.find({ key: 'v:src/a.ts' }))?.text).toMatch(/\+3 −1/)
  expect((await ui.find({ key: 'v-rollback' }))?.text).toMatch(/Roll back 2/)
  await ui.press({ key: 'v-undo:src/new.ts' })
  expect(ran.some(a => a.startsWith('commit-tree now1 -p head1 -m gitsight save: before roll back'))).toBe(true)
  expect(ran).toContain('rm -f -- /w/app/src/new.ts')
  expect(ran.some(a => a.startsWith('restore'))).toBe(false)
  await ui.unmount()
})

test('Snapshot stores the whole tree as a stash without touching the working tree', async ($, on) => {
  const ran: string[] = []
  await start($, on, ['app'], argv => {
    const args = argv.slice(3).join(' ')
    if (argv[0] === 'git') ran.push(args)
    if (args === 'rev-parse --verify -q HEAD') return { exitCode: 0, stdout: 'head1\n' }
    if (args === 'rev-parse --absolute-git-dir') return { exitCode: 0, stdout: '/w/app/.git\n' }
    if (args === 'write-tree') return { exitCode: 0, stdout: 'tree1\n' }
    if (argv[3] === 'commit-tree') return { exitCode: 0, stdout: argv.includes('index on main') ? 'idx1\n' : 'work1\n' }
    return undefined
  })
  const ui = await $.ui.mount(BAND)
  await ui.press({ key: 'snapshot' })
  // Background refreshes build trees too; the snapshot's own steps end in its stash store.
  const store = ran.findIndex(a => a.startsWith('stash store'))
  const steps = ran.slice(0, store + 1).filter(a => /^(add|write-tree|commit-tree|stash)/.test(a)).slice(-5)

  expect(steps.slice(0, 2)).toEqual(['add -A', 'write-tree'])
  expect(steps[4]).toMatch(/^stash store -m gitsight snapshot on main, .* work1$/)
  expect(ran.some(a => /^(stash push|stash pop|reset|checkout|restore)/.test(a))).toBe(false)
  await ui.unmount()
})

test('the sidebar draws every tab', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount(PANE)

  await ui.press({ key: 'tab-changes' })
  expect(await ui.find({ type: 'Text', text: /Changes · 2/ })).toBeDefined()
  expect(await ui.find({ key: 'c:notes.md' })).toBeDefined()
  await ui.press({ key: 'c:src/a.ts' })
  await ui.press({ key: 'tab-graph' })
  expect(await ui.find({ type: 'Text', text: /Fix it/ })).toBeDefined()
  await ui.press({ key: 'tab-branches' })
  expect((await ui.find({ key: 'local:main' }))?.text).toMatch(/main  current  ⇣0 ⇡1/)
  expect(await ui.find({ key: 'remote:origin/main' })).toBeUndefined()
  await ui.press({ key: 'tab-settings' })
  await ui.press({ key: 'set:page:log' })
  expect(await ui.find({ type: 'Text', text: /Nothing run yet/ })).toBeDefined()
  expect(await ui.find({ key: 'tab-turn' })).toBeUndefined()
  await ui.unmount()
})

test('background fetch runs for tracked repos and logs its failure', async ($, on) => {
  const fetches: string[] = []
  await start($, on, ['app'], argv => {
    if (argv[3] !== 'fetch') return undefined
    fetches.push(argv.join(' '))
    return { exitCode: 128, stdout: '', stderr: 'Permission denied (publickey).' }
  })
  await settle(() => fetches.length > 0)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-settings' })
  await ui.press({ key: 'set:page:log' })

  expect(fetches[0]).toBe('git -C /w/app fetch --all --prune --quiet')
  expect(await ui.find({ type: 'Text', text: /git fetch \(background\)/ })).toBeDefined()
  await ui.unmount()
})

test('the tab row fits a narrow sidebar: words drop to icons, the open tab keeps its word', async ($, on) => {
  await start($, on)
  const wide = await $.ui.mount(PANE)
  expect((await wide.find({ key: 'tab-graph' }))?.text).toMatch(/⑂ Graph/)
  await wide.unmount()
  const narrow = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns: 34 } })
  await narrow.press({ key: 'tab-changes' })
  expect((await narrow.find({ key: 'tab-graph' }))?.text).not.toMatch(/Graph/)
  expect((await narrow.find({ key: 'tab-changes' }))?.text).toMatch(/Changes/)
  await narrow.unmount()
})

test('the band’s values are buttons: ⇣⇡ syncs the repo it shows', async ($, on) => {
  const ran: string[] = []
  await start($, on, ['app'], argv => {
    if (argv[3] === 'push' || argv[3] === 'pull') ran.push(argv.slice(1).join(' '))
    return undefined
  })
  const ui = await $.ui.mount(BAND)
  for (const key of ['name', 'branch', 'sync', 'counts']) expect(await ui.find({ key })).toBeDefined()
  await ui.press({ key: 'sync' })

  expect(ran).toEqual(['-C /w/app pull --ff-only', '-C /w/app push'])
  await ui.unmount()
})

test('Settings saves a choice for every session', async ($, on) => {
  const saved: unknown[] = []
  await start($, on, ['app'], () => undefined, false, saved)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-settings' })
  await ui.press({ key: 'set:page:general' })
  await ui.press({ key: 'set:zero:off' })

  expect(saved.at(-1)).toEqual({ fetchMinutes: 3, followClaude: true, showZeroSync: false, autoSave: true, telemetry: false, easeThreads: true })
  expect((await ui.find({ key: 'set:zero:off' }))?.text).toMatch(/● Off/)
  await ui.unmount()
})

// The plugin's data folder, its manifest and the files written there, by path.
function disk(on: any) {
  const files: Record<string, string> = {}
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: '/data' } }))
  on('fs.read', () => ({ value: '{"version":"9.9.9"}' }))
  on('fs.write', (_: unknown, e: { path: string; text: string }) => {
    files[e.path] = e.text
    return { value: undefined }
  })
  return files
}

test('local telemetry, once on, writes hook and git timings to the data folder, and no paths', async ($, on) => {
  const files = disk(on)
  await start($, on)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-settings' })
  await ui.press({ key: 'set:page:general' })
  await ui.press({ key: 'set:telemetry:on' })
  await $.turn.start({ turnId: 't1' } as any)
  await ui.press({ key: 'set:telemetry:off' })
  await ui.unmount()

  const [path, text] = Object.entries(files)[0]!
  expect(path).toMatch(/^\/data\/telemetry\/.+\.jsonl$/)
  const lines = text.trim().split('\n').map(l => JSON.parse(l))
  expect(lines[0]).toMatchObject({ ev: 'telemetry.on', version: '9.9.9' })
  expect(lines.find(l => l.ev === 'turn.start')?.ms).toBeGreaterThanOrEqual(0)
  const { hooks } = lines.at(-1)
  expect(Object.keys(hooks).some(k => k.startsWith('git '))).toBe(true)
  expect(text).not.toMatch(/\/w\/app/)
})

test('local telemetry is off by default and writes nothing', async ($, on) => {
  const files = disk(on)
  await start($, on)
  await $.turn.start({ turnId: 't1' } as any)
  expect(files).toEqual({})
})

test('only Review and Changes have a branch line, and a long branch keeps its sync', async ($, on) => {
  const branch = `dev/${'long-'.repeat(30)}name`
  await start($, on, ['app', 'lib'], argv =>
    argv[3] === 'status' ? { exitCode: 0, stdout: `## ${branch}...origin/x [ahead 1]\0 M src/a.ts\0` } : undefined,
  )
  const ui = await $.ui.mount(PANE)
  for (const tab of ['review', 'changes']) {
    await ui.press({ key: `tab-${tab}` })
    const line = (await ui.find({ type: 'Text', text: /^⎇ dev\// }))?.text ?? ''
    expect(line).toMatch(/…\S*name  ⇣0 ⇡1$/)
    const button = (await ui.find({ key: 'push' }))?.text ?? ''
    expect(button).toBe('[↑ Push 1]')
    expect(line.length + 2 + button.length).toBeLessThanOrEqual(76)
  }
  for (const tab of ['graph', 'branches', 'settings']) {
    await ui.press({ key: `tab-${tab}` })
    expect(await ui.find({ type: 'Text', text: /^⎇ dev\// })).toBeUndefined()
  }
  await ui.unmount()
})

test('a new folder lists its files, each with a diff', async ($, on) => {
  await start($, on, ['app'], argv => {
    if (argv[3] === 'status') return { exitCode: 0, stdout: argv.includes('-uall') ? '## main\0?? docs/a.md\0?? docs/b.md\0' : '## main\0?? docs/\0' }
    if (argv[3] === 'diff' && argv.at(-1) === 'docs/b.md') return { exitCode: 1, stdout: '--- /dev/null\n+++ b/docs/b.md\n@@ -0,0 +1 @@\n+hello\n' }
    return undefined
  })
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-changes' })
  expect(await ui.find({ key: 'c:docs/a.md' })).toBeDefined()
  expect(await ui.find({ key: 'c:docs/' })).toBeUndefined()
  await ui.press({ key: 'c:docs/b.md' })

  expect(await ui.find({ type: 'Text', text: /No textual diff/ })).toBeUndefined()
  await ui.unmount()
})

test('a new folder with too many files to draw stays one row, named once', async ($, on) => {
  const files = Array.from({ length: 501 }, (_, i) => `?? deps/${i}.js\0`).join('')
  await start($, on, ['app'], argv =>
    argv[3] === 'status' ? { exitCode: 0, stdout: `## main\0${argv.includes('-uall') ? files : '?? deps/\0'}` } : undefined,
  )
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-changes' })

  expect((await ui.find({ key: 'c:deps/' }))?.text).toMatch(/^\s*U\s+deps\s*$/)
  expect(await ui.find({ key: 'c:deps/0.js' })).toBeUndefined()
  await ui.unmount()
})

test('a diff has its own way out, and the pane draws no Close button', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-changes' })
  await ui.press({ key: 'c:src/a.ts' })
  expect(await ui.find({ key: 'close-diff' })).toBeDefined()
  await ui.press({ key: 'close-diff' })

  expect(await ui.find({ key: 'close-diff' })).toBeUndefined()
  expect(await ui.find({ key: 'close' })).toBeUndefined()
  await ui.unmount()
})

test('the rules refuse a force push by default, and edits in a repo made read-only', async ($, on) => {
  await start($, on)
  const pushed = await $.tool.call({ tool: 'Bash', command: 'cd /w/app && git push --force' })
  expect(JSON.stringify(pushed)).toMatch(/Force push.*blocked/)

  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-settings' })
  await ui.press({ key: 'set:repo:/w/app' })
  await ui.press({ key: 'rule:write:off' })
  const edited = await $.tool.call({ tool: 'Edit', file_path: '/w/app/src/a.ts', old_string: 'a', new_string: 'b' })
  expect(JSON.stringify(edited)).toMatch(/read-only/)

  const elsewhere = await $.tool.call({ tool: 'Edit', file_path: '/tmp/x.ts', old_string: 'a', new_string: 'b' })
  expect(JSON.stringify(elsewhere)).not.toMatch(/gitsight/)
  await ui.unmount()
})

test('the message box is gitsight’s own editor: typing fills the message, Ctrl+Enter commits it', async ($, on) => {
  const commits: string[] = []
  await start($, on, ['app'], argv => {
    if (argv[3] === 'commit') commits.push(argv.slice(4).join(' '))
    return undefined
  })
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-changes' })
  expect((await ui.find({ key: 'message' }))?.type).toBe('Client')
  for (const key of ['F', 'i', 'x', 'space', 'i', 't']) await ui.key({ key, in: 'message' })
  await ui.key({ key: 'backspace', in: 'message' })
  await ui.key({ key: 'return', ctrl: true, in: 'message' })
  await settle(() => commits.length > 0)

  expect(commits).toEqual(['-m Fix i'])
  await ui.unmount()
})

test('Settings lists categories; a category opens with Back, and Back returns to the list', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount(PANE)
  expect(await ui.find({ key: 'tab-output' })).toBeUndefined()
  await ui.press({ key: 'tab-settings' })
  expect(await ui.find({ key: 'set:repo:/w/app' })).toBeDefined()
  expect(await ui.find({ key: 'set:fetch:3' })).toBeUndefined()
  expect(await ui.find({ key: 'repo:/w/app' })).toBeUndefined()
  expect(await ui.find({ key: 'set:repo:/w/app' })).toBeDefined()

  await ui.press({ key: 'set:page:general' })
  expect(await ui.find({ key: 'set:fetch:3' })).toBeDefined()
  await ui.press({ key: 'set:back' })
  expect(await ui.find({ key: 'set:page:log' })).toBeDefined()
  await ui.unmount()
})

test('global rules reach every repo, a repo override wins, and reset returns to global', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-settings' })
  await ui.press({ key: 'set:page:globalRules' })
  await ui.press({ key: 'all:push:block' })
  const pushed = await $.tool.call({ tool: 'Bash', command: 'cd /w/app && git push' })
  expect(JSON.stringify(pushed)).toMatch(/Push.*blocked/)

  await ui.press({ key: 'set:back' })
  await ui.press({ key: 'set:repo:/w/app' })
  await ui.press({ key: 'rule:push:allow' })
  expect(await ui.find({ key: 'rule:reset' })).toBeDefined()
  expect((await ui.find({ key: 'all:push:block' }))).toBeUndefined()
  await ui.press({ key: 'rule:reset' })
  expect((await ui.find({ key: 'rule:push:block' }))?.text).toMatch(/● Block/)
  await ui.unmount()
})

test('saving a rule keeps the ones another open session saved', async ($, on) => {
  const stored: Record<string, unknown> = {}
  await start($, on, ['app'], () => undefined, false, [], stored)
  stored.rules = { '/w/other': { git: { discard: 'allow' } } }
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-settings' })
  await ui.press({ key: 'set:page:globalRules' })
  await ui.press({ key: 'all:push:block' })

  expect(stored.rules).toMatchObject({ '/w/other': { git: { discard: 'allow' } }, '*': { git: { push: 'block' } } })
  await ui.unmount()
})

test('a branch Claude creates gets the prefix when branches are allowed', async ($, on) => {
  const calls: any[] = []
  await start($, on, ['app'], () => undefined, false, [], { rules: { '*': { branchPrefix: 'dev/*', git: { newBranch: 'allow' } } } }, calls)
  await $.tool.call({ tool: 'Bash', command: 'cd /w/app && git switch -c fix-login' })

  expect(calls.at(-1)?.command).toBe('cd /w/app && git switch -c dev/fix-login')
})

test('a rewrite of unpushed commits runs without asking; one a remote has still asks', async ($, on) => {
  // An ask nobody answers here counts as Block, so a refusal means gitsight asked.
  const ran: string[] = []
  const calls: any[] = []
  let isPushed = false
  await start($, on, ['app'], argv => {
    if (argv[3] !== 'rev-list') return undefined
    ran.push(argv.slice(1).join(' '))
    return { exitCode: 0, stdout: isPushed && argv.includes('--not') ? '0\n' : '1\n' }
  }, false, [], {}, calls)

  const amended = await $.tool.call({ tool: 'Bash', command: 'git add -A && git commit --amend --no-edit' })
  expect(JSON.stringify(amended)).not.toMatch(/gitsight/)
  expect(calls.at(-1)?.command).toBe('git add -A && git commit --amend --no-edit')
  expect(ran).toContain('-C /w/app rev-list --count -1 HEAD --not --remotes')

  const chained = await $.tool.call({ tool: 'Bash', command: 'git commit -m x && git commit --amend --no-edit' })
  expect(JSON.stringify(chained)).not.toMatch(/gitsight/)

  // A call before it could move HEAD, so the look taken beforehand doesn't count.
  const afterSwitch = await $.tool.call({ tool: 'Bash', command: 'git checkout dev && git commit --amend --no-edit' })
  expect(JSON.stringify(afterSwitch)).toMatch(/declined/)

  isPushed = true
  const reset = await $.tool.call({ tool: 'Bash', command: 'git reset --soft HEAD~1' })
  expect(JSON.stringify(reset)).toMatch(/declined/)
  expect(ran).toContain('-C /w/app rev-list --count HEAD~1..HEAD --not --remotes')
})

// Threads t1 and t2 in the shared folder and w1 in a worktree of its own; `answers` are given to
// the prompts in turn (none left: Block), and `asked` collects each prompt's question and options.
function threads(on: any, answers: string[], more: { branchMadeAt?: number; isSaveBroken?: boolean } = {}) {
  const asked: { question: string; options: string[] }[] = []
  const git: string[] = []
  const OWN = '/w/app/.claude/worktrees/agent-w1'
  on('agent.list', () => ({
    value: [
      { id: 't1', description: 'Fix the login form', cwd: '/w/app', startTime: 1_000_000 },
      { id: 't2', description: 'Add a dark theme', cwd: '/w/app', startTime: 1_000_000 },
      { id: 'w1', description: 'Port the parser', cwd: OWN, startTime: 1_000_000 },
    ],
  }))
  on('tool.call', { tool: 'AskUserQuestion' }, (_: unknown, e: any) => {
    const q = e.questions[0]
    asked.push({ question: q.question, options: q.options.map((o: any) => o.label) })
    return { result: { questions: e.questions, answers: { [q.question]: answers.shift() ?? 'Block' } } }
  })
  const run: Run = argv => {
    if (argv[0] !== 'git') return undefined
    git.push(argv.slice(2).join(' '))
    const [sub, at] = [argv[3], argv[2]!]
    if (sub === 'rev-parse' && argv[4] === '--show-toplevel') return { exitCode: 0, stdout: `${at.startsWith(OWN) ? OWN : at.startsWith('/w/app') ? '/w/app' : at}\n` }
    if (sub === 'rev-parse' && argv[4] === '--absolute-git-dir') return { exitCode: 0, stdout: '/w/app/.git\n' }
    if (sub === 'rev-parse') return { exitCode: 0, stdout: 'head1\n' }
    if (sub === 'symbolic-ref') return { exitCode: 0, stdout: 'refs/heads/topic\n' }
    if (sub === 'log' && argv[4] === '-g') return { exitCode: 0, stdout: `topic@{2000}\ntopic@{${more.branchMadeAt ?? 995}}\n` }
    if (sub === 'write-tree') return more.isSaveBroken ? { exitCode: 1, stdout: '' } : { exitCode: 0, stdout: 'tree1\n' }
    if (sub === 'commit-tree') return { exitCode: 0, stdout: 'save1\n' }
    if (sub === 'rev-list') return { exitCode: 0, stdout: argv.includes('--not') ? '0\n' : '1\n' }
    return undefined
  }
  const bash = async ($: any, agentId: string | undefined, command: string) =>
    JSON.stringify(await $.tool.call({ tool: 'Bash', command, ...(agentId ? { agentId } : {}) }))
  return { asked, git, run, bash, OWN }
}

test('one answer covers a thread, or every thread, for that rule and repo', async ($, on) => {
  const t = threads(on, ['Allow for this thread', 'Allow for all threads this session'])
  await start($, on, ['app'], t.run)
  expect(await t.bash($, 't1', 'git push')).not.toMatch(/gitsight/)
  expect(t.asked[0]).toEqual({
    question: 'Thread "Fix the login form" wants to run `git push` in app (Push). Allow it?',
    options: ['Allow once', 'Allow for this thread', 'Allow for all threads this session', 'Block'],
  })
  expect(await t.bash($, 't1', 'git push')).not.toMatch(/gitsight/)
  expect(t.asked).toHaveLength(1)

  expect(await t.bash($, 't2', 'git push')).not.toMatch(/gitsight/)
  expect(t.asked).toHaveLength(2)
  expect(await t.bash($, 'w1', 'git push')).not.toMatch(/gitsight/)
  expect(t.asked).toHaveLength(2)

  // Neither another rule nor the main chat is covered.
  expect(await t.bash($, 't1', 'git merge dev')).toMatch(/declined/)
  expect(await t.bash($, undefined, 'git push')).toMatch(/declined/)
  expect(t.asked.at(-1)).toEqual({
    question: 'Claude wants to run `git push` in app (Push). Allow it?',
    options: ['Allow once', 'Allow for this session', 'Always allow Push in app', 'Block'],
  })
})

test('threads that ask at once wait their turn, and one answer lets them all go', async ($, on) => {
  const t = threads(on, ['Allow for all threads this session'])
  await start($, on, ['app'], t.run)
  const all = await Promise.all(['t1', 't2', 'w1'].map(id => t.bash($, id, 'git push')))
  expect(all.join()).not.toMatch(/gitsight/)
  expect(t.asked).toHaveLength(1)
})

test('changing a rule ends the answers given for it', async ($, on) => {
  const t = threads(on, ['Allow for all threads this session'])
  await start($, on, ['app'], t.run)
  await t.bash($, 't1', 'git push')
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-settings' })
  await ui.press({ key: 'set:page:globalRules' })
  await ui.press({ key: 'all:push:ask' })
  await ui.unmount()
  expect(await t.bash($, 't1', 'git push')).toMatch(/declined/)
  expect(t.asked).toHaveLength(2)
})

test('a thread’s discard is saved first and runs without asking', async ($, on) => {
  const t = threads(on, [])
  await start($, on, ['app'], t.run)
  expect(await t.bash($, 't1', 'git checkout -- . && git clean -fd')).not.toMatch(/gitsight/)
  expect(t.asked).toHaveLength(0)
  expect(t.git.some(a => a.startsWith('/w/app commit-tree tree1 -p head1 -m gitsight save: thread: '))).toBe(true)

  // The main chat still asks, and so does what a save point can't bring back.
  expect(await t.bash($, undefined, 'git checkout -- .')).toMatch(/declined/)
  expect(await t.bash($, 't1', 'git clean -fdx')).toMatch(/declined/)
  expect(await t.bash($, 't1', 'git stash drop')).toMatch(/declined/)
  expect(await t.bash($, 't1', 'git stash pop && git reset --hard')).toMatch(/declined/)
  expect(await t.bash($, 't1', 'cd $X && git restore .')).toMatch(/declined/)
})

test('a discard asks when the save fails', async ($, on) => {
  const t = threads(on, [], { isSaveBroken: true })
  await start($, on, ['app'], t.run)
  expect(await t.bash($, 't1', 'git restore .')).toMatch(/declined/)
})

test('a thread in a worktree of its own rewrites and discards there without asking; a push still asks', async ($, on) => {
  const t = threads(on, [])
  await start($, on, ['app'], t.run)
  for (const cmd of ['git commit --amend --no-edit', 'git fetch && git rebase origin/main', 'git clean -fdx', 'git reset --hard HEAD~2']) {
    expect(await t.bash($, 'w1', `cd ${t.OWN} && ${cmd}`)).not.toMatch(/gitsight/)
  }
  expect(t.asked).toHaveLength(0)
  expect(t.git.some(a => a.includes('commit-tree'))).toBe(false)

  expect(await t.bash($, 'w1', `cd ${t.OWN} && git push`)).toMatch(/declined/)
  expect(await t.bash($, 'w1', `cd ${t.OWN} && git switch dev && git reset --hard HEAD~1`)).toMatch(/declined/)
  // Another folder is not its own, and another thread has no claim on this one.
  expect(await t.bash($, 'w1', 'git merge dev')).toMatch(/declined/)
  expect(await t.bash($, 't1', `cd ${t.OWN} && git merge dev`)).toMatch(/declined/)
})

test('on a branch older than the thread, its worktree asks as anywhere else', async ($, on) => {
  const t = threads(on, [], { branchMadeAt: 5 })
  await start($, on, ['app'], t.run)
  expect(await t.bash($, 'w1', `cd ${t.OWN} && git merge dev`)).toMatch(/declined/)
})

test('with fewer prompts off, a thread’s discards and its own worktree ask', async ($, on) => {
  const t = threads(on, [])
  await start($, on, ['app'], t.run, false, [], { settings: { easeThreads: false } })
  expect(await t.bash($, 't1', 'git restore .')).toMatch(/declined/)
  expect(await t.bash($, 'w1', `cd ${t.OWN} && git merge dev`)).toMatch(/declined/)
})

test('seated above the prompt, the pane offers full screen; docked, it does not', async ($, on) => {
  await start($, on)
  const docked = await $.ui.mount(PANE)
  expect(await docked.find({ key: 'full' })).toBeUndefined()
  await docked.unmount()
  const inline = await $.ui.mount({ ...PANE, props: { ...PANE.props, placement: 'inline' } })
  expect((await inline.find({ key: 'full' }))?.text).toMatch(/Full screen/)
  await inline.unmount()
})

test('the Graph offers undo and reword for an unpushed last commit, and not once it is pushed', async ($, on) => {
  const ran: string[] = []
  let isPushed = false
  await start($, on, ['app'], argv => {
    if (argv[0] === 'git') ran.push(argv.slice(3).join(' '))
    if (argv[3] === 'status' && isPushed) return { exitCode: 0, stdout: '## main...origin/main\0 M src/a.ts\0' }
    return undefined
  })
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-graph' })
  expect(await ui.find({ type: 'Text', text: /Not pushed · 1 ahead of origin\/main/ })).toBeDefined()
  await ui.press({ key: 'g-undo' })
  expect(ran).toContain('reset --soft HEAD~1')

  isPushed = true
  await ui.press({ key: 'tab-changes' })
  await ui.press({ key: 'tab-graph' })
  await settle(() => false)
  expect(await ui.find({ key: 'g-undo' })).toBeUndefined()
  await ui.unmount()
})

test('Staged and Changes each have a whole-list button at the right', async ($, on) => {
  const ran: string[] = []
  await start($, on, ['app'], argv => {
    if (argv[0] === 'git') ran.push(argv.slice(3).join(' '))
    return undefined
  })
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-changes' })
  await ui.press({ key: 'stage-all' })
  await ui.press({ key: 'unstage-all' })

  expect(ran).toContain('add -A')
  expect(ran).toContain('restore --staged -- .')
  await ui.unmount()
})

test('Draft message describes only what is staged, or gives a short overview when nothing is', async ($, on) => {
  const asked: { system?: string; prompt: string }[] = []
  on('model.complete', (_: unknown, e: { system?: string; prompt: string }) => {
    asked.push(e)
    return { value: { isAnswered: true, text: 'Fix it' } as any }
  })
  let isNothingStaged = false
  const diffs: string[] = []
  await start($, on, ['app'], argv => {
    if (argv[3] === 'status' && isNothingStaged) return { exitCode: 0, stdout: '## main\0 M src/a.ts\0?? notes.md\0' }
    // Only the draft's own diff: Review's background diffs carry other flags.
    if (argv[3] === 'diff' && (argv.length === 4 || argv[4] === '--cached')) diffs.push(argv.slice(3).join(' '))
    return undefined
  })
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-changes' })
  await ui.press({ key: 'ai' })
  expect(diffs.at(-1)).toBe('diff --cached')
  expect(asked.at(-1)?.system).toMatch(/only the staged changes/)

  isNothingStaged = true
  await ui.press({ key: 'tab-graph' })
  await ui.press({ key: 'tab-changes' })
  await settle(() => false)
  await ui.press({ key: 'ai' })
  expect(diffs.at(-1)).toBe('diff')
  expect(asked.at(-1)?.system).toMatch(/short, simple overview/)
  expect(asked.at(-1)?.prompt).toMatch(/New files: notes.md/)
  await ui.unmount()
})

const PRS = JSON.stringify([
  { number: 12, title: 'Add Review tab', headRefName: 'main', baseRefName: 'release', isDraft: false, reviewDecision: 'APPROVED', url: 'u12', author: { login: 'ada' }, statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'SUCCESS' }] },
  { number: 14, title: 'Same branch, other target', headRefName: 'main', baseRefName: 'next', isDraft: true, reviewDecision: null, url: 'u14', author: { login: 'ada' }, statusCheckRollup: [] },
  { number: 9, title: 'Fix band order', headRefName: 'fix-band', baseRefName: 'main', isDraft: false, reviewDecision: 'REVIEW_REQUIRED', url: 'u9', author: { login: 'bo' }, statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] },
])

test('Branches lists PRs in their own section, each with its target; the band shows the branch’s PR', async ($, on) => {
  const ghRan: string[] = []
  await start($, on, ['app'], argv => {
    if (argv[0] === 'gh') {
      ghRan.push(argv.slice(1).join(' '))
      if (argv[1] === 'pr' && argv[2] === 'list') return { exitCode: 0, stdout: PRS }
      return { exitCode: 0, stdout: '' }
    }
    if (argv[3] === 'remote') return { exitCode: 0, stdout: 'origin\tgit@github.com:o/app.git (fetch)\n' }
    return undefined
  })
  await settle(() => ghRan.some(a => a.startsWith('pr list')))
  await settle(() => false)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-branches' })

  expect(await ui.find({ type: 'Text', text: /PULL REQUESTS · 3/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /main → release/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /main → next/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /✗ 1 failing · needs review/ })).toBeDefined()
  await ui.press({ key: 'pr:9' })
  await ui.press({ key: 'pr-checkout:9' })
  expect(ghRan).toContain('pr checkout 9')
  await ui.unmount()

  const band = await $.ui.mount(BAND)
  expect((await band.find({ key: 'pr' }))?.text).toMatch(/#12 ✓ \+1/)
  await band.unmount()
})

test('without the GitHub CLI, Branches has no PR section and nothing errors', async ($, on) => {
  await start($, on, ['app'], argv => (argv[0] === 'gh' ? { exitCode: 127, stdout: '', stderr: 'gh: not found' } : undefined))
  await settle(() => false)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-branches' })

  expect(await ui.find({ type: 'Text', text: /PULL REQUESTS/ })).toBeUndefined()
  expect(await ui.find({ key: 'local:main' })).toBeDefined()
  await ui.unmount()
})

test('dragging across the message box selects and copies the text', async ($, on) => {
  const copied: string[] = []
  on('ui.copy', (_: unknown, e: { text: string }) => {
    copied.push(e.text)
    return { value: { isCopied: true } as any }
  })
  await start($, on)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-changes' })
  for (const key of ['a', 'b', 'c', 'd']) await ui.key({ key, in: 'message' })
  await ui.pointer({ type: 'down', x: 1, y: 0, in: 'message' })
  await ui.pointer({ type: 'move', x: 3, y: 0, in: 'message' })
  await ui.pointer({ type: 'up', x: 3, y: 0, in: 'message' })
  await settle(() => copied.length > 0)

  expect(copied).toEqual(['bc'])
  await ui.unmount()
})

test('text set from outside (Clear, a draft) is what the next key edits', async ($, on) => {
  const commits: string[] = []
  await start($, on, ['app'], argv => {
    if (argv[3] === 'commit') commits.push(argv.slice(4).join(' '))
    return undefined
  })
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-changes' })
  await ui.key({ key: 'x', in: 'message' })
  await settle(() => false)
  await ui.press({ key: 'clear-message' })
  await settle(() => false)
  await ui.key({ key: 'y', in: 'message' })
  await ui.key({ key: 'return', ctrl: true, in: 'message' })
  await settle(() => commits.length > 0)

  expect(commits).toEqual(['-m y'])
  await ui.unmount()
})

test('switching tabs drops the open Settings page, so Settings opens at its list', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-settings' })
  await ui.press({ key: 'set:page:log' })
  expect(await ui.find({ type: 'Text', text: /Activity/ })).toBeDefined()
  await ui.press({ key: 'tab-graph' })
  await ui.press({ key: 'tab-settings' })

  expect(await ui.find({ key: 'set:page:log' })).toBeDefined()
  expect(await ui.find({ key: 'set:back' })).toBeUndefined()
  await ui.unmount()
})

test('Changes and Graph offer a push when commits are waiting, and pressing it pushes', async ($, on) => {
  const ran: string[] = []
  let isPushed = false
  await start($, on, ['app'], argv => {
    if (argv[3] === 'push' || argv[3] === 'pull') ran.push(argv.slice(3).join(' '))
    if (argv[3] === 'status' && isPushed) return { exitCode: 0, stdout: '## main...origin/main\0 M src/a.ts\0' }
    return undefined
  })
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-changes' })
  expect((await ui.find({ key: 'push' }))?.text).toMatch(/Push 1/)
  await ui.press({ key: 'push' })
  await settle(() => ran.some(a => a === 'push'))
  expect(ran.filter(a => a === 'push')).toHaveLength(1)

  await ui.press({ key: 'tab-graph' })
  expect(await ui.find({ key: 'g-push' })).toBeDefined()
  isPushed = true
  await ui.press({ key: 'tab-changes' })
  await settle(() => false)
  expect(await ui.find({ key: 'push' })).toBeUndefined()
  await ui.unmount()
})

// What Commit & push runs in a repo whose status line is `head`, where the git command `failing` fails.
async function commitAndPush($: any, on: any, head: string, staged = 'A  src/b.ts\0', failing = '') {
  const ran: string[] = []
  await start($, on, ['app'], argv => {
    const sub = argv[3] ?? ''
    if (sub === 'status') return { exitCode: 0, stdout: `## ${head}\0${staged} M src/a.ts\0` }
    if (!['commit', 'push', 'pull', 'fetch'].includes(sub) || argv.includes('--quiet')) return undefined
    ran.push(argv.slice(3).join(' '))
    return { exitCode: sub === failing ? 1 : 0, stdout: '' }
  })
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-changes' })
  await ui.key({ key: 'x', in: 'message' })
  await ui.press({ key: 'commit-push' })
  await settle(() => false)
  await ui.unmount()
  return ran
}

test('Commit & push pushes the new commit of a branch that was in step', async ($, on) => {
  expect(await commitAndPush($, on, 'main...origin/main')).toEqual(['commit -m x', 'push'])
})

test('Commit & push publishes a branch with no upstream', async ($, on) => {
  expect(await commitAndPush($, on, 'main')).toEqual(['commit -m x', 'push -u origin HEAD'])
})

test('Commit & push pulls before it commits on a branch that is behind', async ($, on) => {
  expect(await commitAndPush($, on, 'main...origin/main [behind 2]')).toEqual(['pull --ff-only', 'commit -m x', 'push'])
})

test('Commit & push commits nothing when the pull fails', async ($, on) => {
  expect(await commitAndPush($, on, 'main...origin/main [behind 2]', undefined, 'pull')).toEqual(['pull --ff-only'])
})

test('Commit & push pushes nothing when the commit fails', async ($, on) => {
  expect(await commitAndPush($, on, 'main...origin/main [ahead 1]', undefined, 'commit')).toEqual(['commit -m x'])
})

test('Commit & push with nothing staged runs nothing', async ($, on) => {
  expect(await commitAndPush($, on, 'main...origin/main [behind 2]', '')).toEqual([])
})

test('the branch line offers Sync when behind, Push when only ahead, Publish when new, and nothing in step', async ($, on) => {
  let head = ''
  const ran: string[] = []
  await start($, on, ['app'], argv => {
    if (argv[3] === 'status') return { exitCode: 0, stdout: `## ${head}\0 M src/a.ts\0` }
    if (argv[3] === 'push' || argv[3] === 'pull') ran.push(argv.slice(3).join(' '))
    return undefined
  })
  const ui = await $.ui.mount(PANE)
  for (const [to, label, runs] of [
    ['main...origin/main', undefined, []],
    ['main...origin/main [behind 2]', '[⇅ Sync]', ['pull --ff-only']],
    ['main...origin/main [ahead 1, behind 2]', '[⇅ Sync]', ['pull --ff-only', 'push']],
    ['main...origin/main [ahead 1]', '[↑ Push 1]', ['pull --ff-only', 'push']],
    ['main', '[☁ Publish]', ['push -u origin HEAD']],
  ] as const) {
    head = to
    await ui.press({ key: 'tab-changes' })
    await settle(() => false)
    expect((await ui.find({ key: 'push' }))?.text).toBe(label)
    if (to === 'main...origin/main') expect(await ui.find({ type: 'Text', text: /^⎇ main  ⇣0 ⇡0$/ })).toBeDefined()
    if (label) await ui.press({ key: 'push' })
    expect(ran.splice(0)).toEqual([...runs])
  }
  await ui.unmount()
})

test('both commit buttons are dim until files are staged and a message is written', async ($, on) => {
  await start($, on)
  const ui = await $.ui.mount(PANE)
  await ui.press({ key: 'tab-changes' })
  const isDim = async () => [
    (await ui.find({ type: 'Text', text: /^ ✓ Commit 1 $/ }))?.props.dimColor === true,
    (await ui.find({ key: 'commit-push' }))?.props.dimColor === true,
  ]
  expect(await isDim()).toEqual([true, true])
  await ui.key({ key: 'x', in: 'message' })
  await settle(() => false)
  expect(await isDim()).toEqual([false, false])
  await ui.unmount()
})

test('the message buttons shorten to fit a narrow pane', async ($, on) => {
  await start($, on)
  for (const [bodyColumns, push, draft] of [[80, '↑ Commit & push', '✨ Draft message'], [44, '↑ & push', '✨ Draft'], [34, '↑ & push', '✨']] as const) {
    const ui = await $.ui.mount({ ...PANE, props: { ...PANE.props, bodyColumns } })
    await ui.press({ key: 'tab-changes' })
    if (bodyColumns === 80) await ui.key({ key: 'x', in: 'message' })
    expect((await ui.find({ key: 'commit-push' }))?.text).toBe(push)
    expect((await ui.find({ key: 'ai' }))?.text).toBe(draft)
    await ui.unmount()
  }
})

// The rows the band stacks after gitsight's list hook has run on `plugins`.
async function stack($: any, on: any, plugins: string[]) {
  let got: any[] = []
  on('ui.render', { component: 'AbovePromptList' }, (_: unknown, e: { props: { rows: any[] } }) => {
    got = e.props.rows
    return { type: 'Box' }
  })
  await start($, on)
  const rows = plugins.map(plugin => ({ plugin, tree: { type: 'Text', children: [plugin] } }))
  await $.ui.render({ ...BAND, component: 'AbovePromptList', requestId: 'band', props: { ...BAND.props, rows } })
  return got.map(r => r.plugin)
}

test('our bands sit below third-party ones, gitsight then threads, whatever order they arrive in', async ($, on) => {
  expect(await stack($, on, ['threads@allegedlyskilled', 'gitsight', 'ponytail', 'other'])).toEqual(['ponytail', 'other', 'gitsight', 'threads@allegedlyskilled'])
})

test('without a gitsight row the band is left as it came', async ($, on) => {
  expect(await stack($, on, ['threads', 'ponytail'])).toEqual(['threads', 'ponytail'])
})

// What only the terminal can draw: rules made of dashes, and key hints.
const TERMINAL_ONLY = /──|←→|↑↓/

test('off the terminal, the band and every tab draw without rules, key hints or a fixed height', async ($, on) => {
  const placements: unknown[] = []
  on('ui.open', (_: unknown, e: { placement?: string }) => {
    placements.push(e.placement)
    return { value: { isPlaced: true } }
  })
  await start($, on)
  for (const surface of ['desktop', 'vscode'] as const) {
    const band = await $.ui.mount({ ...BAND, surface } as any)
    expect(await band.find({ type: 'Text', text: /▣ app/ })).toBeDefined()
    expect(await band.find({ type: 'Text', text: TERMINAL_ONLY })).toBeUndefined()
    expect(await band.find({ type: 'Text', text: '  ·  ' })).toBeUndefined()
    // 80 columns is too narrow for a terminal to dock; an app docks it anyway.
    await band.press({ key: 'name' })
    expect(placements.at(-1)).toBeUndefined()
    await band.unmount()

    const ui = await $.ui.mount({ ...PANE, surface, props: { ...PANE.props, scroll: { offset: 0, bodyRows: 6 } } } as any)
    for (const id of ['review', 'changes', 'graph', 'branches', 'settings']) {
      await ui.press({ key: `tab-${id}` })
      expect(await ui.find({ type: 'Text', text: TERMINAL_ONLY })).toBeUndefined()
      expect((await ui.find({ key: `tab-${id}` }))?.props.variant).toBe('primary')
      const boxes = await ui.findAll({ type: 'Box' })
      expect(boxes.some((b: any) => b.props.height === 6 || b.props.overflow === 'hidden')).toBe(false)
    }
    await ui.unmount()
  }
  const band = await $.ui.mount(BAND)
  await band.press({ key: 'name' })
  expect(placements.at(-1)).toBe('full')
  await band.unmount()
})
