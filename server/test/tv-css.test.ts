// The TV sheet (webos/downlevel-css.mjs): the LG CX runs Chromium 68, which drops any rule
// using :where() (Chromium 88+). Those rules are expanded into plain selectors, so the
// focus ring rules and Tailwind's space-y/divide spacing reach the TV. Also: aspect-ratio,
// flex gap and group-variant fallbacks.

import assert from 'node:assert/strict'
import { test } from 'node:test'

// A path in a variable: the module is plain JS (no types for the server's typecheck).
const MOD = '../../webos/downlevel-css.mjs'
const load = async () => (await import(MOD)) as { expandWhere: (css: string) => string; downlevelCss: (css: string) => string; expandGroupStates: (css: string) => string }

test(':where() lists become plain selectors, in place', async () => {
  const { expandWhere } = await load()
  assert.equal(expandWhere(':where(.space-y-2>:not(:last-child)){margin-top:8px}'), '.space-y-2>:not(:last-child){margin-top:8px}')
  assert.equal(expandWhere('abbr:where([title]){text-decoration:underline}'), 'abbr[title]{text-decoration:underline}')
  assert.equal(
    expandWhere('@media (min-width:40rem){html[x] :where(a:not(.g),button):not([class*="rounded"]):focus{border-radius:8px}}'),
    '@media (min-width:40rem){html[x] a:not(.g):not([class*="rounded"]):focus,html[x] button:not([class*="rounded"]):focus{border-radius:8px}}',
  )
  // Two in one selector: every combination.
  assert.equal(expandWhere(':where(a,b) :where(c,d){x:1}'), 'a c,a d,b c,b d{x:1}')
  // Rules without :where(), and declarations, are left alone.
  assert.equal(expandWhere('.a{background:url(x)}.b:focus{outline:0}'), '.a{background:url(x)}.b:focus{outline:0}')
})

test('the whole TV sheet: no :where() left, the focus corners never land on rounded controls', async () => {
  const { downlevelCss } = await load()
  const src = `@layer base{:where(a,button):not([class*="rounded"]):focus-visible{border-radius:8px}}
@layer utilities{.rounded-full{border-radius:9999px}:where(.space-y-4>:not(:last-child)){margin-block-end:1rem}}`
  const out = downlevelCss(src)
  assert.doesNotMatch(out, /:where\(/)
  assert.match(out, /a:not\(\[class\*=rounded\]\):focus,button:not\(\[class\*=rounded\]\):focus\{border-radius:8px\}/)
  assert.match(out, /\.space-y-4>:not\(:last-child\):not\(\[class\*=mb-\]\):not\(\[class\*=my-\]\)\{margin-bottom:1rem\}/)
})

test('aspect-[w/h] boxes get a padding fallback, whatever the ratio', async () => {
  const { downlevelCss } = await load()
  const out = downlevelCss('@layer utilities{.aspect-\\[3\\/4\\]{aspect-ratio:3/4}.aspect-\\[2\\/3\\]{aspect-ratio:2/3}}')
  assert.match(out, /\.aspect-\\\[3\\\/4\\\]:before\{content:"";padding-top:133\.333%;display:block\}/)
  assert.match(out, /\.aspect-\\\[2\\\/3\\\]:before\{content:"";padding-top:150%;display:block\}/)
  assert.match(out, /\.aspect-\\\[3\\\/4\\\]>img,\.aspect-\\\[3\\\/4\\\]>\.w-full\{[^}]*position:absolute/)
})

test('gap-y-* spaces the lines of a wrapping flex row, and yields to an own top margin', async () => {
  const { downlevelCss } = await load()
  const out = downlevelCss('@layer utilities{.gap-y-2{row-gap:calc(var(--spacing) * 2)}}')
  assert.match(out, /\.flex-wrap\.gap-y-2:not\(\[class\*=mt-\]\):not\(\[class\*=my-\]\)\{margin-top:calc\(calc\(var\(--spacing\) \* 2\) \* -1\)\}/)
  assert.match(out, /\.flex-wrap\.gap-y-2>:not\(\[class\*=mt-\]\):not\(\[class\*=my-\]\)\{margin-top:calc\(var\(--spacing\) \* 2\)\}/)
  // Column stacks keep their sibling fallback.
  assert.match(out, /\.flex-col(?::not\([^)]*\))*\.gap-y-2>\*\+\*/)
})

test('group-open: survives as [open], without the states the TV can’t parse', async () => {
  const { downlevelCss, expandGroupStates } = await load()
  assert.equal(
    expandGroupStates('.group-open\\:rotate-180:is(:where(.group):is([open],:popover-open,:open) *){rotate:180deg}'),
    '.group[open] .group-open\\:rotate-180{rotate:180deg}',
  )
  // Nothing the TV knows: left alone.
  assert.equal(expandGroupStates('.x:is(:where(.group):is(:open) *){a:b}'), '.x:is(:where(.group):is(:open) *){a:b}')
  const out = downlevelCss('@layer utilities{.group-open\\:rotate-180:is(:where(.group):is([open],:popover-open,:open) *){rotate:180deg}}')
  assert.match(out, /(^|\})\.group\[open\] \.group-open\\:rotate-180\{--tw-rotate:180deg;transform:/)
  assert.doesNotMatch(out, /popover-open/)
})

