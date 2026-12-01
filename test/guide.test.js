// The connection guide's whole value is that it describes THIS process.
//
// A guide is the one place in a UI where a wrong literal does real damage: the
// reader copies it and it fails, or worse, it works against the wrong address. So
// these tests are mostly about the guide following the config rather than about
// formatting - the address, the port and the model id all come from the live
// values, and the "no inbound auth" caveat stops being harmless the moment the
// bind address is not loopback.

import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { connectGuide } from '../lib/panel.js'

test('the base URL follows the configured host and port', () => {
  const g = connectGuide({ host: '127.0.0.1', port: 8000 })
  assert.equal(g.base, 'http://127.0.0.1:8000/v1')
  assert.equal(g.port, 8000)
  assert.equal(g.loopback, true)
  assert.equal(g.exposed, false)
})

test('a non-default port is used everywhere, not just in the base URL', () => {
  const g = connectGuide({ host: '127.0.0.1', port: 9123 }, { models: ['m-a'] })
  assert.equal(g.base, 'http://127.0.0.1:9123/v1')
  const all = g.snippets.map((s) => s.body).join('\n')
  assert.match(all, /127\.0\.0\.1:9123\/v1\/chat\/completions/)
  // The port must not leak as a stale default anywhere in the snippets.
  assert.equal(/127\.0\.0\.1:8000/.test(all), false)
})

test('a wildcard bind is dialled as loopback and named as a bind', () => {
  const g = connectGuide({ host: '0.0.0.0', port: 8000 })
  // 0.0.0.0 is not a dialable address on every platform, so the guide shows
  // the loopback target and states what the process is actually bound to.
  assert.equal(g.base, 'http://127.0.0.1:8000/v1')
  assert.equal(g.bindHost, '0.0.0.0')
  assert.equal(g.wildcard, true)
  assert.equal(g.loopback, false)
  assert.equal(g.exposed, true)
})

test('a non-loopback bind is exposed, so the caveat is the loud one', () => {
  const g = connectGuide({ host: '192.168.1.5', port: 8000 })
  assert.equal(g.base, 'http://192.168.1.5:8000/v1')
  assert.equal(g.exposed, true)
  // Exactly one caveat: the exposed wording already carries the "no inbound auth"
  // fact, so showing both would contradict itself ("safe while on loopback" next to
  // "bound to a LAN address").
  assert.deepEqual(g.warnings.map((w) => w.id), ['exposed'])
  assert.equal(g.warnings[0].severity, 'warn')
})

test('a loopback bind carries the quiet caveat and not the loud one', () => {
  const g = connectGuide({ host: '127.0.0.1', port: 8000 })
  assert.deepEqual(g.warnings.map((w) => w.id), ['no-auth'])
  assert.equal(g.warnings[0].severity, 'info')
})

test('loopback is recognised in all its forms', () => {
  for (const host of ['127.0.0.1', '127.1.2.3', 'localhost', 'LOCALHOST', '::1', '[::1]', ' 127.0.0.1 ']) {
    const g = connectGuide({ host, port: 8000 })
    assert.equal(g.loopback, true, host + ' should count as loopback')
    assert.equal(g.exposed, false, host + ' must not be reported as exposed')
  }
})

test('a LAN address is not loopback', () => {
  for (const host of ['0.0.0.0', '192.168.0.10', '::', '[::]', 'example.com']) {
    const g = connectGuide({ host, port: 8000 })
    assert.equal(g.loopback, false, host + ' must not count as loopback')
    assert.equal(g.exposed, true)
  }
})

test('the snippets name a model the backend serves, not a placeholder', () => {
  const g = connectGuide({ host: '127.0.0.1', port: 8000 }, { models: ['real-model-x', 'other'] })
  assert.equal(g.models.length, 2)
  const all = g.snippets.map((s) => s.body).join('\n')
  assert.match(all, /real-model-x/)
  // A model that the backend stopped serving would send the reader chasing a 404.
  assert.equal(/your-model-id/.test(all), false)
})

