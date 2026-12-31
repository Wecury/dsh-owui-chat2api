import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const CLIENT = fs.readFileSync(path.join(ROOT, 'client.js'), 'utf8')

function loadClient() {
  let registered = null
  const sandbox = {
    window: {
      __ModuleLoader__: {
        load(definition) { registered = definition },
      },
    },
  }
  vm.runInNewContext(CLIENT, sandbox, { filename: 'client.js' })
  assert.ok(registered, 'the bundle must register itself with the DSH module loader')
  assert.equal(registered.id, 'dsh-owui-chat2api')

  let React
  React = {
    Fragment: Symbol('Fragment'),
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
  }
  const required = []
  const plugin = registered.factory((id) => {
    required.push(id)
    if (id === 'react') return React
    throw new Error('unexpected external module: ' + id)
  })
  return { plugin, required }
}

test('client.js is the slim DSH loader bundle with only react external', () => {
  const { plugin, required } = loadClient()
  assert.deepEqual(required, ['react'])
  assert.ok(plugin && typeof plugin.apply === 'function')
  assert.deepEqual([...plugin.inject].sort(), ['locale', 'sidebarRightTabs', 'slots'])
  assert.doesNotMatch(CLIENT, /panel\.js|panel\.css|chat2api\.py|python/i)
  // The route is assembled from ROUTE + '/ui/', so assert both halves here;
  // the rendered iframe URL is checked by the behavioural test below.
  assert.match(CLIENT, /\/dsh-owui-chat2api/)
  assert.match(CLIENT, /\/ui\//)
  assert.match(CLIENT, /iframe/)
})

test('client registers a localized rightbar tab whose body is the Rust UI iframe', () => {
  const { plugin } = loadClient()
  const registrations = []
  let activeLocale = 'zh'
  let disposed = 0
  const ctx = {
    locale: { getSnapshot: () => ({ active: activeLocale }) },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') return cleanup
      return () => { disposed += 1 }
    },
    sidebarRightTabs: {
      register(definition) {
        registrations.push({ type: 'tab', definition })
        return () => {}
      },
    },
    slots: {
      inject(name, fn) {
        registrations.push({ type: 'inject', name })
        return fn()
      },
      register(meta, component) {
        registrations.push({ type: 'slot', meta, component })
        return () => {}
      },
    },
  }

  plugin.apply(ctx)
  const tab = registrations.find((item) => item.type === 'tab').definition
  assert.equal(tab.id, 'dsh-owui-chat2api')
  assert.equal(tab.kind, 'owui-console')
  assert.equal(tab.priority, 'extension')
  assert.equal(tab.title(), 'OWUI 桥接')
  assert.equal(tab.guide[0].title(), 'OWUI 桥接')
  assert.match(tab.guide[0].description(), /Open WebUI 桥接控制台/)

  activeLocale = 'en'
  assert.equal(tab.title(), 'OWUI Bridge')
  assert.equal(tab.guide[0].title(), 'OWUI Bridge')
  assert.match(tab.guide[0].description(), /Open WebUI bridge console/)

  const body = registrations.find((item) => item.type === 'slot' && item.meta.name === 'sidebar.right.pane.tab').component
  const shell = body()
  assert.equal(shell.type, 'div')
  const iframe = shell.children[0]
  assert.equal(iframe.type, 'iframe')
  assert.equal(iframe.props.src, '/dsh-owui-chat2api/ui/')
  assert.equal(iframe.props.title, 'OWUI Bridge')
  assert.ok(disposed === 0)
})
