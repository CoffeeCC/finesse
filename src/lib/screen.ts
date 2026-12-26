// Three rulers that agree at 100% and drift apart once the UI is zoomed (Settings → Display
// size; the TV starts at 130%):
//   layout px   what CSS lengths, clientWidth and offsetTop are in
//   rect px     what getBoundingClientRect answers in
//   screen px   what scrollY, scrollTo and innerWidth/innerHeight are in
// One layout px is always `zoom` screen px. Rects are layout px on older engines (the LG CX's
// Chromium 68) and screen px on current ones. Mixing them is invisible on a desktop at 100% and
// loses whole rows of a library on a TV, so everything that measures and places goes through here.

/** The UI's zoom (lib/settings applyUiScale): screen px per layout px. */
export function uiZoom(): number {
  return parseFloat((document.documentElement.style as unknown as Record<string, string>).zoom || '1') || 1
}

let cache: { key: string; k: number } | null = null

/** Forget the measured factor (the window resized). */
export function invalidateScreen() {
  cache = null
}

/** Screen px per rect px: the zoom on engines whose rects ignore it, 1 on the rest. */
export function screenPerRectPx(): number {
  // Read on every focus change and several times per key press, and measuring forces a layout:
  // the zoom is an inline style on <html>, so that plus the window width says when to measure again.
  const zoom = uiZoom()
  const key = `${zoom}|${window.innerWidth}`
  if (cache && cache.key === key) return cache.k
  let k = 1
  if (zoom !== 1) {
    const ratio = window.innerWidth / document.documentElement.getBoundingClientRect().width
    k = Math.abs(ratio - zoom) < 0.05 ? zoom : 1
  }
  cache = { key, k }
  return k
}

/** The visible area in rect px, to compare rects with. */
export const viewWidth = () => window.innerWidth / screenPerRectPx()
export const viewHeight = () => window.innerHeight / screenPerRectPx()

export interface Box { left: number; top: number; right: number; bottom: number; width: number; height: number }

/** An element's place on screen in layout px: ready to use as a position:fixed element's left/top. */
export function layoutRect(el: Element): Box {
  const r = el.getBoundingClientRect()
  const f = screenPerRectPx() / uiZoom()
  return { left: r.left * f, top: r.top * f, right: r.right * f, bottom: r.bottom * f, width: r.width * f, height: r.height * f }
}

/** The visible area in layout px (what `100vw`/`100vh` would be without the zoom). */
export function layoutViewport(): { width: number; height: number } {
  const z = uiZoom()
  return { width: window.innerWidth / z, height: window.innerHeight / z }
}
