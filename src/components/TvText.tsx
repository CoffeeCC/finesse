import { createElement, Fragment, type ReactNode } from 'react'

const isText = (c: ReactNode) => typeof c === 'string' || typeof c === 'number'

/** Added by the TV build around text that sits next to an icon (webos/tv-text-gaps.mjs): runs of
 *  text become a <span>, so the TV's margin stand-in for flex `gap` has something to push. */
export function TvText({ children }: { children?: ReactNode }) {
  const list = Array.isArray(children) ? (children as ReactNode[]) : [children]
  const out: ReactNode[] = []
  let run: ReactNode[] = []
  const flush = () => {
    if (run.join('').trim()) out.push(createElement('span', null, ...run))
    run = []
  }
  for (const c of list) {
    if (isText(c)) run.push(c)
    else {
      flush()
      // An empty slot keeps its place, so what follows isn't remounted when it fills.
      out.push(c)
    }
  }
  flush()
  return createElement(Fragment, null, ...out)
}
