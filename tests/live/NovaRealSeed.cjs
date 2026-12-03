'use strict'
// Seed a DISPOSABLE synthetic workspace for the real-mode UI qualification and keep its hidden acceptance OUTSIDE it.
//   node tests/live/NovaRealSeed.cjs <task id: CX|PX|A|B|C2> <workspace dir> [<acceptance dir>]
// The workspace gets the task repository plus `test/smoke.test.js`, the real-mode N03 `unit` check: it runs the repository's own visible test files and prints `smoke ok`. The hidden acceptance script
// (never shown to any agent) is written to <acceptance dir>/accept.cjs; run it afterwards with `node accept.cjs <workspace>` for an independent verdict. Synthetic code only.
const fs = require('node:fs'); const path = require('node:path')
const ALL = { ...require('./router-tasks.cjs').TASKS, ...require('./nova-ui-tasks.cjs') }
const [id, dest, acceptDir] = process.argv.slice(2)
if (!ALL[id] || !dest) { console.error('usage: NovaRealSeed.cjs <' + Object.keys(ALL).join('|') + '> <workspace dir> [<acceptance dir>]'); process.exit(2) }
if (fs.existsSync(dest) && fs.readdirSync(dest).length) { console.error('refusing: the workspace directory is not empty'); process.exit(1) }
const task = ALL[id]
for (const [rel, text] of Object.entries(task.files)) { const f = path.join(dest, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text) }
fs.mkdirSync(path.join(dest, 'test'), { recursive: true })
fs.writeFileSync(path.join(dest, 'test', 'smoke.test.js'), "'use strict'\n// the repository's own visible tests (N03 `unit` check of the real-mode development activation)\nconst fs = require('node:fs'); const path = require('node:path'); const { execFileSync } = require('node:child_process')\nconst root = path.join(__dirname, '..')\nconst tests = fs.readdirSync(root).filter((f) => /\\.test\\.js$/.test(f)).sort()\nif (!tests.length) { console.error('no visible tests found'); process.exit(1) }\nfor (const t of tests) execFileSync(process.execPath, [path.join(root, t)], { cwd: root, stdio: 'pipe' })\nconsole.log('smoke ok')\n")
if (acceptDir) {
  fs.mkdirSync(acceptDir, { recursive: true })
  fs.writeFileSync(path.join(acceptDir, 'accept.code.js'), task.accept + '\n')
  fs.writeFileSync(path.join(acceptDir, 'accept.cjs'), "'use strict'\n// hidden acceptance for task " + id + ": node accept.cjs <workspace>  (runs the acceptance code with the workspace as the working directory, as the live campaigns do)\nconst fs = require('node:fs'); const path = require('node:path'); const { spawnSync } = require('node:child_process')\nconst r = spawnSync(process.execPath, ['-e', fs.readFileSync(path.join(__dirname, 'accept.code.js'), 'utf8')], { cwd: path.resolve(process.argv[2]), stdio: 'inherit' })\nprocess.exit(r.status === null ? 2 : r.status)\n")
}
console.log(JSON.stringify({ id, title: task.title, expect: task.expect, files: Object.keys(task.files).length + 1, prompt: task.prompt }, null, 1))
