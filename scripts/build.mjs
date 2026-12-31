#!/usr/bin/env node
// Build every distributable piece of the plugin:
//   client  -> client.js            (DSH web shell entry)
//   ui      -> dist/ui/*            (Rust/WASM control panel)
//   server  -> dist/bin/<plat>/...  (self-contained Rust service)
//
// Usage: node scripts/build.mjs                 build all three
//        node scripts/build.mjs --only ui      build one stage
//        node scripts/build.mjs --only ui server
// Requires a Rust toolchain with the wasm32-unknown-unknown target and the
// wasm-bindgen CLI matching the wasm-bindgen crate, plus the npm dev deps.
// End users never run this: release tarballs already contain dist/ and client.js.

import { execFileSync, spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const RUST = path.join(ROOT, 'rust')
const DIST = path.join(ROOT, 'dist')
const STAGES = ['client', 'ui', 'server']

function fail(message) {
  console.error('build failed: ' + message)
  process.exit(1)
}

function findTool(name) {
  const exe = process.platform === 'win32' ? name + '.exe' : name
  const envName = name.toUpperCase().replace(/[^A-Z0-9]/g, '_')
  if (process.env[envName]) return process.env[envName]
  const local = path.join(os.homedir(), '.cargo', 'bin', exe)
  if (fs.existsSync(local)) return local
  return name
}

const cargo = findTool('cargo')
const rustc = findTool('rustc')
const wasmBindgen = findTool('wasm-bindgen')
const node = process.execPath

function run(command, args, options) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options })
  if (result.error) fail(command + ': ' + result.error.message)
  if (result.status !== 0) fail(command + ' ' + args.join(' ') + ' exited with code ' + result.status)
}

// The build machine, not the user, owns the toolchain quirks. On Windows GNU
// toolchains the Rust-bundled libgcc_eh/self-contained objects must be used.
// The target-specific `rustflags` in rust/.cargo/config.toml only reaches
// target artifacts; build-script binaries compiled while cross-building the
// WASM panel did not get `-C link-self-contained=yes` and crashed at startup
// with STATUS_ACCESS_VIOLATION inside std::thread::current. Putting the flag
// in RUSTFLAGS (all rustc invocations) fixes that. LIBRARY_PATH made the same
// binaries crash another way, so it is deliberately not set here.
// Keeping TMP/TEMP inside the repo avoids sandboxed temp folders too.
function buildEnv() {
  const env = { ...process.env }
  if (process.platform !== 'win32') return env

  const tmp = path.join(RUST, 'target', 'tmp')
  fs.mkdirSync(tmp, { recursive: true })
  env.TMP = tmp
  env.TEMP = tmp

  try {
    const verbose = execFileSync(rustc, ['-vV'], { cwd: RUST, encoding: 'utf8' })
    const host = /^host:\s*(\S+)/m.exec(verbose)?.[1]
    if (host && host.includes('windows-gnu')) {
      const flag = '-C link-self-contained=yes'
      if (!(env.RUSTFLAGS || '').includes('link-self-contained')) {
        env.RUSTFLAGS = env.RUSTFLAGS ? env.RUSTFLAGS + ' ' + flag : flag
      }
    }
  } catch (error) {
    console.warn('warning: could not inspect the Rust toolchain: ' + error.message)
  }
  return env
}

function parseStages() {
  const args = process.argv.slice(2)
  const index = args.indexOf('--only')
  if (index === -1) return new Set(STAGES)
  const selected = new Set(args.slice(index + 1).filter((item) => !item.startsWith('--')))
  if (selected.size === 0) fail('--only needs at least one of: ' + STAGES.join(', '))
  for (const stage of selected) {
    if (!STAGES.includes(stage)) fail('unknown stage "' + stage + '" (expected ' + STAGES.join(', ') + ')')
  }
  return selected
}

function fileSize(file) {
  return fs.statSync(file).size
}

function buildClient(env) {
  run(node, [path.join(ROOT, 'scripts', 'build-client.mjs')], { cwd: ROOT, env })
}

function buildUi(env) {
  run(cargo, ['build', '-p', 'owui-ui', '--target', 'wasm32-unknown-unknown', '--release'], { cwd: RUST, env })

  const wasm = path.join(RUST, 'target', 'wasm32-unknown-unknown', 'release', 'owui_ui.wasm')
  if (!fs.existsSync(wasm)) fail('owui-ui build produced no ' + wasm)
  const outDir = path.join(DIST, 'ui')
  fs.mkdirSync(outDir, { recursive: true })
  run(wasmBindgen, ['--target', 'web', '--out-dir', outDir, '--out-name', 'owui_ui', '--no-typescript', wasm], { cwd: ROOT, env })

  const web = path.join(RUST, 'crates', 'owui-ui', 'web')
  for (const name of ['index.html', 'style.css']) {
    fs.copyFileSync(path.join(web, name), path.join(outDir, name))
  }
  for (const name of ['index.html', 'style.css', 'owui_ui.js', 'owui_ui_bg.wasm']) {
    const file = path.join(outDir, name)
    if (!fs.existsSync(file)) fail('missing UI artifact ' + file)
  }
  console.log('ui -> ' + outDir + ' (wasm ' + Math.round(fileSize(path.join(outDir, 'owui_ui_bg.wasm')) / 1024) + ' KiB)')
}

function buildServer(env) {
  run(cargo, ['build', '-p', 'owui-server', '--release'], { cwd: RUST, env })
  const exe = process.platform === 'win32' ? 'owui-server.exe' : 'owui-server'
  const source = path.join(RUST, 'target', 'release', exe)
  if (!fs.existsSync(source)) fail('owui-server build produced no ' + source)
  const targetDir = path.join(DIST, 'bin', process.platform + '-' + process.arch)
  fs.mkdirSync(targetDir, { recursive: true })
  const target = path.join(targetDir, exe)
  fs.copyFileSync(source, target)
  console.log('server -> ' + target + ' (' + (fileSize(target) / 1024 / 1024).toFixed(1) + ' MiB)')
}

const stages = parseStages()
const env = buildEnv()
if (stages.has('client')) buildClient(env)
if (stages.has('ui')) buildUi(env)
if (stages.has('server')) buildServer(env)

console.log('')
console.log('Built: ' + [...stages].join(', '))
console.log('  client.js   ' + (fs.existsSync(path.join(ROOT, 'client.js')) ? fileSize(path.join(ROOT, 'client.js')) + ' bytes' : 'missing'))
console.log('  dist/ui     ' + (fs.existsSync(path.join(DIST, 'ui')) ? fs.readdirSync(path.join(DIST, 'ui')).join(', ') : 'missing'))
console.log('  dist/bin    ' + (fs.existsSync(path.join(DIST, 'bin')) ? fs.readdirSync(path.join(DIST, 'bin')).join(', ') : 'missing'))
