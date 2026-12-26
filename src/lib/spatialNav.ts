import { useEffect } from 'react'
import { invalidateScreen, screenPerRectPx, viewHeight, viewWidth } from './screen'
import { playNav } from './sound'

// Arrow-key (D-pad) spatial navigation for TV-browser / remote use. It moves
// focus between visible focusable elements by on-screen geometry, then scrolls
// the target into view. Enter/Space activation is native to <a>/<button>, so we
// don't handle it. Mouse/touch users are unaffected until an arrow/D-pad key is
// actually pressed. Most interactive elements are already <a>/<button> with
// focus rings (see MediaCard + index.css).
//
// IMPORTANT: many TV *browsers* (Fire TV Silk, some Android TV Chromes) put the
// remote into cursor/pointer mode and only inject mouse events — spatial nav
// cannot run until the browser delivers real Arrow/D-pad key events. Fire TV
// Phone Remote often moves a cursor, not focus.

// tabindex="-1" is the universal opt-out (hover-only chevrons etc.) — it must
// exclude an element even when it also matches the tag-based clauses.
const FOCUSABLE =
  'a[href]:not([tabindex="-1"]), button:not([disabled]):not([tabindex="-1"]), input:not([disabled]):not([tabindex="-1"]), select:not([disabled]):not([tabindex="-1"]), textarea:not([disabled]):not([tabindex="-1"]), [tabindex]:not([tabindex="-1"])'

type Dir = 'up' | 'down' | 'left' | 'right'

// Smooth scrolling janks hard on TV SoCs — jump instantly there. Also use
// instant scroll when the user has already entered spatial-nav mode (TV browser).
const SCROLL_BEHAVIOR: ScrollBehavior = __WEBOS__ ? 'auto' : 'smooth'

function scrollBehavior(): ScrollBehavior {
  if (__WEBOS__) return 'auto'
  if (document.documentElement.dataset.navMode === 'spatial') return 'auto'
  return SCROLL_BEHAVIOR
}

/** Mark the document as D-pad navigated so CSS can show always-on focus rings. */
function enterSpatialMode() {
  if (document.documentElement.dataset.navMode === 'spatial') return
  document.documentElement.dataset.navMode = 'spatial'
}

// One getBoundingClientRect per element per key press: picking a target used to read every
// candidate's rect two or three times (visibility, scoring, the on-screen check). The map
// lives only while a press decides where to go; focusing and scrolling move things, so it's
// dropped before either (endPress).
let pressRects: Map<HTMLElement, DOMRect> | null = null

function rectOf(el: HTMLElement): DOMRect {
  if (!pressRects) return el.getBoundingClientRect()
  let r = pressRects.get(el)
  if (!r) {
    r = el.getBoundingClientRect()
    pressRects.set(el, r)
  }
  return r
}

function beginPress() {
  pressRects = new Map()
}

function endPress() {
  pressRects = null
}

function isVisible(el: HTMLElement): boolean {
  // Exclude display:none / visibility:hidden / content-visibility, but deliberately
  // NOT opacity:0 — rows animate in from opacity 0 (.reveal) and only get revealed
  // once scrolled into view, so we must be able to target them to scroll there.
  // Genuinely hidden hover-only controls opt out with tabindex="-1" instead.
  const cv = (el as HTMLElement & { checkVisibility?: (o?: object) => boolean }).checkVisibility
  if (typeof cv === 'function') {
    if (!cv.call(el, { visibilityProperty: true, contentVisibilityAuto: true })) return false
  } else if (el.offsetParent === null) {
    return false
  }
  const r = rectOf(el)
  return r.width > 0 && r.height > 0
}

// On the TV, holding an arrow key repeats ~30×/s and each press used to re-query
// and visibility-test every focusable on the page — molasses on a TV CPU. Reuse
// the candidate list across key-repeats (rects are still read fresh per press).
let cachedEls: HTMLElement[] | null = null
let cachedAt = 0

/** Drop the candidate cache — rows virtualize/reveal on scroll, so the element
 *  set changes whenever anything scrolls (page or a horizontal row). */
export function invalidateNavCache() {
  cachedEls = null
}

