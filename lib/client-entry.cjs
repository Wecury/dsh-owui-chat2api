/* dsh-owui-chat2api - DSH client half.
 *
 * This file is deliberately tiny. All product UI lives in the Rust/WASM panel
 * under dist/ui and is loaded inside a same-origin iframe. DSH sees only a
 * right-sidebar tab type, its body, and its title chip.
 */
var React = require('react')

var ROUTE = '/dsh-owui-chat2api'
var TYPE_ID = 'dsh-owui-chat2api'
var KIND = 'owui-console'
var GUIDE_ID = 'console'

var TEXT = {
  en: {
    title: 'OWUI Bridge',
    description: 'Open WebUI bridge console, usage, models and settings'
  },
  zh: {
    title: 'OWUI 桥接',
    description: 'Open WebUI 桥接控制台、用量、模型与设置'
  }
}

// Lucide "cable" glyph (ISC, Lucide contributors - see THIRD_PARTY_NOTICES.md).
var CABLE_PATHS = [
  'M17 19a1 1 0 0 1-1-1v-2a2 2 0 0 1 2-2h2a2 2 0 0 1 2 2v2a1 1 0 0 1-1 1z',
  'M17 21v-2',
  'M19 14V6.5a1 1 0 0 0-7 0v11a1 1 0 0 1-7 0V10',
  'M21 21v-2',
  'M3 5V3',
  'M4 10a2 2 0 0 1-2-2V6a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2a2 2 0 0 1-2 2z',
  'M7 5V3'
]

function Glyph(props) {
  var size = (props && props.size) || 16
  return React.createElement('svg', {
    viewBox: '0 0 24 24',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    strokeWidth: 2,
    strokeLinecap: 'round',
    strokeLinejoin: 'round',
    'aria-hidden': true,
    style: { display: 'block', flex: '0 0 auto' }
  }, CABLE_PATHS.map(function (d, i) {
    return React.createElement('path', { key: 'p' + i, d: d })
  }))
}

var hostCtx = null

function lang() {
  try {
    var snap = hostCtx && hostCtx.locale && hostCtx.locale.getSnapshot()
    if (snap && String(snap.active || '').slice(0, 2) === 'zh') return 'zh'
  } catch (e) { /* fall through */ }
  return 'en'
}

function text(key) {
  return (TEXT[lang()] || TEXT.en)[key] || TEXT.en[key]
}

function OwuiPanelBody() {
  return React.createElement('div', {
    className: 'owui-embedded-root',
    style: { display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minHeight: 0 }
  }, React.createElement('iframe', {
    src: ROUTE + '/ui/',
    title: text('title'),
    allow: 'clipboard-read; clipboard-write',
    style: { flex: '1 1 auto', width: '100%', height: '100%', minHeight: 0, border: 0, background: 'transparent' }
  }))
}

function OwuiTitleChip(props) {
  var title = text('title')
  if (props && typeof props.useTabInfo === 'function') {
    try {
      var info = props.useTabInfo()
      var tab = info && info.tab
      if (tab && tab.title) title = tab.title
    } catch (e) { /* keep our own title */ }
  }
  return React.createElement(React.Fragment, null, Glyph({ size: 16 }), title)
}

module.exports = {
  inject: ['slots', 'sidebarRightTabs', 'locale'],
  apply: function (ctx) {
    hostCtx = ctx

    ctx.effect(function () {
      return ctx.sidebarRightTabs.register({
        id: TYPE_ID,
        kind: KIND,
        priority: 'extension',
        title: function () { return text('title') },
        guide: [{
          id: GUIDE_ID,
          order: 30,
          title: function () { return text('title') },
          description: function () { return text('description') },
          icon: Glyph
        }]
      })
    }, 'owui: rightbar tab type')

    ctx.effect(function () {
      return ctx.slots.inject('sidebar.right.pane.tab', function () {
        return ctx.slots.register({ name: 'sidebar.right.pane.tab', key: TYPE_ID }, OwuiPanelBody)
      })
    }, 'owui: rightbar tab body')

    ctx.effect(function () {
      return ctx.slots.inject('sidebar.right.pane.tab.title', function () {
        return ctx.slots.register({ name: 'sidebar.right.pane.tab.title', key: TYPE_ID }, OwuiTitleChip)
      })
    }, 'owui: rightbar tab title')
  }
}
