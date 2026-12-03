'use strict'
const dev = require('./dev.cjs').tasks
const heldout = require('./heldout.cjs').tasks
const crypto = require('node:crypto')
const tasks = [...dev, ...heldout]
const byId = Object.fromEntries(tasks.map((t) => [t.id, t]))
/** Canonical digest of everything that defines a task's criteria: what the worker sees, the hidden acceptance, the reference and the mutants. */
const digestOf = (t) => crypto.createHash('sha256').update(JSON.stringify({ id: t.id, files: t.files, prompt: t.prompt, accept: t.accept, reference: t.reference, mutants: t.mutants, budget: t.budget })).digest('hex')
/** Materialize a task into a directory. */
function materialize(dir, files) { const fs = require('node:fs'); const path = require('node:path'); for (const [rel, text] of Object.entries(files)) { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, text) } return dir }
module.exports = { tasks, dev, heldout, byId, digestOf, materialize }