// Scrolling invalidates the cache once it settles, not on every scroll event: each D-pad
// press scrolls the page itself, which used to throw the cache away before the next press
// could use it. Keep the settle short so virtualized thumbnail grids see newly mounted rows.
const SCROLL_SETTLE_MS = 40
let scrollSettle = 0
function invalidateAfterScroll() {
  window.clearTimeout(scrollSettle)
  scrollSettle = window.setTimeout(invalidateNavCache, SCROLL_SETTLE_MS)
}

let lastCandidatesFromCache = false

function candidates(forceFresh = false): HTMLElement[] {
  if (!forceFresh && __WEBOS__ && cachedEls && performance.now() - cachedAt < 150) {
    lastCandidatesFromCache = true
    // A card unmounted since (a row re-rendered): never a target.
    if (cachedEls.every((el) => el.isConnected)) return cachedEls
    cachedEls = cachedEls.filter((el) => el.isConnected)
    return cachedEls
  }
  lastCandidatesFromCache = false
  const els = [...document.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(isVisible)
  if (__WEBOS__) {
    cachedEls = els
    cachedAt = performance.now()
  }
  return els
}

function bestInDirection(current: DOMRect, dir: Dir, els: HTMLElement[], currentEl: Element | null, alignedOnly = false): HTMLElement | null {
  const cx = current.left + current.width / 2
  const cy = current.top + current.height / 2

  // Two passes. Pass 1 considers only elements whose cross-axis span OVERLAPS
  // the current element (for ↓: horizontally overlapping) and picks the NEAREST
  // by edge distance — so moving down always lands on the next row that has
  // anything under you (row headers, small buttons), never skipping it because
  // a farther element was better centre-aligned. Pass 2 is the old weighted
  // fallback for when nothing overlaps (e.g. jumping to the A–Z rail).
  let best: HTMLElement | null = null
  let bestScore = Infinity
  let bestFallback: HTMLElement | null = null
  let bestFallbackScore = Infinity
  // How far the nearest thing that way is. An aligned candidate only wins when
  // it's about that near: otherwise "anything straight above" meant Up from a
  // detail page's tab flew past the Play button to the navbar, and Down from
  // the navbar skipped an album's Play/Shuffle for its first track.
  let nearest = Infinity
  const slack = Math.max(64, 0.75 * (dir === 'up' || dir === 'down' ? current.height : current.width))
  const viewW = viewWidth()
  const scored: { el: HTMLElement; r: DOMRect; primary: number; cross: number; overlap: number }[] = []

  for (const el of els) {
    if (el === currentEl) continue
    const r = rectOf(el)
    const dx = r.left + r.width / 2 - cx
    const dy = r.top + r.height / 2 - cy
    let primary = 0 // distance between facing edges along the direction of travel
    let cross = 0
    let overlap = 0
    switch (dir) {
      case 'right':
        primary = r.left - current.right
        cross = Math.abs(dy)
        overlap = Math.min(r.bottom, current.bottom) - Math.max(r.top, current.top)
        break
      case 'left':
        primary = current.left - r.right
        cross = Math.abs(dy)
        overlap = Math.min(r.bottom, current.bottom) - Math.max(r.top, current.top)
        break
      case 'down':
        primary = r.top - current.bottom
        cross = Math.abs(dx)
        overlap = Math.min(r.right, current.right) - Math.max(r.left, current.left)
        break
      case 'up':
        primary = current.top - r.bottom
        cross = Math.abs(dx)
        overlap = Math.min(r.right, current.right) - Math.max(r.left, current.left)
        break
    }
    // Small negative tolerance: elements butted against us (or 4px overlapping,
    // e.g. focus-ring outsets) still count as "in that direction".
    if (primary < -4) continue
    // Never treat an element we're inside of / on top of as a move target.
    if (dir === 'down' && dy <= 0) continue
    if (dir === 'up' && dy >= 0) continue
    if (dir === 'right' && dx <= 0) continue
    if (dir === 'left' && dx >= 0) continue
    nearest = Math.min(nearest, Math.max(0, primary))
    scored.push({ el, r, primary: Math.max(0, primary), cross, overlap })
  }

  for (const { el, r, primary, cross, overlap } of scored) {
    // Unaligned fallbacks must be on screen: at the end of a row, Right used to
    // jump to a card scrolled out of view in some other row.
    const onScreen = r.left + r.width / 2 >= 0 && r.left + r.width / 2 <= viewW
    // Sideways along a line, distance doesn't matter: Sort sits at the far end of the filters.
    if (overlap > 4 && (alignedOnly || primary <= nearest + slack)) {
      // Aligned: nearest edge wins; centre alignment only breaks ties.
      const score = primary * 10 + cross
      if (score < bestScore) {
        bestScore = score
        best = el
      }
    } else if (onScreen) {
      const score = primary + cross * 2
      if (score < bestFallbackScore) {
        bestFallbackScore = score
        bestFallback = el
      }
    }
  }
  return best ?? (alignedOnly ? null : bestFallback)
}

/** The best target from `from`, respecting layers: an open menu or dialog keeps
 *  focus inside it, and the fixed navbar sits above all page content (once the
 *  page scrolls, content above the screen used to count as "above" the navbar,
 *  and a row tucked under the navbar lost to it on Up). */
function pick(from: HTMLElement, dir: Dir, els: HTMLElement[]): HTMLElement | null {
  const rect = rectOf(from)
  const trap = from.closest<HTMLElement>('[role="menu"], [role="listbox"], [role="dialog"], [aria-modal="true"]')
  if (trap) return bestInDirection(rect, dir, els.filter((el) => trap.contains(el)), from)
  const header = document.querySelector('header')
  const inHeader = (el: Element) => !!header && header.contains(el)
  if (inHeader(from)) {
    if (dir === 'up') return null
    if (dir !== 'down') return bestInDirection(rect, dir, els.filter(inHeader), from)
    const below = header!.getBoundingClientRect().bottom
    return bestInDirection(rect, dir, els.filter((el) => !inHeader(el) && rectOf(el).bottom > below), from)
  }
  // Sideways in a row of cards stays in the row: at its end, Right used to hop to whatever card of
  // another row was further right. Something level with the row, beside it, still counts.
  if (dir === 'left' || dir === 'right') {
    const row = scrollerOf(from)
    if (row) {
      return bestInDirection(rect, dir, els.filter((el) => row.contains(el)), from, true)
        ?? bestInDirection(rect, dir, els.filter((el) => !inHeader(el) && !row.contains(el) && !scrollerOf(el)), from, true)
    }
  }
  const content = els.filter((el) => !inHeader(el))
  // Sideways only ever reaches something level with where you are: past the last button of a line,
  // Right used to drop onto a card further down the page.
  const next = bestInDirection(rect, dir, content, from, dir === 'left' || dir === 'right')
  // Up reaches the navbar only once nothing on the page is above. (The library
  // grid keeps rows above the screen mounted — overscan — so there's always a
  // row to go to until the real top.)
  if (!next && dir === 'up') return bestInDirection(rect, dir, els.filter(inHeader), from)
  return next
}

/** Entering a tab list lands on its selected tab, not whichever tab is nearest. */
function preferSelectedTab(next: HTMLElement, from: Element | null): HTMLElement {
  if (next.getAttribute('role') !== 'tab') return next
  const list = next.closest('[role="tablist"]')
  if (!list || (from && list.contains(from))) return next
  return list.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]') ?? next
}

