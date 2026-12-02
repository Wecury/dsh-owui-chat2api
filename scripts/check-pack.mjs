#!/usr/bin/env node
// Verify what `npm pack` would actually publish.
//
// The published tarball is what a user installs, and a wrong file list is invisible
// in a green test run: the plugin still installs, it just lacks a module it imports
// (a hard crash on load) or ships a token.json / usage.db (a leaked credential or
// personal data). So the expected list is spelled out here as an exact set — a stray
// file is as much a bug as a missing one — and any change to `files` / `.npmignore`
// has to be reflected here on purpose.
//
// Usage: node scripts/check-pack.mjs

import { execFileSync } from 'node:child_process'

// `npm` is a .cmd shim on Windows, which execFileSync refuses to run directly
// (EINVAL), so go through the shell there. The argument list is fixed, no input
// from outside, so this is not a quoting hazard.
const NPM = process.platform === 'win32' ? 'npm.cmd' : 'npm'
const SHELL = process.platform === 'win32'

// Exactly what must ship, and nothing else.
const EXPECTED = [
  'LICENSE',
  'README.md',
  'README.zh-CN.md',
  'THIRD_PARTY_NOTICES.md',
  'chat2api/chat2api.py',
  'chat2api/dashboard.html',
  'chat2api/owui_guard.py',
  'chat2api/owui_ir.py',
  'chat2api/owui_usage.py',
  'chat2api/requirements.txt',
  'client.js',
  'cordis.patch.yml',
  'icon.svg',
  'lib/client-entry.cjs',
  'lib/config-store.js',
  'lib/config.js',
  'lib/deps-install.js',
  'lib/diagnostics.js',
  'lib/effort-scan.js',
  'lib/http-guard.js',
  'lib/index.js',
  'lib/models.js',
  'lib/panel-i18n.js',
  'lib/panel.css',
  'lib/panel.js',
  'lib/prices.js',
  'lib/process-kill.js',
  'lib/proxy-process.js',
  'lib/settings-io.js',
  'lib/settings-patch.js',
  'locale/en.json',
  'locale/zh.json',
  'package.json'
].sort()

// Files that must never reach a user, checked by pattern as well so a new secret
// path is caught even if nobody updates EXPECTED.
const FORBIDDEN = [
  [/(^|\/)token\.json$/, 'a live Open WebUI session token'],
  [/(^|\/)usage\.db$/, 'personal usage data'],
  [/\.chrome-profile\//, 'a logged-in browser profile'],
  [/(^|\/)\.env$/, 'local secrets'],
  [/\.tgz$/, 'a build artifact'],
  [/__pycache__/, 'compiled python'],
  [/^test\//, 'development tests'],
  [/^docs\//, 'repository documentation'],
  [/^preview\//, 'development harness pages'],
  [/^scripts\//, 'development scripts']
]

function packedFiles () {
  // npm prints a JSON array on stdout; keep stderr out of it so a warning never
  // corrupts the parse.
  const out = execFileSync(NPM, ['pack', '--dry-run', '--json'], {
    encoding: 'utf8',
    shell: SHELL,
    stdio: ['ignore', 'pipe', 'pipe']
  })
  const report = JSON.parse(out)
  const entry = Array.isArray(report) ? report[0] : report
  if (!entry || !Array.isArray(entry.files)) {
    throw new Error('unexpected `npm pack --json` shape: ' + out.slice(0, 200))
  }
  return entry.files.map((f) => f.path).sort()
}

function main () {
  let files
  try {
    files = packedFiles()
  } catch (e) {
    console.error('could not read the pack file list:', e.message)
    return 1
  }
  const problems = []
  for (const want of EXPECTED) {
    if (!files.includes(want)) problems.push(`missing from the tarball: ${want}`)
  }
  for (const path of files) {
    if (!EXPECTED.includes(path)) problems.push(`must not ship: ${path}`)
    for (const [pattern, why] of FORBIDDEN) {
      if (pattern.test(path)) problems.push(`must not ship ${path} (${why})`)
    }
  }
  if (problems.length) {
    console.error(problems.join('\n'))
    return 1
  }
  console.log(`packed ${files.length} files, exactly as expected`)
  return 0
}

process.exit(main())
