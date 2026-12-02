#!/usr/bin/env node
// Package the Sentry CLI client for the installed Sentry desktop app (macOS 2.0.4 ships the broker but no CLI client), R4.
//
//   node scripts/Build-SentryCli.mjs --source <Sentry checkout> --commit <exact source commit> --version <product version> --out <dir> [--node <node>]
//
// It never modifies the source checkout: the exact commit is extracted with `git archive` into a temporary directory and bundled with that
// checkout's own esbuild (third-party modules resolved read-only from its installed node_modules). Output in <out>/<version>/:
//   sentry-cli.mjs  the bundled CLI (apps/cli/src/index.ts of that commit)
//   sentry          the launcher the Nexus adapter runs (`sentry cli <command> … --json` → node sentry-cli.mjs <command> … --json)
//   BUILD.json      product, version, source commit, sha256 of both files (the connector pins the launcher digest)
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const arg = (name) => { const i = process.argv.indexOf('--' + name); return i > 0 ? process.argv[i + 1] : undefined }
const source = arg('source'); const commit = arg('commit'); const version = arg('version'); const outRoot = arg('out'); const node = arg('node') || process.execPath
if (!source || !commit || !version || !outRoot) { console.error('usage: Build-SentryCli.mjs --source <Sentry checkout> --commit <sha> --version <x.y.z> --out <dir> [--node <node>]'); process.exit(2) }
const git = (...a) => execFileSync('git', a, { cwd: source, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 })
const full = git('rev-parse', '--verify', commit + '^{commit}').trim()
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'sentry-cli-build-'))
try {
  const tar = path.join(tmp, 'src.tar')
  execFileSync('git', ['archive', '--output', tar, full, 'apps/cli', 'packages', 'package.json'], { cwd: source })
  const src = path.join(tmp, 'src'); fs.mkdirSync(src); execFileSync('tar', ['-xf', tar, '-C', src])
  const cliPkg = JSON.parse(fs.readFileSync(path.join(src, 'apps', 'cli', 'package.json'), 'utf8'))
  if (cliPkg.version !== version) throw new Error('the CLI at ' + full.slice(0, 12) + ' is ' + cliPkg.version + ', not ' + version)
  const alias = {}
  for (const d of fs.readdirSync(path.join(src, 'packages'))) {
    const pj = path.join(src, 'packages', d, 'package.json'); if (!fs.existsSync(pj)) continue
    const name = JSON.parse(fs.readFileSync(pj, 'utf8')).name
    const entry = ['src/index.ts', 'src/index.tsx'].map((e) => path.join(src, 'packages', d, e)).find((f) => fs.existsSync(f))
    if (name && entry) alias[name] = entry
  }
  const nm = path.join(source, 'node_modules')
  const nodePaths = [nm, path.join(nm, '.pnpm', 'node_modules'), path.join(source, 'apps', 'cli', 'node_modules'), ...fs.readdirSync(path.join(source, 'packages')).map((d) => path.join(source, 'packages', d, 'node_modules'))].filter((p) => fs.existsSync(p))
  const { build } = await import(path.join(nm, 'esbuild', 'lib', 'main.js'))
  const dir = path.join(outRoot, version); fs.mkdirSync(dir, { recursive: true })
  const bundle = path.join(dir, 'sentry-cli.mjs')
  await build({ entryPoints: [path.join(src, 'apps', 'cli', 'src', 'index.ts')], bundle: true, platform: 'node', format: 'esm', target: 'node22', outfile: bundle, alias, nodePaths, logLevel: 'silent', legalComments: 'none', banner: { js: "import { createRequire as __nexusCreateRequire } from 'node:module'; const require = __nexusCreateRequire(import.meta.url);" } })
  // no build-machine path in the shipped bundle (esbuild's module comments name the temporary source directory)
  const tmpName = path.basename(tmp).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  fs.writeFileSync(bundle, fs.readFileSync(bundle, 'utf8').replace(new RegExp('(?:\\.\\./)*[^"\'\\s]*' + tmpName + '/src', 'g'), 'sentry-src'))
  // --relocatable: the launcher runs the installation's own pinned Node (<root>/runtime/node, two levels above <root>/runtime/sentry-cli/<version>)
  const relocatable = process.argv.includes('--relocatable')
  const nodeRef = relocatable ? '"$(dirname "$0")/../../node/bin/node"' : JSON.stringify(node)
  const launcher = path.join(dir, 'sentry')
  fs.writeFileSync(launcher, '#!/bin/sh\n# sentry — Nexus-packaged Sentry CLI client ' + version + ' (' + full.slice(0, 12) + '): `sentry cli <command> … --json`\n[ "$1" = cli ] && shift\nexec ' + nodeRef + ' "$(dirname "$0")/sentry-cli.mjs" "$@"\n', { mode: 0o755 })
  const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex')
  const record = { schema: 'nexus.sentry-cli-build/1', product: 'Sentry', version, sourceCommit: full, builtAt: new Date().toISOString(), node: relocatable ? 'runtime/node/bin/node (relative to the installation)' : node, bundleSha256: sha(bundle), launcherSha256: sha(launcher), thirdPartyModules: 'resolved read-only from the source checkout\'s installed node_modules' }
  fs.writeFileSync(path.join(dir, 'BUILD.json'), JSON.stringify(record, null, 1) + '\n')
  const v = execFileSync(launcher, ['cli', '--version'], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: os.homedir() } }).trim()
  if (v !== 'qa ' + version) throw new Error('the packaged CLI reports "' + v + '"')
  console.log(JSON.stringify({ ok: true, dir, ...record }))
} finally { fs.rmSync(tmp, { recursive: true, force: true }) }