const OPPOSITE: Record<Dir, Dir> = { up: 'down', down: 'up', left: 'right', right: 'left' }

// The last D-pad move, so the opposite key goes straight back where you came
// from (down then up returns to the same card, even when geometry would pick a
// neighbour).
let lastMove: { from: HTMLElement; to: HTMLElement; dir: Dir } | null = null

// Where focus last was on this page, for when a re-render drops it to <body>.
let lastFocus: { route: string; x: number; y: number } | null = null

function route(): string {
  return window.location.pathname + window.location.hash
}

function rememberFocus(el: Element) {
  const r = el.getBoundingClientRect()
  const k = screenPerRectPx()
  lastFocus = { route: route(), x: r.left + r.width / 2 + window.scrollX / k, y: r.top + r.height / 2 + window.scrollY / k }
}

/** The candidate nearest to where focus last was, if it was on this page. */
function nearLastFocus(els: HTMLElement[]): HTMLElement | null {
  if (!lastFocus || lastFocus.route !== route()) return null
  let best: HTMLElement | null = null
  let bestD = Infinity
  const k = screenPerRectPx()
  for (const el of els) {
    const r = rectOf(el)
    const d = Math.hypot(r.left + r.width / 2 + window.scrollX / k - lastFocus.x, r.top + r.height / 2 + window.scrollY / k - lastFocus.y)
    if (d < bestD) {
      bestD = d
      best = el
    }
  }
  return best
}

