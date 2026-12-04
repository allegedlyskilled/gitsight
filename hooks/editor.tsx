import type { ClientModule, ClientSurface, RenderElement } from 'claude-code'

// The commit message box, drawn and edited here instead of in the engine's Input: the text
// soft-wraps to the whole width and the key help sits on the last line. Posts
// { kind: 'input' | 'submit', text } to the hooks module.

export type EditorProps = {
  value: string
  placeholder: string
  // Key help as [key, what it does] pairs, drawn on the box's last line.
  hint: [string, string][]
  // Bumped by the hooks module each time the focus ring leaves this box (the editor can't
  // tell on its own: Escape never reaches it).
  blurs: number
  // Where the cursor goes when the value is `cursorForLength` long (after a paste the hooks
  // module made).
  cursor?: number
  cursorForLength?: number
}

// `anchor`: where a mouse drag started; the selection runs from it to the cursor.
type State = { text: string; cursor: number; seen: string; top: number; isActive: boolean; blursSeen: number; anchor: number | null; isDragging: boolean }

type Row = { start: number; end: number }

// Visual rows of `text` at `cols`: hard lines, each broken at the last space that fits, or
// mid-word when none does. `end` excludes the space a row breaks at.
export function layout(text: string, cols: number): Row[] {
  const rows: Row[] = []
  let o = 0
  for (const line of text.split('\n')) {
    let pos = 0
    while (line.length - pos > cols) {
      const space = line.lastIndexOf(' ', pos + cols)
      if (space > pos) {
        rows.push({ start: o + pos, end: o + space })
        pos = space + 1
      } else {
        rows.push({ start: o + pos, end: o + pos + cols })
        pos += cols
      }
    }
    rows.push({ start: o + pos, end: o + line.length })
    o += line.length + 1
  }

  return rows
}

// The row holding `cursor`: the last one starting at or before it.
export function rowOf(rows: readonly Row[], cursor: number): number {
  let at = 0
  rows.forEach((r, i) => {
    if (r.start <= cursor) at = i
  })

  return at
}

const SPECIAL = new Set(['up', 'down', 'left', 'right', 'return', 'tab', 'backspace', 'delete', 'pageup', 'pagedown', 'home', 'end', 'escape', 'insert'])
const isWordChar = (c: string | undefined) => c !== undefined && /\S/.test(c)

// One key applied to the text: the new text and cursor, or 'submit'.
export function applyKey(text: string, cursor: number, key: { key: string; ctrl?: true; shift?: true; meta?: true }, cols: number): { text: string; cursor: number } | 'submit' {
  const rows = layout(text, cols)
  const r = rowOf(rows, cursor)
  const row = rows[r]!
  const insert = (s: string) => ({ text: text.slice(0, cursor) + s + text.slice(cursor), cursor: cursor + s.length })
  const wordBack = () => {
    let i = cursor
    while (i > 0 && !isWordChar(text[i - 1])) i--
    while (i > 0 && isWordChar(text[i - 1])) i--
    return i
  }
  const wordForward = () => {
    let i = cursor
    while (i < text.length && !isWordChar(text[i])) i++
    while (i < text.length && isWordChar(text[i])) i++
    return i
  }
  const toRow = (to: number) => {
    const target = rows[to]
    if (!target) return cursor
    return Math.min(target.end, target.start + (cursor - row.start))
  }

  switch (key.key) {
    case 'return':
      // Enter writes a line, as in any text area; Ctrl+Enter commits (Alt+Enter where the
      // terminal can't tell Ctrl+Enter from Enter).
      return key.ctrl || key.meta ? 'submit' : insert('\n')
    case 'backspace': {
      const from = key.ctrl || key.meta ? wordBack() : Math.max(0, cursor - 1)
      return { text: text.slice(0, from) + text.slice(cursor), cursor: from }
    }
    case 'delete':
      return { text: text.slice(0, cursor) + text.slice(cursor + 1), cursor }
    case 'left':
      return { text, cursor: key.ctrl || key.meta ? wordBack() : Math.max(0, cursor - 1) }
    case 'right':
      return { text, cursor: key.ctrl || key.meta ? wordForward() : Math.min(text.length, cursor + 1) }
    case 'up':
      return { text, cursor: r === 0 ? 0 : toRow(r - 1) }
    case 'down':
      return { text, cursor: r === rows.length - 1 ? text.length : toRow(r + 1) }
    case 'home':
      return { text, cursor: row.start }
    case 'end':
      return { text, cursor: row.end }
    case 'space':
      return insert(' ')
  }
  if (key.ctrl) {
    // Many terminals send Ctrl+Enter as Ctrl+J.
    if (key.key === 'j') return 'submit'
    if (key.key === 'a') return { text, cursor: row.start }
    if (key.key === 'e') return { text, cursor: row.end }
    if (key.key === 'w') return { text: text.slice(0, wordBack()) + text.slice(cursor), cursor: wordBack() }
    if (key.key === 'u') return { text: text.slice(0, row.start) + text.slice(cursor), cursor: row.start }
    if (key.key === 'k') return { text: text.slice(0, cursor) + text.slice(row.end), cursor }
    return { text, cursor }
  }
  if (key.meta || SPECIAL.has(key.key) || /^f\d+$/.test(key.key)) return { text, cursor }
  // A character, or several at once (a paste, if the surface hands it over this way).
  return insert(key.key.replace(/\r\n?/g, '\n').replace(/\t/g, '  '))
}

