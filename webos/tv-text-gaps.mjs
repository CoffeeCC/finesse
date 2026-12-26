// Text next to an icon, on a TV whose engine ignores flex `gap` (Chromium before 84; the LG CX
// runs 68). downlevel-css.mjs turns gap into a margin between an element's children, but in
//     <button className="flex gap-3"><Icon /> Settings</button>
// "Settings" is a bare text node: there's no second element to give a margin to, and the icon
// touched its label all over the app. For the TV build only, this Babel plugin wraps such text
// in <TvText> (src/components/TvText.tsx), which renders it in a <span>.
//
// Only inside elements whose class mentions a gap (or isn't written out in place), and only where
// there's more than one child to keep apart.

const isClass = (name) => /class(name)?$/i.test(name)

/** Whether a class attribute sets a gap, as far as the source shows: constants count as "maybe". */
function mayGap(t, value) {
  if (!value) return false
  if (t.isStringLiteral(value)) return /(^|[\s:])gap-/.test(value.value)
  let found = false
  t.traverseFast(value, (n) => {
    if (t.isStringLiteral(n) && /(^|[\s:])gap-/.test(n.value)) found = true
    else if (t.isTemplateElement(n) && /(^|[\s:])gap-/.test(n.value.raw)) found = true
    // className={MENU_TRIGGER}, className={triggerClassName}
    else if (t.isIdentifier(n) && /^[A-Z][A-Z_]+$|class/i.test(n.name)) found = true
  })
  return found
}

export default function tvTextGaps({ types: t }, { from }) {
  return {
    name: 'tv-text-gaps',
    visitor: {
      Program: {
        exit(path, state) {
          if (!state.tvText) return
          path.unshiftContainer('body', t.importDeclaration([t.importSpecifier(t.identifier('TvText'), t.identifier('TvText'))], t.stringLiteral(from)))
        },
      },
      JSXElement(path, state) {
        if (state.filename && state.filename.endsWith('TvText.tsx')) return
        const attrs = path.node.openingElement.attributes
        if (!attrs.some((a) => t.isJSXAttribute(a) && t.isJSXIdentifier(a.name) && isClass(a.name.name) && mayGap(t, a.value))) return
        const loose = (c) =>
          (t.isJSXText(c) && /\S/.test(c.value)) || (t.isJSXExpressionContainer(c) && !t.isJSXEmptyExpression(c.expression))
        const real = path.node.children.filter((c) => loose(c) || t.isJSXElement(c) || t.isJSXFragment(c))
        if (real.length < 2 || !real.some(loose)) return
        const out = []
        let run = []
        const flush = () => {
          if (run.some(loose)) {
            out.push(t.jsxElement(t.jsxOpeningElement(t.jsxIdentifier('TvText'), []), t.jsxClosingElement(t.jsxIdentifier('TvText')), run))
            state.tvText = true
          } else out.push(...run)
          run = []
        }
        for (const c of path.node.children) {
          if (t.isJSXElement(c) || t.isJSXFragment(c)) {
            flush()
            out.push(c)
          } else run.push(c)
        }
        flush()
        path.node.children = out
      },
    },
  }
}