/** Scroll a newly focused element comfortably into view in ONE pass — no
 *  scrollIntoView + keepClear double-snap. Handles both its horizontal row
 *  scroller (with ring breathing room) and the vertical window (clearing any
 *  fixed navbar / pinned hero panel). */
function scrollIntoComfort(el: HTMLElement) {
  const behavior = scrollBehavior()
  // 1. Horizontal scroller (if inside a row / pill strip): nudge only scrollLeft.
  const scroller = scrollerOf(el)
  if (scroller && scroller.scrollWidth > scroller.clientWidth + 1) {
    const sr = scroller.getBoundingClientRect()
    const er = el.getBoundingClientRect()
    const padX = 28
    let dx = 0
    if (er.left < sr.left + padX) {
      dx = er.left - (sr.left + padX)
    } else if (er.right > sr.right - padX) {
      dx = er.right - (sr.right - padX)
    }
    if (Math.abs(dx) > 1) {
      const targetLeft = Math.max(0, scroller.scrollLeft + dx)
      if (typeof scroller.scrollTo === 'function') scroller.scrollTo({ left: targetLeft, behavior })
      else scroller.scrollLeft = targetLeft
    }
  }

  // 2. Vertical scroll: if inside an inner vertical scroller (modals, QuickMenu),
  //    scroll that container; otherwise scroll the window in one single pass.
  let vScroller: HTMLElement | null = el.parentElement
  while (vScroller && vScroller !== document.body && vScroller !== document.documentElement) {
    const oy = getComputedStyle(vScroller).overflowY
    if (vScroller !== scroller && (oy === 'auto' || oy === 'scroll') && vScroller.scrollHeight > vScroller.clientHeight + 1) break
    vScroller = vScroller.parentElement
  }
  if (vScroller && vScroller !== document.body && vScroller !== document.documentElement) {
    const sr = vScroller.getBoundingClientRect()
    const er = el.getBoundingClientRect()
    const padY = 24
    let dy = 0
    if (er.top < sr.top + padY) dy = er.top - (sr.top + padY)
    else if (er.bottom > sr.bottom - padY) dy = er.bottom - (sr.bottom - padY)
    if (Math.abs(dy) > 1) {
      const targetTop = Math.max(0, vScroller.scrollTop + dy)
      if (typeof vScroller.scrollTo === 'function') vScroller.scrollTo({ top: targetTop, behavior })
      else vScroller.scrollTop = targetTop
    }
    return
  }

  if (el.closest('header')) return
  let top = Number(document.documentElement.dataset.reserveTop || 0)
  const header = document.querySelector('header')
  if (header) {
    const pos = getComputedStyle(header).position
    if (pos === 'fixed' || pos === 'sticky') top = Math.max(top, header.getBoundingClientRect().bottom)
  }
  const r = el.getBoundingClientRect()
  const k = screenPerRectPx()
  const viewH = viewHeight()
  const margin = 28
  // Anything that fits on the first screen shows the first screen: the page's title and filters
  // come back with it instead of staying half under the bar.
  if (window.scrollY > 0 && r.bottom + window.scrollY / k <= viewH - margin) {
    window.scrollTo({ top: 0, behavior })
    return
  }
  // A card brings its whole row, title included, not just itself with the title under the bar.
  const row = scroller ? rowOf(el) : null
  if (row) {
    const s = row.getBoundingClientRect()
    if (s.height <= viewH - top - 16) {
      const by = s.top < top + 8 || s.bottom > viewH - 8 ? s.top - top - 16 : 0
      if (Math.abs(by) > 1) window.scrollBy({ top: by * k, behavior })
      return
    }
  }
  let dy = 0
  if (r.top < top + margin) {
    dy = (r.top - top - margin) * k
  } else if (r.bottom > viewH - margin && r.height < viewH - top - 2 * margin) {
    dy = (r.bottom - viewH + margin) * k
  } else if (r.bottom > viewH) {
    dy = (r.top - top - margin) * k
  }
  if (Math.abs(dy) > 1) {
    window.scrollBy({ top: dy, behavior })
  }
}

