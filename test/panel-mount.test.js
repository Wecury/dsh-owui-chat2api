// The panel used to mount itself: a floating pill and the panel were appended to
// <body> and positioned by sniffing the shell's scroll container
// (`[class*="scrollBody"]`). That put plugin nodes outside the host's slots and
// broke whenever the shell's hashed class names changed. The only mount now is the
// sidebar tab's container, so these tests pin that the page half never injects a
// bootstrap or appends nodes, and that the factory refuses to guess a mount.

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createPanelInstance } from '../lib/panel.js'

const panelSrc = fs.readFileSync(new URL('../lib/panel.js', import.meta.url), 'utf8')
const indexSrc = fs.readFileSync(new URL('../lib/index.js', import.meta.url), 'utf8')

test('the panel does not sniff or own the host shell', () => {
  // The comment above still *names* the old selector; the code must not use it.
  assert.equal(/querySelector\(["']\[class\*=["']?scrollBody/.test(panelSrc), false)
  assert.equal(panelSrc.includes('function findShell'), false)
  assert.equal(panelSrc.includes('anchorOverlay'), false)
  assert.equal(panelSrc.includes('#dsh-owui-btn'), false) // the floating pill
  assert.equal(panelSrc.includes('ow-pill'), false)
  // The panel is appended only to its mount, never to <body>.
  assert.equal(/document\.body\.appendChild\(panel\)/.test(panelSrc), false)
})

test('the page half no longer injects the overlay bootstrap', () => {
  assert.equal(indexSrc.includes('__dshOwuiOverlay'), false)
  assert.equal(/mode:"overlay"/.test(indexSrc), false)
  // ...but still ships the stylesheet and dictionaries the sidebar tab needs.
  assert.match(indexSrc, /panel\.css/)
  assert.match(indexSrc, /panel-i18n\.js/)
})

test('a panel without a mount is a programming error, not a body mount', () => {
  assert.throws(() => createPanelInstance({}), /needs a mount element/)
})
