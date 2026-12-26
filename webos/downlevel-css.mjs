// Down-levels the Tailwind v4 stylesheet for LG TV Chromium (webOS ships 53–108
// depending on generation; none of them speak Tailwind v4's modern CSS).
//
// What breaks on TVs and what we do about it:
//   @layer …{}        Chromium <99 drops the whole block — and Tailwind wraps
//                     EVERYTHING in layers, so the app renders completely
//                     unstyled. → unwrap all layer blocks in place (source
//                     order already matches the cascade we want).
//   @property         Chromium <85 ignores registrations, so composed vars
//                     (--tw-translate-*, shadows, rings…) are undefined and the
//                     properties using them get dropped. Tailwind's own
//                     fallback block is @supports-gated to Safari/Firefox
//                     only. → emit an unconditional universal rule with every
//                     initial-value.
//   oklch(…)          Chromium <111. All 9 uses are inside --color-* variable
//                     values, which no auto-tool rewrites (var values are
//                     opaque). → convert to rgb() ourselves.
//   in oklab          Gradient interpolation hints (Chromium <111) make the
//                     whole gradient invalid at computed-value time. → strip
//                     from --tw-gradient-position values. (color-mix() keeps
//                     its hint — those declarations are @supports-guarded and
//                     Tailwind emits rgba() fallbacks before them.)
//   :focus-visible    Chromium <86 drops the rule — which would make D-pad
//                     focus invisible on the TV, the one place it matters
//                     most. → rewrite to :focus.
//   inset:/logical    Chromium <87. → lightningcss lowers these (and anything
//                     else it knows) with a chrome-53 target, and re-parsing
//                     the whole sheet doubles as validation of our surgery.
//
// Also handled further down: :is()/:where() group-variant selectors (<88),
// flex gap (<84, via sibling-margin fallbacks — inline `gap` styles aren't
// covered, so layout code uses grid there; gap-y-* on wrapping rows too) and
// aspect-ratio (<88, every aspect-[w/h] in the sheet).
import { transform } from 'lightningcss'

function oklchToRgb(args) {
  // "62.3% .214 259.815" or "62.3% .214 259.815/50%"
  const [color, alphaRaw] = args.split('/')
  const parts = color.trim().split(/\s+/)
  if (parts.length < 3) return null
  const L = parts[0].endsWith('%') ? parseFloat(parts[0]) / 100 : parseFloat(parts[0])
  const C = parseFloat(parts[1])
  const H = (parseFloat(parts[2]) * Math.PI) / 180
  if ([L, C, H].some(Number.isNaN)) return null
  // OKLCh -> OKLab -> LMS -> linear sRGB (standard Björn Ottosson matrices)
  const a = C * Math.cos(H)
  const b = C * Math.sin(H)
  const l = (L + 0.3963377774 * a + 0.2158037573 * b) ** 3
  const m = (L - 0.1055613458 * a - 0.0638541728 * b) ** 3
  const s = (L - 0.0894841775 * a - 1.291485548 * b) ** 3
  const lin = [
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s,
  ]
  const chan = (x) => {
    x = Math.min(1, Math.max(0, x)) // clamp = crude gamut map, fine for theme colors
    const g = x <= 0.0031308 ? 12.92 * x : 1.055 * x ** (1 / 2.4) - 0.055
    return Math.round(g * 255)
  }
  const [r, g, bb] = lin.map(chan)
  let alpha = 1
  if (alphaRaw !== undefined) {
    alpha = alphaRaw.trim().endsWith('%') ? parseFloat(alphaRaw) / 100 : parseFloat(alphaRaw)
    if (Number.isNaN(alpha)) alpha = 1
  }
  return alpha >= 1 ? `rgb(${r},${g},${bb})` : `rgba(${r},${g},${bb},${alpha})`
}

/** Splits on top-level commas (not inside parentheses or brackets). */
function splitTop(list) {
  const out = []
  let depth = 0
  let start = 0
  for (let i = 0; i < list.length; i++) {
    const c = list[i]
    if (c === '(' || c === '[') depth++
    else if (c === ')' || c === ']') depth--
    else if (c === ',' && depth === 0) {
      out.push(list.slice(start, i))
      start = i + 1
    }
  }
  out.push(list.slice(start))
  return out.map((x) => x.trim()).filter(Boolean)
}

