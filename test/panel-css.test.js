// panel.css must take its colours from the host's tokens, not from a theme switch it
// owns. When this plugin ran its own .ow-dark/.ow-light classes, the shell's colours and
// the panel's drifted apart whenever the theme changed during a session (P1-9).

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const CSS = fs.readFileSync(path.join(ROOT, 'lib', 'panel.css'), 'utf8')

test('panel.css does not ship its own light/dark switch', () => {
  assert.ok(!/\.ow-(dark|light)\s*[,{:]/.test(CSS),
    'found a .ow-dark/.ow-light selector: the host owns the theme')
})

test('panel.css references only token names the shell actually defines', () => {
  // Two names were invented in an earlier draft; neither exists in the theme, so the
  // fallback silently became the colour and the light theme rendered wrong.
  const defined = new Set()
  for (const m of fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'theme-tokens.txt'), 'utf8')
    .split(/\r?\n/)) {
    if (m.trim()) defined.add(m.trim())
  }
  const used = new Set()
  for (const m of CSS.matchAll(/var\((--dsw-[a-z0-9-]+)/g)) used.add(m[1])
  const missing = [...used].filter((t) => !defined.has(t))
  assert.deepEqual(missing, [], 'unknown token(s): ' + missing.join(', '))
})

test('direct colour declarations use tokens rather than raw hex', () => {
  // Fallbacks inside var(--token, #hex) are fine (the harness and a stale theme need
  // them); what must not come back is `color: #fff` / `background: rgba(...)`.
  const bad = []
  CSS.split(/\r?\n/).forEach((line, i) => {
    const m = line.match(/(?:^|[;{]\s*)(color|background|border(?:-[a-z]+)?)\s*:\s*(#[0-9a-fA-F]{3,8}\b|rgba?\()/)
    if (m) bad.push((i + 1) + ': ' + line.trim())
  })
  assert.deepEqual(bad, [], 'raw colour declarations:\n' + bad.join('\n'))
})
