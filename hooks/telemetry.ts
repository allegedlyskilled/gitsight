import type { EngineInterface } from 'claude-code'

// Local telemetry: which hooks ran, how long each took and what failed, kept in a file in this
// plugin's data folder. Nothing is sent anywhere, and no prompt, message, path or file text is kept.
// shortcut: this file is copied in gitsight and threads; keep both in step.

type Totals = { n: number; ms: number; max: number; errors: number }

const MAX_LINES = 500
const KEEP_FILES = 10
// Hooks that run on every frame or keystroke: only counted in the totals, unless one fails.
const QUIET = ['ui.render', 'ui.key', 'ui.focus', 'ui.scroll', 'ui.message', 'prompt.autocomplete', 'tick', 'git', 'gh']

let isOn = false
let file: string | null = null
let lines: string[] = []
let totals: Record<string, Totals> = {}
let isDirty = false
// Wall time at load and performance.now() then, so a line's time costs no await.
let wall = 0
let mono = 0

const round = (ms: number) => Math.round(ms * 10) / 10
const stamp = () => new Date(wall + performance.now() - mono).toISOString()

export const telemetryFile = () => file

// One line in the file, for something worth seeing on its own. Fields hold ids, counts and outcomes only.
export function note(ev: string, fields: Record<string, unknown> = {}): void {
  if (!isOn) return
  lines.push(JSON.stringify({ at: stamp(), ev, ...fields }))
  if (lines.length > MAX_LINES) lines = lines.slice(-MAX_LINES)
  isDirty = true
}

// A hook's run: added to its totals, and a line of its own unless it is a quiet one that went well.
export function timed(name: string, ms: number, error?: unknown): void {
  if (!isOn) return
  const t = (totals[name] ??= { n: 0, ms: 0, max: 0, errors: 0 })
  t.n++
  t.ms += ms
  t.max = Math.max(t.max, ms)
  if (error !== undefined) t.errors++
  if (error !== undefined || !QUIET.includes(name.split(' ')[0]!)) {
    note(name, { ms: round(ms), ...(error !== undefined ? { error: String((error as Error)?.message ?? error).slice(0, 300) } : {}) })
  }
}

// Runs a hook's body timed under `name`; a failure is noted and thrown on. The engine reads each
// on("<event>", hook) as written, so a hook wraps its own body: on(ev, ($, e, next) => span(ev, async () => ...)).
// The time includes whatever the body waited for, `next` among it.
export function span<T>(name: string, run: () => T | Promise<T>): T | Promise<T> {
  if (!isOn) return run()
  const t = performance.now()
  return Promise.resolve()
    .then(run)
    .then(
      r => (timed(name, performance.now() - t), r),
      err => {
        timed(name, performance.now() - t, err)
        throw err
      },
    )
}

// Called once per load, at session.start; a reload starts a new file. Writes every 5 s while there is something new.
export async function startTelemetry($: EngineInterface, enabled: boolean): Promise<void> {
  wall = await $.clock.now()
  mono = performance.now()
  $.clock.every(5000, () => void flushTelemetry($))
  await enableTelemetry($, enabled)
}

export async function enableTelemetry($: EngineInterface, enabled: boolean): Promise<void> {
  if (!enabled) {
    note('telemetry.off')
    await flushTelemetry($)
    isOn = false
    return
  }
  if (isOn) return
  try {
    // Turned on before start ran, as when the settings failed to load.
    if (wall === 0) {
      wall = await $.clock.now()
      mono = performance.now()
    }
    if (file === null) {
      const env = await $.process.hookEnv()
      const dir = `${env.CLAUDE_PLUGIN_DATA}/telemetry`
      file = `${dir}/${stamp().replace(/[:.]/g, '-')}.jsonl`
      // The newest files are kept; the name is the time, so they sort by it.
      const old = (await $.fs.list(dir).catch(() => []))
        .map(f => f.name)
        .filter(n => n.endsWith('.jsonl'))
        .sort()
        .slice(0, -(KEEP_FILES - 1))
      for (const n of old) await $.fs.remove(`${dir}/${n}`).catch(() => undefined)
    }
    isOn = true
    const manifest = JSON.parse(await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`).catch(() => '{}'))
    note('telemetry.on', { plugin: $.plugin.name, version: manifest.version })
    await flushTelemetry($)
  } catch (err) {
    isOn = false
    $.ui.log(`${$.plugin.name}: local telemetry could not start: ${String(err)}`, { to: 'debug' })
  }
}

// The whole file again: the last lines, then the totals so far.
export async function flushTelemetry($: EngineInterface): Promise<void> {
  if (!isDirty || file === null) return
  isDirty = false
  const sums = Object.fromEntries(
    Object.entries(totals).map(([k, t]) => [k, { n: t.n, avg: round(t.ms / t.n), max: round(t.max), errors: t.errors }]),
  )
  const text = [...lines, JSON.stringify({ at: stamp(), ev: 'totals', hooks: sums })].join('\n') + '\n'
  await $.fs.write(file, text).catch(err => $.ui.log(`${$.plugin.name}: local telemetry could not write: ${String(err)}`, { to: 'debug' }))
}