/** True when `candidate` actually lies in `dir` relative to `from`. */
function isInDirection(from: HTMLElement, candidate: HTMLElement, dir: Dir): boolean {
  const a = rectOf(from)
  const b = rectOf(candidate)
  const ax = a.left + a.width / 2
  const ay = a.top + a.height / 2
  const bx = b.left + b.width / 2
  const by = b.top + b.height / 2
  switch (dir) {
    case 'right': return bx > ax + 1
    case 'left': return bx < ax - 1
    case 'down': return by > ay + 1
    case 'up': return by < ay - 1
  }
}

function dirFor(e: KeyboardEvent): Dir | null {
  switch (e.key) {
    case 'ArrowUp': return 'up'
    case 'ArrowDown': return 'down'
    case 'ArrowLeft': return 'left'
    case 'ArrowRight': return 'right'
  }
  // Android / Fire TV WebViews often report D-pad via keyCode, not e.key.
  // 19–22 = DPAD_UP/DOWN/LEFT/RIGHT; 37–40 = classic arrow keyCodes.
  // Not on webOS: there 19 is the remote's Pause button, and pressing Pause
  // used to yank focus up a row.
  if (!__WEBOS__) {
    switch (e.keyCode) {
      case 19: return 'up'
      case 20: return 'down'
      case 21: return 'left'
      case 22: return 'right'
    }
  }
  switch (e.keyCode) {
    case 38: return 'up'
    case 40: return 'down'
    case 37: return 'left'
    case 39: return 'right'
  }
  return null
}

let lastNavAt = 0

// Whether the arrow is being held: set by a press, cleared when it's let go.
let held = false
/** A held arrow's press that waited longer than this behind slow work is dropped. */
const STALE_MS = 140

/**
 * Holding an arrow queues presses faster than a TV can draw them. Working through the queue kept
 * the selection running on after the button was let go, so a held key's late presses are skipped.
 * Separate taps always count, however late.
 */
function staleRepeat(e: KeyboardEvent): boolean {
  const repeat = e.repeat || held
  held = true
  return repeat && e.timeStamp > 0 && performance.now() - e.timeStamp > STALE_MS
}

/** The open modal on top (the last one in the page, which renders above the others), if any. */
export function topModal(): HTMLElement | null {
  const all = [...document.querySelectorAll<HTMLElement>('[aria-modal="true"]')].filter(isVisible)
  return all[all.length - 1] ?? null
}

// What had focus when the D-pad first went into a dialog, so focus can go back there when it
// closes (dialogs that manage their own focus do this too; this covers the ones that don't).
let modalOpener: { el: HTMLElement; route: string } | null = null

/**
 * A dialog is open but focus is still on the page behind it (a dialog that doesn't move focus
 * itself): the D-pad and A go into the dialog first, to its marked action or first control,
 * never to the page underneath. True if focus moved.
 */
export function focusIntoModal(): boolean {
  const modal = topModal()
  const active = document.activeElement as HTMLElement | null
  if (!modal || (active && modal.contains(active))) return false
  // Straight from the dialog (the TV's cached candidate list can predate it).
  const inside = [...modal.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(isVisible)
  const target = modal.querySelector<HTMLElement>('[data-autofocus]') ?? inside[0] ?? null
  if (!target) return false
  if (active && active !== document.body && !modalOpener) modalOpener = { el: active, route: route() }
  target.focus({ preventScroll: true })
  target.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'auto' })
  rememberFocus(target)
  return true
}

/** After a dialog closed and dropped focus: the control that had it before, if it's still here. */
function backToOpener(els: HTMLElement[]): HTMLElement | null {
  const o = modalOpener
  if (!o || topModal()) return null
  modalOpener = null
  return o.route === route() && o.el.isConnected && els.includes(o.el) ? o.el : null
}

function onKeyDown(e: KeyboardEvent) {
  beginPress()
  try {
    navigate(e)
  } finally {
    endPress()
  }
}

