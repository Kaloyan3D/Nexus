'use strict'
// Synthetic tasks for the Complex / Parallel UI qualification: the validated router-campaign repositories (hidden acceptance scripts, reference solutions) with prompts that state
// honestly how large and how coupled the work is. The router decides from what the task and the workspace show; nothing here selects a strategy.
const { TASKS } = require('./router-tasks.cjs')
const B = TASKS.B; const C2 = TASKS.C2
module.exports = {
  CX: { ...B, id: 'CX', title: 'coupled architectural migration (integer cents across four modules), planning stated', expect: 'complex',
    prompt: 'This is a cross-cutting architectural migration across four tightly coupled modules (src/parse, src/rules, src/format and src/pipeline), and the invariant is strict: all money must be integer cents end to end, with exact amounts as README.md describes. It needs careful planning and supervision: first decide the new data shapes and interfaces, then migrate the modules in dependency order and update every caller, then check the exact amounts in the README yourself. Run pipeline.test.js before finishing.' },
  PX: { ...C2, id: 'PX', title: 'five large independent modules + entry, scope stated', expect: 'parallel',
    prompt: C2.prompt + ' Each of the five modules is a large, production-grade implementation (several hundred lines each, with extensive edge-case handling and its own test file); they share no code and can be written completely independently of each other.' },
}