// A line's pieces with the empty strings left out: the surface refuses an empty text node.
function parts(...pieces: (string | RenderElement)[]): (string | RenderElement)[] {
  return pieces.filter(p => p !== '')
}

// The selected range, if the anchor and cursor differ.
function selectionOf(s: { cursor: number; anchor: number | null }): [number, number] | null {
  if (s.anchor === null || s.anchor === s.cursor) return null
  return [Math.min(s.anchor, s.cursor), Math.max(s.anchor, s.cursor)]
}

// A key with text selected: an edit replaces or deletes the selection; anything else acts as
// if nothing were selected.
export function applyKeyToSelection(
  text: string,
  sel: [number, number],
  key: { key: string; ctrl?: true; shift?: true; meta?: true },
  cols: number,
): { text: string; cursor: number } | 'submit' | null {
  const without = text.slice(0, sel[0]) + text.slice(sel[1])
  if (key.key === 'backspace' || key.key === 'delete') return { text: without, cursor: sel[0] }
  const isTyped = !key.ctrl && !key.meta && (key.key === 'space' || !(SPECIAL.has(key.key) || /^f\d+$/.test(key.key)))
  if (isTyped) return applyKey(without, sel[0], key, cols)
  return null
}

const Editor: ClientModule<EditorProps, State> = (props, surface: ClientSurface<State>): RenderElement => {
  const { Box, Text } = surface.elements
  const cols = Math.max(4, surface.columns - 1)
  const textRows = Math.max(1, surface.rows - 1)
  const prior = surface.state
  // A new value from the hooks module (a draft, a clear) replaces the text; our own posts
  // coming back as props leave the cursor where it is.
  const isNewValue = !prior || (props.value !== prior.seen && props.value !== prior.text)
  const base: State = isNewValue
    ? { text: props.value, cursor: props.cursorForLength === props.value.length && props.cursor !== undefined ? props.cursor : props.value.length, seen: props.value, top: 0, isActive: prior?.isActive ?? false, blursSeen: prior?.blursSeen ?? props.blurs, anchor: null, isDragging: false }
    : { ...prior!, seen: props.value }
  const isActive = base.isActive && base.blursSeen === props.blurs
  // Keep what is drawn: a value from outside becomes the text the next key edits.
  if (isNewValue || prior.seen !== props.value) surface.setState(base)

  surface.onKey(key => {
    const now = surface.state ?? base
    const sel = selectionOf(now)
    // A paste the terminal sends as text never reaches a Client; Ctrl+V asks the hooks module
    // to read the clipboard and put it here.
    if (key.key === 'tab' || key.key === 'escape') {
      surface.setState({ ...now, anchor: null, isActive: false })
      surface.post({ kind: 'leave', text: now.text })
      return
    }
    if (key.ctrl && key.key === 'v') {
      surface.post({ kind: 'paste', text: now.text, from: sel?.[0] ?? now.cursor, to: sel?.[1] ?? now.cursor })
      return
    }
    const next = (sel && applyKeyToSelection(now.text, sel, key, cols)) || applyKey(now.text, now.cursor, key, cols)
    if (next === 'submit') {
      surface.post({ kind: 'submit', text: now.text })
      return
    }
    surface.setState({ ...now, ...next, anchor: null, isActive: true, blursSeen: props.blurs })
    if (next.text !== now.text) surface.post({ kind: 'input', text: next.text })
  })
  // Holding the pointer keeps the terminal from selecting here, so the box selects itself:
  // a click places the cursor, a drag selects, and letting go copies what was selected.
  surface.onPointer(event => {
    const now = surface.state ?? base
    const rows = layout(now.text, cols)
    const offsetAt = (x: number, y: number) => {
      if (now.top + y < 0) return 0
      const row = rows[now.top + y]
      if (!row) return now.text.length
      return Math.min(row.end, row.start + Math.max(0, x))
    }
    const at = offsetAt(event.x, event.y)
    if (event.type === 'down') surface.setState({ ...now, cursor: at, anchor: at, isDragging: true, isActive: true, blursSeen: props.blurs })
    else if (event.type === 'move' && now.isDragging) surface.setState({ ...now, cursor: at })
    else if (event.type === 'up' && now.isDragging) {
      const next = { ...now, cursor: at, isDragging: false }
      const sel = selectionOf(next)
      surface.setState(sel ? next : { ...next, anchor: null })
      if (sel) surface.post({ kind: 'copy', text: now.text.slice(sel[0], sel[1]) })
    }
  })

  const rows = layout(base.text, cols)
  const at = rowOf(rows, base.cursor)
  // Scrolls just enough to keep the cursor's row in view.
  const top = Math.min(Math.max(0, rows.length - textRows), Math.max(at - textRows + 1, Math.min(base.top, at)))
  const shown = rows.slice(top, top + textRows)

  const sel = selectionOf(base)
  const lines = base.text === ''
    ? [
        isActive
          ? Text({ wrap: 'truncate-end', children: [Text({ inverse: true, dimColor: true, children: props.placeholder[0] ?? ' ' }), Text({ dimColor: true, children: props.placeholder.slice(1) })] })
          : Text({ dimColor: true, wrap: 'truncate-end', children: props.placeholder }),
      ]
    : shown.map((r, i) => {
        const line = base.text.slice(r.start, r.end)
        if (sel && sel[0] < r.end + 1 && sel[1] > r.start) {
          // The selected part of this row, reversed.
          const a = Math.max(0, sel[0] - r.start)
          const b = Math.min(line.length, sel[1] - r.start)
          return Text({ wrap: 'truncate-end', children: parts(line.slice(0, a), Text({ inverse: true, children: line.slice(a, b) || ' ' }), line.slice(b)) })
        }
        if (!isActive || top + i !== at) return Text({ wrap: 'truncate-end', children: line === '' ? ' ' : line })
        const col = base.cursor - r.start
        return Text({ wrap: 'truncate-end', children: parts(line.slice(0, col), Text({ inverse: true, children: line[col] ?? ' ' }), line.slice(col + 1)) })
      })

  return Box({
    flexDirection: 'column',
    width: surface.columns,
    height: surface.rows,
    children: [
      Box({ flexDirection: 'column', flexGrow: 1, children: lines }),
      // Keys at full strength, what they do dim, pairs set apart by wide gaps.
      Text({
        wrap: 'truncate-end',
        children: props.hint.flatMap(([key, does], i) => [
          ...(i > 0 ? ['   '] : []),
          Text({ children: key }),
          Text({ dimColor: true, children: ` ${does}` }),
        ]),
      }),
    ],
  })
}

export default Editor