// Rects read after this press focuses or scrolls (keepClear, rememberFocus) are read fresh:
// they call getBoundingClientRect directly, not rectOf.
function navigate(e: KeyboardEvent) {
  if (e.altKey || e.ctrlKey || e.metaKey) return
  const dir = dirFor(e)
  if (!dir) return
  // The full-bleed player owns the arrow keys (seek / focus its own controls).
  // On the TV build the route lives in the hash (HashRouter), so check both —
  // otherwise global nav fights the player's own D-pad focus handler.
  if (window.location.pathname.includes('/play/') || window.location.hash.includes('/play/')) return

  enterSpatialMode()

  // Cap held-key repeat on lean-back devices so focus keeps pace with paint.
  const leanBack = __WEBOS__ || document.documentElement.dataset.navMode === 'spatial'
  if (leanBack) {
    const now = performance.now()
    if (staleRepeat(e) || now - lastNavAt < 50) {
      e.preventDefault()
      return
    }
    lastNavAt = now
  }

  const active = document.activeElement as HTMLElement | null
  const tag = active?.tagName
  const isTextField = tag === 'INPUT' || tag === 'TEXTAREA' || (active?.isContentEditable ?? false)
  // In a text field, left/right move the caret; up/down may escape the field.
  if (isTextField && (dir === 'left' || dir === 'right')) return

  // A dialog is open over the page: go into it first.
  if (focusIntoModal()) {
    e.preventDefault()
    enterSpatialMode()
    return
  }

  const els = candidates()
  if (els.length === 0) return

  let next: HTMLElement | null
  const from = active && active !== document.body && els.includes(active) ? active : null
  const opener = from ? null : backToOpener(els)
  if (opener) {
    next = opener
  } else if (!from) {
    // Focus was dropped (a row re-rendered under it): carry on from where it
    // was. Nothing focused yet: start in the page content (its primary action
    // if it marks one), not on the navbar logo that happens to be first.
    const main = document.querySelector('main')
    const primary = main?.querySelector<HTMLElement>('[data-autofocus]')
    next =
      nearLastFocus(els) ??
      (primary && els.includes(primary) ? primary : null) ??
      els.find((el) => main?.contains(el)) ??
      els[0]
  } else if (
    lastMove &&
    lastMove.to === from &&
    lastMove.dir === OPPOSITE[dir] &&
    els.includes(lastMove.from) &&
    isInDirection(from, lastMove.from, dir)
  ) {
    next = lastMove.from
  } else {
    next = pick(from, dir, els)
    // In virtualized thumbnail grids, newly mounted rows may not be in the cached
    // candidate list yet: refresh once before falling back to a blind page scroll.
    if (!next && lastCandidatesFromCache) {
      const fresh = candidates(true)
      next = pick(from, dir, fresh)
    }
    if (next) next = preferSelectedTab(next, from)
  }

  if (!next) {
    // No focusable target this way. For up/down, gently nudge-scroll so off-screen
    // virtualized rows mount and become reachable on the next press without a huge jump.
    // Not under an open menu or dialog, or from the bar: the page behind stays put.
    if ((dir === 'up' || dir === 'down') && !from?.closest('header, [role="menu"], [role="listbox"], [role="dialog"], [aria-modal="true"]')) {
      window.scrollBy({ top: (dir === 'down' ? 1 : -1) * window.innerHeight * 0.38, behavior: scrollBehavior() })
      invalidateNavCache()
    }
    // The browser's own arrow scrolling would move the page under the menu.
    if (dir === 'up' || dir === 'down') e.preventDefault()
    return
  }

  e.preventDefault()
  next.focus({ preventScroll: true })
  scrollIntoComfort(next)
  lastMove = from ? { from, to: next, dir } : null
  rememberFocus(next)
  // Physical depth: CSS leans the newly focused card toward the direction of travel.
  document.documentElement.dataset.navDir = dir
  playNav(next)
}

// During jumpRow: each node's scroller, so cards in the same row share one walk up the tree
// (it read getComputedStyle on every ancestor of every card, once per card and again per row).
let scrollerMemo: WeakMap<HTMLElement, HTMLElement | null> | null = null

/** The nearest horizontal scroller at or above `n` (stopping at <body> / <main>). */
function scrollerFrom(n: HTMLElement | null): HTMLElement | null {
  if (!n || n === document.body || n.tagName === 'MAIN') return null
  if (scrollerMemo?.has(n)) return scrollerMemo.get(n)!
  const ox = getComputedStyle(n).overflowX
  const found = ox === 'auto' || ox === 'scroll' ? n : scrollerFrom(n.parentElement)
  scrollerMemo?.set(n, found)
  return found
}

/** The horizontal scroller (a row of cards) an element sits in, if any. */
function scrollerOf(el: HTMLElement): HTMLElement | null {
  return scrollerFrom(el.parentElement)
}

/** A card's row: the section (title, "See all", cards) its scroller sits in, or the scroller itself. */
function rowOf(el: HTMLElement): HTMLElement | null {
  const scroller = scrollerOf(el)
  return scroller ? ((scroller.closest('section') as HTMLElement | null) ?? scroller) : null
}

