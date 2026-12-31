#!/usr/bin/env node
// Verify what `npm pack` would publish.
//
// The tarball is what a user installs, so a missing bridge file or a missing
// Rust binary is a hard failure. The expected set is explicit: anything outside
// lib/, dist/, locale/ and the top-level metadata is treated as an accidental
// leak (test sources, credentials, Python leftovers, build tooling).
//
// Usage: node scripts/check-pack.mjs

import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const SHELL = process.platform === 'win32'

const FIXED = [
  'LICENSE',
  'README.md',
  'README.zh-CN.md',
  'THIRD_PARTY_NOTICES.md',
  'client.js',
  'cordis.patch.yml',
  'icon.svg',
  'lib/client-entry.cjs',
  'lib/http-guard.js',
  'lib/index.js',
  'lib/rows.js',
  'locale/en.json',
  'locale/zh.json',
  'package.json',
]

function distFiles() {
  const out = []
  const root = path.resolve('dist')
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else out.push(path.relative(process.cwd(), full).split(path.sep).join('/'))
    }
  }
  walk(root)
  return out
}

const expected = [...new Set([...FIXED, ...distFiles()])].sort()
const requiredDist = [
  'dist/ui/index.html',
  'dist/ui/style.css',
  'dist/ui/owui_ui.js',
  'dist/ui/owui_ui_bg.wasm',
  `dist/bin/${process.platform}-${process.arch}/${process.platform === 'win32' ? 'owui-server.exe' : 'owui-server'}`,
]

const FORBIDDEN = [
  [/(^|\/)token\.json$/, 'a live Open WebUI session token'],
  [/(^|\/)usage\.db$/, 'personal usage data'],
  [/\.chrome-profile\//, 'a logged-in browser profile'],
  [/(^|\/)\.env$/, 'local secrets'],
  [/\.tgz$/, 'a build artifact'],
  [/__pycache__/, 'compiled python'],
  [/\.py$/, 'Python source (the plugin is Rust-only now)'],
  [/^test\//, 'development tests'],
  [/^docs\//, 'repository documentation'],
  [/^preview\//, 'development harness pages'],
  [/^scripts\//, 'development scripts'],
  [/^rust\//, 'Rust sources and build target'],
  [/^chat2api\//, 'legacy Python proxy'],
  [/^node_modules\//, 'dependencies'],
  [/^\.github\//, 'CI configuration'],
]

function packedFiles() {
  const out = execFileSync(NPM, ['pack', '--dry-run', '--json'], {
    encoding: 'utf8',
    shell: SHELL,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const report = JSON.parse(out)
  const entry = Array.isArray(report) ? report[0] : report
  if (!entry || !Array.isArray(entry.files)) {
    throw new Error('unexpected `npm pack --json` shape: ' + out.slice(0, 200))
  }
  return entry.files.map((file) => file.path).sort()
}

function main() {
  for (const file of requiredDist) {
    if (!fs.existsSync(file)) {
      console.error('missing built artifact: ' + file + '\nRun `npm run build` before checking the pack.')
      return 1
    }
  }
  let files
  try {
    files = packedFiles()
  } catch (error) {
    console.error('could not read the pack file list:', error.message)
    return 1
  }
  const problems = []
  for (const want of expected) {
    if (!files.includes(want)) problems.push('missing from the tarball: ' + want)
  }
  for (const file of files) {
    if (!expected.includes(file)) problems.push('must not ship: ' + file)
    for (const [pattern, why] of FORBIDDEN) {
      if (pattern.test(file)) problems.push('must not ship ' + file + ' (' + why + ')')
    }
  }
  if (problems.length) {
    console.error(problems.join('\n'))
    return 1
  }
  console.log('packed ' + files.length + ' files, exactly as expected')
  console.log('binary: ' + requiredDist[requiredDist.length - 1])
  return 0
}

process.exit(main())