test('with no model known the snippets say so instead of inventing one', () => {
  const g = connectGuide({ host: '127.0.0.1', port: 8000 })
  assert.equal(g.models.length, 0)
  // The placeholder is used, and the renderer has a separate line that says no
  // model is known yet - the snippet alone would look authoritative.
  const all = g.snippets.map((s) => s.body).join('\n')
  assert.match(all, /your-model-id/)
})

test('a missing or nonsense port falls back to 8000 rather than producing NaN', () => {
  for (const port of [undefined, null, '', 'abc', 0, -5, NaN]) {
    const g = connectGuide({ host: '127.0.0.1', port })
    assert.equal(g.port, 8000, 'port ' + String(port) + ' should fall back')
    assert.equal(/NaN|undefined|null/.test(g.base), false)
  }
  assert.equal(connectGuide({ host: '127.0.0.1', port: 8000.7 }).port, 8000)
})

test('a missing host falls back to loopback', () => {
  const g = connectGuide({ port: 8000 })
  assert.equal(g.bindHost, '127.0.0.1')
  assert.equal(g.loopback, true)
  assert.equal(connectGuide(null).bindHost, '127.0.0.1')
})

test('every endpoint the proxy serves is listed, and no endpoint it does not', () => {
  const g = connectGuide({ host: '127.0.0.1', port: 8000 })
  const paths = g.endpoints.map((e) => e.path)
  for (const want of ['/v1/chat/completions', '/v1/messages', '/v1/responses', '/v1/models', '/v1/usage', '/health']) {
    assert.ok(paths.includes(want), want + ' must be listed')
  }
  // The guide must not advertise an endpoint the proxy does not implement: a reader
  // who tries /v1/embeddings gets a 404 from a document that promised it.
  assert.equal(paths.includes('/v1/embeddings'), false)
})

test('the Anthropic endpoint carries the max_tokens requirement', () => {
  const g = connectGuide({ host: '127.0.0.1', port: 8000 })
  const anthropic = g.endpoints.find((e) => e.path === '/v1/messages')
  // Omitting it is a 400 from the proxy, so the guide has to say it up front. The
  // words live in the locale table (the builder is locale-free), so the note is a
  // key and this asserts both that it is present and that it is translated.
  assert.equal(anthropic.note, 'epMessagesNote')
  const src = fs.readFileSync(new URL('../lib/panel.js', import.meta.url), 'utf8')
  const en = src.slice(src.indexOf('en: {'), src.indexOf('zh: {'))
  const zh = src.slice(src.indexOf('zh: {'))
  // Both languages, or a Chinese panel shows an English caveat.
  assert.match(en, /epMessagesNote: '[^']*max_tokens/)
  assert.match(zh, /epMessagesNote: '[^']*max_tokens/)
})

test('endpoint labels and snippet titles are keys, not hardcoded sentences', () => {
  const g = connectGuide({ host: '127.0.0.1', port: 8000 })
  // A guide that says "is it up" inside a Chinese panel is the same class of bug as
  // a hardcoded port: right in exactly one language.
  for (const ep of g.endpoints) assert.match(ep.what, /^ep[A-Z]/, ep.what + ' should be a key')
  for (const sn of g.snippets) assert.match(sn.title, /^snip[A-Z]/, sn.title + ' should be a key')
  const src = fs.readFileSync(new URL('../lib/panel.js', import.meta.url), 'utf8')
  const en = src.slice(src.indexOf('en: {'), src.indexOf('zh: {'))
  const zh = src.slice(src.indexOf('zh: {'))
  const keys = [...g.endpoints.map((e) => e.what), ...g.snippets.map((s) => s.title)]
  for (const k of keys) {
    assert.match(en, new RegExp(k + ": '"), 'en is missing ' + k)
    assert.match(zh, new RegExp(k + ": '"), 'zh is missing ' + k)
  }
})

test('the DSH snippet uses the configured base URL and the real model id', () => {
  const g = connectGuide({ host: '127.0.0.1', port: 8123 }, { models: ['qwen-x'] })
  const dsh = g.snippets.find((s) => s.id === 'dsh')
  assert.match(dsh.body, /baseURL: http:\/\/127\.0\.0\.1:8123\/v1/)
  assert.match(dsh.body, /- id: qwen-x/)
  // A DSH provider block without these two keys is not loadable.
  assert.match(dsh.body, /api: openai-completions/)
})