/** The row of what's focused: its card row, or the section it's the title or button of (when that section has a row of cards). */
function rowOfFocused(el: HTMLElement): HTMLElement | null {
  const row = rowOf(el)
  if (row) return row
  const section = el.closest('section') as HTMLElement | null
  if (!section) return null
  for (const n of section.querySelectorAll<HTMLElement>('div, ul, ol')) {
    const ox = getComputedStyle(n).overflowX
    if (ox === 'auto' || ox === 'scroll') return section
  }
  return null
}

/** The candidate in `pool` nearest the x position `cx`, preferring what's on screen. */
function nearestX(pool: HTMLElement[], cx: number): HTMLElement {
  const viewW = viewWidth()
  const onScreen = pool.filter((el) => {
    const r = rectOf(el)
    return r.right > 0 && r.left < viewW
  })
  let next = (onScreen.length ? onScreen : pool)[0]
  let nd = Infinity
  for (const el of onScreen.length ? onScreen : pool) {
    const r = rectOf(el)
    const d = Math.abs(r.left + r.width / 2 - cx)
    if (d < nd) {
      nd = d
      next = el
    }
  }
  return next
}

/**
 * Controller triggers. In rows of cards: the previous or next row, past its
 * title and "See all", onto the card nearest where you were. In a grid (one
 * section, no rows of cards): about a screen at a time. Rows further down mount
 * as they come near, so with none rendered yet it scrolls on and the next press lands.
 */
export function jumpRow(dir: 'up' | 'down') {
  beginPress()
  scrollerMemo = new WeakMap()
  try {
    jump(dir)
  } finally {
    scrollerMemo = null
    endPress()
  }
}

function jump(dir: 'up' | 'down') {
  enterSpatialMode()
  const els = candidates().filter((el) => !el.closest('header'))
  if (!els.length) return
  const active = document.activeElement as HTMLElement | null
  const from = active && active !== document.body && els.includes(active) ? active : nearLastFocus(els) ?? els[0]
  const fr = rectOf(from)
  const cx = fr.left + fr.width / 2
  const viewH = viewHeight()
  let next: HTMLElement | null = null
  const curRow = rowOfFocused(from)
  if (curRow) {
    // Rows of cards: the nearest other row that way, and only its cards.
    const cur = rectOf(curRow)
    const rows = new Map<HTMLElement, HTMLElement[]>()
    for (const el of els) {
      const row = rowOf(el)
      if (!row || row === curRow || !scrollerOf(el)) continue
      const r = rectOf(row)
      if (dir === 'down' ? r.top < cur.bottom - 4 : r.bottom > cur.top + 4) continue
      const list = rows.get(row) ?? []
      list.push(el)
      rows.set(row, list)
    }
    let best: HTMLElement[] | null = null
    let edge = dir === 'down' ? Infinity : -Infinity
    for (const [row, list] of rows) {
      const r = rectOf(row)
      if (dir === 'down' ? r.top < edge : r.bottom > edge) {
        edge = dir === 'down' ? r.top : r.bottom
        best = list
      }
    }
    if (best) next = nearestX(best, cx)
  } else {
    // A grid: the line about a screen away (or the last one that way).
    const reach = viewH * 0.8
    const way = els.filter((el) => {
      const r = rectOf(el)
      return dir === 'down' ? r.top > fr.bottom - 4 : r.bottom < fr.top + 4
    })
    if (way.length) {
      const target = dir === 'down' ? fr.top + reach : fr.top - reach
      let lineTop = rectOf(way[0]).top
      let ld = Infinity
      for (const el of way) {
        const t = rectOf(el).top
        const d = Math.abs(t - target)
        if (d < ld) {
          ld = d
          lineTop = t
        }
      }
      next = nearestX(way.filter((el) => Math.abs(rectOf(el).top - lineTop) < 8), cx)
    }
  }
  if (!next) {
    window.scrollBy({ top: (dir === 'down' ? 1 : -1) * window.innerHeight * 0.55, behavior: scrollBehavior() })
    invalidateNavCache()
    return
  }
  next.focus({ preventScroll: true })
  scrollIntoComfort(next)
  lastMove = null
  rememberFocus(next)
  document.documentElement.dataset.navDir = dir
  playNav(next)
}

