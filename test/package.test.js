import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

test('package metadata targets the Rust/WASM runtime and ships dist + lib only', () => {
  assert.equal(pkg.type, 'module')
  assert.equal(pkg.main, 'lib/index.js')
  assert.match(pkg.version, /^1\.0\.0$/)
  assert.deepEqual(pkg.exports['.'], './lib/index.js')
  assert.deepEqual(pkg.exports['./client'], './client.js')
  for (const entry of ['lib', 'dist', 'client.js', 'cordis.patch.yml']) {
    assert.ok(pkg.files.includes(entry), 'package.json files must include ' + entry)
  }
  for (const legacy of ['chat2api', 'test', 'rust', 'scripts', 'preview']) {
    assert.equal(pkg.files.some((entry) => entry === legacy || entry.startsWith(legacy + '/')), false)
  }
  assert.equal(JSON.stringify(pkg.scripts).toLowerCase().includes('python'), false)
  assert.match(pkg.scripts.build, /scripts\/build\.mjs/)
})

test('locale files describe the new bridge', () => {
  const en = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale', 'en.json'), 'utf8'))
  assert.match(JSON.stringify(en), /Open WebUI Bridge/)
  const zh = JSON.parse(fs.readFileSync(path.join(ROOT, 'locale', 'zh.json'), 'utf8'))
  assert.match(JSON.stringify(zh), /Open WebUI 桥接/)
})
