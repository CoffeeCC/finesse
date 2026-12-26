// The TV build wraps text that sits next to an icon (webos/tv-text-gaps.mjs), so the margin that
// stands in for flex `gap` on old engines has an element to push.

import assert from 'node:assert/strict'
import { test } from 'node:test'

const BABEL = '@babel/core'
const PLUGIN = '../../webos/tv-text-gaps.mjs'
const run = async (code: string): Promise<string> => {
  const babel = (await import(BABEL)) as { transformAsync: (c: string, o: object) => Promise<{ code: string }> }
  const plugin = ((await import(PLUGIN)) as { default: unknown }).default
  const r = await babel.transformAsync(code, { babelrc: false, configFile: false, filename: 'x.tsx', parserOpts: { plugins: ['jsx', 'typescript'] }, plugins: [[plugin, { from: '/TvText.tsx' }]] })
  return r.code.replace(/\s+/g, ' ')
}

test('text next to an icon is wrapped, once per run', async () => {
  const out = await run('const a = <button className="flex gap-3"><svg /> Season {n}</button>')
  assert.match(out, /import \{ TvText \} from "\/TvText\.tsx"/)
  assert.match(out, /<svg \/><TvText> Season \{n\}<\/TvText><\/button>/)
})

test('constants and passed-in classes count, trailing icons too', async () => {
  assert.match(await run('const a = <ActionMenu triggerClassName={`x gap-1 ${y}`}>More<svg /></ActionMenu>'), /<TvText>More<\/TvText><svg \/>/)
  assert.match(await run('const a = <button className={MENU_TRIGGER}><svg />{label}</button>'), /<TvText>\{label\}<\/TvText>/)
})

test('nothing to keep apart: left as it was', async () => {
  for (const code of ['<p className="text-sm"><b>a</b> text</p>', '<div className="flex gap-2">Only text</div>', '<div className="flex gap-2"><i /><b /></div>', '<NavLink className="gap-2">{({ isActive }) => <i />}</NavLink>']) {
    assert.doesNotMatch(await run(`const a = ${code}`), /TvText/, code)
  }
})