/** One selector with :where(…) → the plain selectors it stands for. */
function expandSelector(sel) {
  const at = sel.indexOf(':where(')
  if (at === -1) return [sel]
  let depth = 0
  let end = -1
  for (let i = at + 6; i < sel.length; i++) {
    if (sel[i] === '(') depth++
    else if (sel[i] === ')') {
      depth--
      if (depth === 0) { end = i; break }
    }
  }
  if (end === -1) return [sel]
  const before = sel.slice(0, at)
  const after = sel.slice(end + 1)
  const out = []
  for (const alt of splitTop(sel.slice(at + 7, end))) for (const rest of expandSelector(after)) out.push(...expandSelector(before + alt + rest))
  return out
}

/** :where(…) out of every rule's selector list (at-rule preludes and declarations untouched). */
export function expandWhere(css) {
  return css.replace(/(^|[{};])([^{};@]*:where\([^{};]*)\{/g, (_, pre, prelude) => {
    const sels = splitTop(prelude).flatMap(expandSelector)
    return `${pre}${[...new Set(sels)].join(',')}{`
  })
}

// Group states Chromium 68 can match (attribute selectors like [open], and these pseudo-classes).
const TV_STATES = /^(?:\[[^\]]+\]|:(?:hover|focus|focus-within|active|checked|disabled|enabled|empty|first-child|last-child|only-child|target|required|invalid|valid|read-only|indeterminate))$/

/** `.x:is(:where(.group):is(a,b,c) *)` → `.group<a> .x,.group<b> .x` for the states the TV knows. */
export function expandGroupStates(css) {
  return css.replace(
    /(?<=^|[{};,])(\.(?:\\.|[\w-])+):is\(:where\((\.group(?:\\\/[\w-]+)?)\):is\(([^()]*)\) \*\)(?=[,{])/g,
    (whole, cls, group, states) => {
      const ok = splitTop(states).filter((s) => TV_STATES.test(s))
      return ok.length ? ok.map((s) => `${group}${s} ${cls}`).join(',') : whole
    },
  )
}

/** space-y rules (already :where()-expanded) that skip a child with its own top/bottom margin class,
 *  as zero-specificity :where() did: the top margin skips mt-/my- children, the bottom margin mb-/my-. */
export function spaceYYieldsToChildMargins(css) {
  return css.replace(/(?<=^|[{};])([^{};@]*\.(?:\\.|[\w-])*space-y-[^{};@]*)\{([^{}]*)\}/g, (whole, prelude, body) => {
    const sels = splitTop(prelude)
    if (!sels.every((s) => /^\.(?:\\.|[\w-])*space-y-(?:\\.|[\w-])+>:not\(:last-child\)$/.test(s))) return whole
    const decls = body.split(';').filter(Boolean)
    const top = decls.filter((d) => d.startsWith('margin-top:'))
    const bottom = decls.filter((d) => d.startsWith('margin-bottom:'))
    // The --tw-space-y-reverse:0 reset goes: the universal @property fallback already sets it.
    const rest = decls.filter((d) => !d.startsWith('margin-top:') && !d.startsWith('margin-bottom:') && !d.startsWith('--tw-space-y-reverse:'))
    const rule = (not, ds) => (ds.length ? `${sels.map((s) => `${s}${not}`).join(',')}{${ds.join(';')}}` : '')
    return (
      rule('', rest) +
      rule(':not([class*="mt-"]):not([class*="my-"])', top) +
      rule(':not([class*="mb-"]):not([class*="my-"])', bottom)
    )
  })
}

// One inlined font file in a src: list: url(data:font/woff;base64,…) format("woff").
const WOFF_SRC = String.raw`url\(\s*["']?data:font\/woff;base64,[^)"']*["']?\s*\)\s*format\(\s*["']?woff["']?\s*\)`

/**
 * Every webOS TV reads woff2 (Chromium 36+), so a @font-face that inlines both a woff2 and a
 * woff copy carries the woff one as dead weight (a few hundred kB of base64 in app.css, parsed
 * on every launch). Drop the woff entries wherever a woff2 one sits in the same @font-face.
 */
export function dropWoffFallbacks(css) {
  return css.replace(/@font-face\s*\{[^}]*\}/g, (block) => {
    if (!/data:font\/woff2|format\(\s*["']?woff2["']?\s*\)/.test(block)) return block
    return block
      .replace(new RegExp(`\\s*,\\s*${WOFF_SRC}`, 'g'), '')
      .replace(new RegExp(`${WOFF_SRC}\\s*,\\s*`, 'g'), '')
  })
}

/** A box shorthand's 1–4 values as [top, right, bottom, left] (spaces inside calc()/var() don't split). */
function boxValues(value) {
  const v = []
  let depth = 0
  let word = ''
  for (const c of value.trim()) {
    if (c === '(') depth++
    else if (c === ')') depth--
    if (/\s/.test(c) && depth === 0) {
      if (word) v.push(word)
      word = ''
    } else word += c
  }
  if (word) v.push(word)
  return [v[0], v[1] ?? v[0], v[2] ?? v[0], v[3] ?? v[1] ?? v[0]]
}

/**
 * env() arrived in Chromium 69, one version after the LG CX: a declaration using it is dropped
 * whole there. The app pads every page with calc(4rem + env(safe-area-inset-top)), so without
 * this each page starts underneath the nav bar. A TV has no notch: its insets are 0. What's left
 * of max(1rem, 0px) is its other side (max() is Chromium 79+).
 */
export function dropSafeAreas(css) {
  return css
    .replace(/env\(\s*safe-area-inset-[a-z]+\s*(?:,[^()]*)?\)/g, '0px')
    .replace(/([:\s,(])max\(\s*([^(),]+)\s*,\s*0px\s*\)/g, '$1$2')
    .replace(/([:\s,(])max\(\s*0px\s*,\s*([^(),]+)\s*\)/g, '$1$2')
}

/**
 * Tailwind composes filters and digit styles from `var(--tw-x,)`; an empty fallback is a syntax
 * error before Chromium 84, so the whole declaration goes. Keep the parts that change how
 * something reads (dark logos turned white, dimmed art, digits of one width). Blurs and drop
 * shadows stay off on purpose: they're what a TV can't draw while it scrolls.
 */
export function lowerEmptyFallbacks(css) {
  return css.replace(/(?<=^|[{}])([^{}]*)\{([^{}]*var\(--tw-[\w-]+,\)[^{}]*)\}/g, (whole, sel, body) => {
    const out = body
      .replace(/(^|;)font-variant-numeric:[^;]*/g, (m, pre) => (sel.includes('tabular-nums') ? `${pre}font-variant-numeric:tabular-nums` : m))
      .replace(/(^|;)filter:var\(--tw-blur,\)[^;]*/g, (m, pre) =>
        /brightness|invert|grayscale/.test(sel)
          ? `${pre}filter:var(--tw-brightness,brightness(1)) var(--tw-grayscale,grayscale(0)) var(--tw-invert,invert(0))`
          : m,
      )
    return `${sel}{${out}}`
  })
}

export function downlevelCss(css) {
  // 0. Inlined woff fonts next to their woff2 twins: never used on a TV.
  css = dropWoffFallbacks(css)

  // 0b. Safe-area insets, and utilities built from empty fallbacks.
  css = lowerEmptyFallbacks(dropSafeAreas(css))

  // 1. Drop `@layer a, b, c;` ordering statements.
  css = css.replace(/@layer[^{};]*;/g, '')

  // 2. Unwrap every `@layer name { … }` block (balanced-brace scan).
  for (;;) {
    const m = /@layer[^{};]*\{/.exec(css)
    if (!m) break
    const open = m.index + m[0].length - 1
    let depth = 0
    let close = -1
    for (let i = open; i < css.length; i++) {
      if (css[i] === '{') depth++
      else if (css[i] === '}') {
        depth--
        if (depth === 0) { close = i; break }
      }
    }
    if (close === -1) throw new Error('downlevel-css: unbalanced @layer block')
    css = css.slice(0, m.index) + css.slice(open + 1, close) + css.slice(close + 1)
  }

  // 3. @property registrations -> one universal fallback rule, then drop them.
  const fallbacks = []
  css = css.replace(/@property\s+(--[\w-]+)\s*\{([^}]*)\}/g, (_, name, body) => {
    const iv = /initial-value:\s*([^;]+)/.exec(body)
    if (iv) fallbacks.push(`${name}:${iv[1].trim()}`)
    return ''
  })
  if (fallbacks.length) {
    css = `*,:before,:after,::backdrop{${fallbacks.join(';')}}` + css
  }

  // 4. oklch() literals (theme variable values) -> rgb().
  css = css.replace(/oklch\(([^)]+)\)/g, (whole, args) => oklchToRgb(args) ?? whole)

  // 5. Gradient interpolation hints break the whole gradient on old engines.
  css = css.replace(/(--tw-gradient-position:[^;}]*?)\s+in\s+oklab/g, '$1')

  // 6. TV remotes drive :focus, not :focus-visible (unparseable there anyway).
  css = css.replace(/:focus-visible/g, ':focus')

  // 7. Logical properties (Chromium <87) — lightningcss won't lower them when
  //    the value is calc()/var(), and Tailwind v4 emits ALL of px-*/py-*/mx-*
  //    as padding-inline/padding-block/margin-inline. Dropped wholesale on the
  //    TV, this stripped the padding from every button/nav/page ("cramped,
  //    like regular text"), shrink-wrapped the fixed header (inset-x-0 →
  //    inset-inline), and de-positioned overlays (inset: shorthand). Expand
  //    them all to physical longhands (LTR — Finesse is English-only).
  const LOGICAL = [
    ['inset-inline-start', ['left']],
    ['inset-inline-end', ['right']],
    ['inset-block-start', ['top']],
    ['inset-block-end', ['bottom']],
    ['inset-inline', ['left', 'right']],
    ['inset-block', ['top', 'bottom']],
    ['padding-inline-start', ['padding-left']],
    ['padding-inline-end', ['padding-right']],
    ['padding-block-start', ['padding-top']],
    ['padding-block-end', ['padding-bottom']],
    ['padding-inline', ['padding-left', 'padding-right']],
    ['padding-block', ['padding-top', 'padding-bottom']],
    ['margin-inline-start', ['margin-left']],
    ['margin-inline-end', ['margin-right']],
    ['margin-block-start', ['margin-top']],
    ['margin-block-end', ['margin-bottom']],
    ['margin-inline', ['margin-left', 'margin-right']],
    ['margin-block', ['margin-top', 'margin-bottom']],
    ['border-inline-start-width', ['border-left-width']],
    ['border-inline-end-width', ['border-right-width']],
    ['border-inline-width', ['border-left-width', 'border-right-width']],
    ['border-inline-style', ['border-left-style', 'border-right-style']],
    ['border-block-width', ['border-top-width', 'border-bottom-width']],
    ['border-block-style', ['border-top-style', 'border-bottom-style']],
  ]
  for (const [prop, physical] of LOGICAL) {
    css = css.replace(new RegExp(`([{;])${prop}:([^;}]+)`, 'g'), (_, pre, val) =>
      pre + physical.map((p) => `${p}:${val}`).join(';'))
  }
  css = css.replace(/([{;])inset:([^;}]+)/g, (_, pre, val) => {
    const important = /\s*!important$/.test(val) ? '!important' : ''
    const [t, r, b, l] = boxValues(val.replace(/\s*!important$/, ''))
    return `${pre}top:${t}${important};right:${r}${important};bottom:${b}${important};left:${l}${important}`
  })

  // 8. Tailwind group-variant selectors use :is(:where(.group)…) — unparseable
  //    on Chromium <88, which silently killed the D-pad focus ring on cards.
  //    Rewrite `.group-X\:util:is(:where(.group):state *)` → `.group:state .group-X\:util`.
  //    Named groups too (`group-hover/cast:` → `:where(.group\/cast)`) — those
  //    were slipping through, so every named-group hover/focus rule (cast
  //    rings, row "See all", seek thumb…) was silently dropped on the TV.
  //    (Specificity rises slightly; acceptable on the TV-only sheet.)
  css = css.replace(
    /(\.(?:\\.|[\w-])+):is\(:where\((\.group(?:\\\/[\w-]+)?)\)(:[\w-]+) \*\)/g,
    '$2$3 $1',
  )
  //    Variants whose state is itself a list (group-open: `:is([open],:popover-open,:open)`)
  //    → one plain selector per state the TV understands; the rest are dropped, since one
  //    unknown pseudo-class in a selector list kills the whole rule there.
  css = expandGroupStates(css)

  // 8b. Every other :where(…) (Chromium <88 drops the whole rule): Tailwind's
  //     space-y-*/divide-* (so stacked cards lost their spacing on the TV), the
  //     preflight resets, and the app's own focus rules. Expand each :where(a,b)
  //     into plain selectors (`x:where(a,b) y` → `xa y, xb y`). Specificity rises
  //     from zero to the plain selector's; the rules that would then beat a
  //     component's own classes are written so they don't apply there
  //     (index.css: the focus corners skip [class*=rounded]).
  css = expandWhere(css)

  // 8c. Expanding space-y's :where() raised its specificity above a child's own margin
  //     classes, so a child's mt-*/mb-* inside a space-y stack was overridden on the TV.
  css = spaceYYieldsToChildMargins(css)

  // 9. Flex `gap` does nothing on Chromium <84 (property parses — grid-era —
  //    but flex layout ignores it), which squishes every toolbar/row together.
  //    For each gap utility in the sheet, emit sibling-margin fallbacks scoped
  //    to flex containers (grid containers keep native gap, which works).
  //    Responsive variants are emitted in source order, so later (larger
  //    breakpoint) rules still win; the TV is a fixed 1920×1080 viewport.
  //    Containers may declare their display via responsive variants (the nav is
  //    `hidden md:flex gap-1`) — cover those too; the TV viewport is a fixed
  //    1920px, so sm/md/lg/xl variants are always active there.
  const ROW_DISPLAYS = ['.flex', '.inline-flex', '.sm\\:flex', '.md\\:flex', '.lg\\:flex', '.xl\\:flex', '.md\\:inline-flex']
  // A phone's column that is a row (or a grid, which has real gaps) on wider screens is one on the
  // TV too: `flex-col sm:flex-row` got the column's margins, which hung a title's buttons below Play.
  const ROW_ON_TV = ':not([class*=":flex-row"])'
  const GRID_ON_TV = ':not([class*=":grid"])'
  const COL_DISPLAYS = ['.flex-col', '.sm\\:flex-col', '.md\\:flex-col', '.lg\\:flex-col'].map((d) => `${d}${ROW_ON_TV}${GRID_ON_TV}`)
  const gapRules = []
  for (const m of css.matchAll(/\.((?:\\.|[\w-])+)\{(gap|column-gap|row-gap):([^};]+)\}/g)) {
    const [, name, prop, value] = m
    if (!/gap/.test(name)) continue
    if (prop === 'gap' || prop === 'column-gap') {
      gapRules.push(ROW_DISPLAYS.map((d) => `${d}${GRID_ON_TV}.${name}>*+*`).join(',') + `{margin-left:${value}}`)
    }
    if (prop === 'gap' || prop === 'row-gap') {
      gapRules.push(COL_DISPLAYS.map((d) => `${d}.${name}>*+*`).join(',') + `{margin-left:0;margin-top:${value}}`)
    }
    // gap-y-* on a row that wraps: every item steps down by the gap and the row pulls back
    // up by the same, so wrapped lines are spaced and the first line stays put. Whoever has
    // its own top margin class keeps it (the row doesn't pull up then).
    if (prop === 'row-gap') {
      const own = ':not([class*="mt-"]):not([class*="my-"])'
      gapRules.push(`.flex-wrap.${name}${own}{margin-top:calc(${value} * -1)}.flex-wrap.${name}>*${own}{margin-top:${value}}`)
    }
  }
  css += gapRules.join('')

  // 10. aspect-ratio (Chromium <88) — poster/thumb boxes collapse without it,
  //     making every thumbnail its image's natural size. Padding-top boxes +
  //     absolute-fill for the media children restore fixed shapes. Overlay
  //     badges/progress bars carry their own `absolute` classes and are
  //     unaffected by the >img rule.
  const aspects = [
    ['.aspect-video', '56.25%'],
    ['.aspect-square', '100%'],
  ]
  // Arbitrary ratios (aspect-[2/3] posters, aspect-[3/4] game covers…): whichever are in the sheet.
  for (const m of css.matchAll(/\.aspect-\\\[(\d+(?:\.\d+)?)\\\/(\d+(?:\.\d+)?)\\\]\{/g)) {
    const [, w, h] = m
    if (+w > 0 && !aspects.some(([sel]) => sel === `.aspect-\\[${w}\\/${h}\\]`)) aspects.push([`.aspect-\\[${w}\\/${h}\\]`, `${+((+h / +w) * 100).toFixed(4)}%`])
  }
  for (const [sel, pad] of aspects) {
    if (!css.includes(sel + '{')) continue
    // Ratio comes from a ::before padder: padding-top % on the element itself
    // resolves against the PARENT's width (episode thumbs in a full-width row
    // blew up to ~950px tall); on a ::before it resolves against the element.
    css +=
      `${sel}{position:relative}` +
      `${sel}:before{content:"";display:block;padding-top:${pad}}` +
      `${sel}>img,${sel}>.w-full{position:absolute;top:0;left:0;width:100%;height:100%}`
  }

  // 10b. Individual transform properties (translate:/scale:/rotate:, Chromium
  //      104+) — Tailwind v4 emits them for every translate-*/scale-*/rotate-*
  //      utility, so on the TV centring (-translate-x-1/2) did nothing (the A–Z
  //      rail hung off the bottom, toasts sat right of centre) and switch knobs
  //      never slid. Lower each to one composed `transform` built from the
  //      same --tw-* variables, so combined utilities still compose. Scale
  //      variables are percentages in v4; scale() on old engines takes numbers.
  const COMPOSED =
    'transform:translate(var(--tw-translate-x,0),var(--tw-translate-y,0)) rotate(var(--tw-rotate,0deg)) scale(var(--tw-scale-x,1),var(--tw-scale-y,1))'
  css = css
    .replace(/--tw-scale-([xyz]):(-?[\d.]+)%/g, (_, axis, n) => `--tw-scale-${axis}:${+(parseFloat(n) / 100).toFixed(4)}`)
    .replace(/translate:var\(--tw-translate-x\) var\(--tw-translate-y\)/g, COMPOSED)
    .replace(/([;{])scale:var\(--tw-scale-x\) var\(--tw-scale-y\)/g, `$1${COMPOSED}`)
    .replace(/([;{])scale:(-?[\d.]+)(?=[;}])/g, (_, pre, n) => `${pre}--tw-scale-x:${n};--tw-scale-y:${n};${COMPOSED}`)
    .replace(/([;{])rotate:(-?[\d.]+deg)(?=[;}])/g, (_, pre, a) => `${pre}--tw-rotate:${a};${COMPOSED}`)

  // 11. Perf: TV SoCs choke on Finesse's ambient effects — the .aurora layers
  //     are three full-screen blur(90px) surfaces with infinite transform
  //     animations, heroes run continuous Ken Burns zooms, and the nav bar
  //     backdrop-blurs everything under it. Kill them all on TV; keep the
  //     translucent tints (cheap) so the look stays close.
  css +=
    // Ambience stays, cost goes: the aurora's radial gradients are already soft —
    // it was the live blur(90px) + infinite transform animations that hurt.
    '.aurora>div{filter:none!important;animation:none!important;will-change:auto!important}' +
    '.kenburns,.slowzoom,.ambient-breathe,.shimmer{animation:none!important}' +
    '.reveal{opacity:1!important;transform:none!important;transition:none!important}' +
    // Card focus/hover gets a composited pop (transform only = cheap).
    '.tilt{transition:transform .12s ease-out!important;will-change:auto!important}' +
    '.tilt-glare{display:none!important}' +
    '*{backdrop-filter:none!important;-webkit-backdrop-filter:none!important}' +
    '.blur-3xl{display:none!important}' +
    'html{scroll-behavior:auto!important}' +
    // Hide the flaky webOS system pointer everywhere — TvPointer draws our own,
    // so there's never a double cursor or a missing one.
    '*{cursor:none!important}' +
    // Strip heavy blurred shadows on unfocused cards for smooth scroll perf.
    // Use `contain:layout` (NOT `paint`) so the crisp outer focus box-shadow
    // around rounded posters isn't clipped at the card edges.
    '.tilt{box-shadow:none!important;contain:layout}' +
    '[class*="shadow-"]{box-shadow:none!important}' +
    // 12. Ten-foot clarity on Chromium 68–87 (webOS): CSS `outline` does NOT follow
    //     `border-radius` before Chromium 94 — it drew harsh square boxes around
    //     every rounded pill, circular button, and poster. A zero-blur double-ring
    //     `box-shadow` on the single focused element is cheap AND follows every
    //     border-radius cleanly.
    //     Card anchors (.group, group/*) NEVER get a ring themselves (outlining the
    //     anchor + .tilt drew two boxes: one around the poster and one around the
    //     title text). Hover rings only show when not in D-pad spatial mode so a
    //     parked Magic Remote pointer never draws a second cursor.
    'a:focus,button:focus,select:focus,input:focus,textarea:focus,[tabindex]:focus{outline:none!important}' +
    'a.group:focus,a.group:hover,a[class*="group/"]:focus,a[class*="group/"]:hover{outline:none!important;box-shadow:none!important}' +
    'a:focus:not(.group):not([class*="group/"]):not(.own-focus),button:focus:not(.own-focus):not(.os-tile),select:focus,input:focus:not(.search-field),textarea:focus,[tabindex]:focus:not(.own-focus):not(.group):not([class*="group/"]){box-shadow:0 0 0 2px #08090e,0 0 0 5px var(--color-accent-400,#7a8fd8)!important}' +
    'html:not([data-nav-mode="spatial"]) a:hover:not(.group):not([class*="group/"]):not(.own-focus),html:not([data-nav-mode="spatial"]) button:hover:not(.own-focus):not(.os-tile){box-shadow:0 0 0 2px #08090e,0 0 0 5px var(--color-accent-400,#7a8fd8)!important}' +
    // Links and buttons that are the card themselves (episodes, genres, libraries) have no poster
    // inside to ring: without this the remote's place was invisible on them.
    '.group[class*="rounded"]:focus:not(.own-focus),[class*="group/"][class*="rounded"]:focus:not(.own-focus),a.row-title:focus{box-shadow:0 0 0 2px #08090e,0 0 0 5px var(--color-accent-400,#7a8fd8)!important}' +
    'a.row-title:focus{border-radius:8px}' +
    '.group:focus .tilt,html:not([data-nav-mode="spatial"]) .group:hover .tilt{transform:scale(1.04);box-shadow:0 0 0 2px #08090e,0 0 0 5px var(--color-accent-400,#7a8fd8)!important}' +
    '.group\\/cast:focus>div,html:not([data-nav-mode="spatial"]) .group\\/cast:hover>div{transform:scale(1.05);box-shadow:0 0 0 2px #08090e,0 0 0 5px var(--color-accent-400,#7a8fd8)!important}'

  // 12. lightningcss lowers what it can (logical props, prefixes) and
  //    re-parses everything — our safety net against bad surgery above.
  const out = transform({
    filename: 'app.css',
    code: Buffer.from(css),
    minify: true,
    targets: { chrome: 53 << 16 },
    errorRecovery: true,
  })
  for (const w of out.warnings ?? []) {
    console.warn(`  downlevel-css warning: ${w.message}`)
  }
  return out.code.toString()
}