/**
 * Back, deep in a long page (TV): up to its start first, as TV apps do, instead of leaving from
 * forty rows down. True if it moved. The next Back leaves.
 */
export function backToTop(): boolean {
  if (window.scrollY < window.innerHeight * 1.2) return false
  window.scrollTo({ top: 0, behavior: 'auto' })
  invalidateNavCache()
  lastMove = null
  let tries = 0
  const land = () => {
    // The first rows may have to mount again.
    const el = document.querySelector<HTMLElement>('main [data-autofocus]')
    if (el && isVisible(el)) {
      el.focus({ preventScroll: true })
      window.scrollTo({ top: 0, behavior: 'auto' })
    } else if (++tries < 20) window.setTimeout(land, 50)
  }
  land()
  return true
}

/** What identifies a focusable across re-renders: its focus key, link, or label. */
function sameThing(el: Element): string | null {
  const esc = (s: string) => (typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(s) : s.replace(/"/g, '\\"'))
  const fk = el.getAttribute('data-focus-key')
  if (fk) return `[data-focus-key="${esc(fk)}"]`
  const href = el.getAttribute('href')
  if (href) return `${el.tagName.toLowerCase()}[href="${esc(href)}"]`
  const label = el.getAttribute('aria-label')
  if (label) return `${el.tagName.toLowerCase()}[aria-label="${esc(label)}"]`
  return null
}

/**
 * A row that re-renders replaces the focused card with a new one. With a mouse
 * that's invisible; with a remote or controller the selection just vanished
 * (going Back to Home, or when the Now row refreshed). Move focus to the
 * replacement: the same link or label, nearest where the old one was.
 */
function keepFocusThroughRerenders(e: FocusEvent) {
  const old = e.target
  if (!(old instanceof HTMLElement) || e.relatedTarget || document.documentElement.dataset.navMode !== 'spatial') return
  const sel = sameThing(old)
  if (!sel) return
  const r = old.getBoundingClientRect()
  const at = { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  // After React has finished swapping the nodes.
  window.setTimeout(() => {
    if (old.isConnected || (document.activeElement && document.activeElement !== document.body)) return
    let best: HTMLElement | null = null
    let bestD = Infinity
    for (const el of document.querySelectorAll<HTMLElement>(sel)) {
      if (!isVisible(el)) continue
      const b = el.getBoundingClientRect()
      const d = Math.hypot(b.left + b.width / 2 - at.x, b.top + b.height / 2 - at.y)
      if (d < bestD) {
        bestD = d
        best = el
      }
    }
    if (best) {
      best.focus({ preventScroll: true })
      rememberFocus(best)
    }
  }, 0)
}

/** Enable global D-pad/arrow-key spatial navigation for the app. */
export function useSpatialNavigation() {
  useEffect(() => {
    const opts: AddEventListenerOptions = { capture: true }
    const scrollOpts: AddEventListenerOptions = { capture: true, passive: true }
    const onScroll = () => invalidateAfterScroll()
    const onResize = () => {
      invalidateScreen()
      invalidateNavCache()
    }
    // Pointer / programmatic focus counts too (Magic Remote clicks, routeMemory).
    const onFocusIn = (e: FocusEvent) => {
      if (e.target instanceof HTMLElement && e.target !== document.body) rememberFocus(e.target)
    }
    const onKeyUp = () => {
      held = false
    }
    window.addEventListener('keydown', onKeyDown, opts)
    window.addEventListener('keyup', onKeyUp, opts)
    window.addEventListener('focusin', onFocusIn, opts)
    window.addEventListener('focusout', keepFocusThroughRerenders, opts)
    // Any scroll (window or a horizontal row) can mount/unmount virtualized
    // cards — a stale cached candidate list is what made held-key nav skip them.
    window.addEventListener('scroll', onScroll, scrollOpts)
    window.addEventListener('resize', onResize)
    // Landing focus on each page (TV) is handled by lib/routeMemory.
    return () => {
      window.removeEventListener('keydown', onKeyDown, opts)
      window.removeEventListener('keyup', onKeyUp, opts)
      window.removeEventListener('focusin', onFocusIn, opts)
      window.removeEventListener('focusout', keepFocusThroughRerenders, opts)
      window.removeEventListener('scroll', onScroll, scrollOpts)
      window.removeEventListener('resize', onResize)
      window.clearTimeout(scrollSettle)
    }
  }, [])
}