test('space-y-* no longer overrides a child’s own top or bottom margin', async () => {
  const { downlevelCss } = await load()
  const out = downlevelCss(
    '@layer utilities{:where(.space-y-4>:not(:last-child)){--tw-space-y-reverse:0;margin-block-start:calc(1rem * var(--tw-space-y-reverse));margin-block-end:calc(1rem * calc(1 - var(--tw-space-y-reverse)))}' +
      '@media (min-width:40rem){:where(.sm\\:space-y-0>:not(:last-child)){--tw-space-y-reverse:0;margin-block-end:calc(0px * calc(1 - var(--tw-space-y-reverse)))}}}',
  )
  assert.match(out, /\.space-y-4>:not\(:last-child\):not\(\[class\*=mt-\]\):not\(\[class\*=my-\]\)\{margin-top:/)
  assert.match(out, /\.space-y-4>:not\(:last-child\):not\(\[class\*=mb-\]\):not\(\[class\*=my-\]\)\{margin-bottom:/)
  assert.match(out, /@media \(min-width:40rem\)\{\.sm\\:space-y-0>:not\(:last-child\):not\(\[class\*=mb-\]\):not\(\[class\*=my-\]\)\{margin-bottom:/)
  // No unqualified space-y rule is left to beat a child's mb-*.
  assert.doesNotMatch(out, /space-y-4>:not\(:last-child\)\{/)
})

test('TV focus rings use rounded box-shadow instead of square outline and never double-ring .group cards', async () => {
  const { downlevelCss } = await load()
  const out = downlevelCss('@layer base{:where(a:not(.group):not([class*="group/"]),button):focus-visible{outline:2px solid #7589d8}}')
  // Explicitly kills outline on focused controls (Chromium 68 ignores border-radius on outline).
  assert.match(out, /a:focus,button:focus,[^{]*\{outline:none!important\}/)
  // .group card links never get their own ring (only .tilt inside them does).
  assert.match(out, /a\.group:focus,[^{]*\{box-shadow:none!important;outline:none!important\}/)
  assert.match(out, /\.group:focus \.tilt,[^{]*\{transform:scale\(1\.04\);box-shadow:0 0 0 2px #08090e,0 0 0 5px var\(--color-accent-400,#7a8fd8\)!important\}/)
  // Hover rings only apply outside spatial D-pad mode so a parked pointer never draws a second ring.
  assert.match(out, /html:not\(\[data-nav-mode=spatial\]\) \.group:hover \.tilt/)
})

test('safe-area insets are zero on a TV: pages keep their room under the nav bar', async () => {
  const { downlevelCss } = await load()
  const out = downlevelCss(
    '@layer utilities{.pt-a{padding-top:calc(4rem + env(safe-area-inset-top))}.r{right:max(.75rem,env(safe-area-inset-right))}.b{padding-bottom:env(safe-area-inset-bottom,12px)}}',
  )
  assert.doesNotMatch(out, /env\(/)
  assert.doesNotMatch(out, /max\(/)
  assert.match(out, /\.pt-a\{padding-top:(?:4rem|calc\(4rem \+ 0px\))\}/)
  assert.match(out, /\.r\{right:\.75rem\}/)
  assert.match(out, /\.b\{padding-bottom:0(?:px)?\}/)
})

test('inset with several values reaches the right sides', async () => {
  const { downlevelCss } = await load()
  assert.match(downlevelCss('.rank{inset:auto 0 0 0}'), /\.rank\{top:auto;bottom:0;left:0;right:0\}|\.rank\{top:auto;right:0;bottom:0;left:0\}/)
  assert.match(downlevelCss('.x{inset:calc(var(--spacing) * 2) 1px}'), /top:calc\(var\(--spacing\) \* 2\)[^}]*right:1px|right:1px[^}]*top:calc\(var\(--spacing\) \* 2\)/)
})

test('filters that change how something reads work without empty var() fallbacks; blurs stay off', async () => {
  const { downlevelCss } = await load()
  const empty = 'filter:var(--tw-blur,) var(--tw-brightness,) var(--tw-invert,) var(--tw-drop-shadow,)'
  const out = downlevelCss(`@layer utilities{.invert{--tw-invert:invert(100%);${empty}}.drop-shadow-lg{${empty}}.tabular-nums{--tw-numeric-spacing:tabular-nums;font-variant-numeric:var(--tw-ordinal,) var(--tw-numeric-spacing,)}}`)
  assert.match(out, /\.invert\{[^}]*filter:var\(--tw-brightness,brightness\(1\)\)[^}]*var\(--tw-invert,invert\(0\)\)/)
  assert.match(out, /font-variant-numeric:tabular-nums/)
})

test('a column that is a row on wider screens keeps the row’s gaps on the TV', async () => {
  const { downlevelCss } = await load()
  const out = downlevelCss('@layer utilities{.flex{display:flex}.gap-4{gap:16px}}')
  const col = /([^{}]*)\{margin-top:16px;margin-left:0\}/.exec(out)?.[1] ?? ''
  assert.match(col, /\.flex-col/)
  for (const sel of col.split(/,(?![^(]*\))/)) assert.match(sel, /:not\(\[class\*="?\\?:flex-row"?\]\)/, sel)
})

test('cards without a poster inside show the remote’s place themselves', async () => {
  const { downlevelCss } = await load()
  const out = downlevelCss('.a{color:red}')
  assert.match(out, /\.group\[class\*=rounded\]:focus:not\(\.own-focus\)[^{]*\{box-shadow:0 0 0 2px #08090e/)
})
