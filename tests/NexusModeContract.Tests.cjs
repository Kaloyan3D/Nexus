'use strict'
// NexusModeContract.Tests.cjs — the @nexus/mode-selector client contract on DSH 0.2.x.
// The selector now speaks to the supported Remote namespaces (`remote.agentPresets`,
// `remote.settings`, each an injectable service) instead of the 0.1.x
// `connection.api` bridge. A host-confirmed preset reaches the session summary
// through the host's session projection (`projectionValues.agentPreset`), which
// the fake host below pushes exactly as the real one does.
const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const vm = require('node:vm')
async function main() {
  let plugin
  // The default for NEW sessions is saved through the Nexus-owned route (DSH 0.2 pins the preset
  // registry from the home patch, so its settings namespace refuses writes).
  const fetchCalls = []
  const novaBound = new Set()
  const fetchStub = async (url, init) => {
    const body = JSON.parse((init && init.body) || '{}')
    if (String(url).startsWith('/nexus/nova-chat/conversation')) {
      if (init && init.method === 'POST') { if (body.enabled) novaBound.add(body.sessionId); else novaBound.delete(body.sessionId) }
      return { ok: true, status: 200, json: async () => ({ ok: true, data: { nova: novaBound.has(body.sessionId) } }) }
    }
    fetchCalls.push({ url, method: init && init.method, body }); return { ok: true, status: 200 }
  }
  const NOVA = '__nexus-nova'
  vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../ui/nexus-mode-selector/lib/client.js'),'utf8'),{fetch:fetchStub,window:{__ModuleLoader__:{load(def){plugin=def.factory(()=>({}))}}}})
  let current = {current:'s',byId:{s:{id:'s',blank:true,projectionValues:{agentPreset:'aih-engineering'}}}}
  const subscribers = new Set(), calls = [], registered = [], settingsWrites = []
  let failLoad = false, rejectSelection = false
  const project = (id, preset) => {
    current = {...current, byId: {...current.byId, [id]: {...current.byId[id], projectionValues: {agentPreset: preset}}}}
    for (const fn of [...subscribers]) fn()
  }
  const agentPresets = {
    async list(...args){ assert.equal(args.length, 0); if (failLoad) throw new Error('offline'); return {ok:true,value:{presets:[{id:'aih-engineering',name:'Normal Engineering',isDefault:true},{id:'aih-nova-worker',name:'Nexus Nova'}]}} },
    async select(sessionId, preset){ assert.equal(typeof sessionId,'string'); assert.equal(typeof preset,'string'); calls.push({sessionId, agentPreset: preset}); if (rejectSelection) return {ok:false,error:{message:'refused',details:{}}}; project(sessionId, preset); return {ok:true,value:preset} },
  }
  const settings = {
    async update(...args){ assert.equal(args.length, 3, 'DSH 0.2 Remote settings.update takes (ns, patch, expectedRevision) and rejects other arity'); const [ns, patch] = args; assert.equal(args[2], undefined, 'unconditional merge'); settingsWrites.push({ns, patch}); assert.equal(ns,'agent-preset-registry'); assert.ok(typeof patch.selectedDefault === 'string'); return {ok:true,value:{}} },
  }
  const scope = {
    slots:{inject(_name,fn){return fn()},register(spec,component){registered.push({spec,component});return ()=>{}}},
    remote:{$on(){return ()=>{}}, agentPresets, settings},
    'remote.agentPresets': agentPresets, 'remote.settings': settings,
    sessions:{list:{getSnapshot:()=>current,subscribe(fn){subscribers.add(fn);return ()=>subscribers.delete(fn)}}},
    modelDirectories:{directoryFor(){return {load:async()=>{},select:async()=>{},store:{getSnapshot:()=>({current:null})}}}},
    inject(names,fn){if(names.every(name=>Object.hasOwn(this,name)))fn(this)},
    get(name){return this[name]}, provide(name,value){this[name]=value},effect(){}
  }
  plugin.apply(scope)
  assert.ok(scope.nexusModeState,'mode bridge must mount using the Remote namespace services DSH 0.2.x provides')
  const seat = registered.find(e=>e.spec.name==='conversation.hero.agentPreset')
  assert.ok(seat)
  const controls=seat.spec.inject()
  await controls.load()
  assert.equal(scope.nexusModeState.getSnapshot().current,'aih-engineering')
  const settled=()=>new Promise(resolve=>setTimeout(resolve,20))
  await settled()
  const switching=controls.select(NOVA)
  assert.equal(scope.nexusModeState.getSnapshot().current,NOVA,'visible picker and bridge change before any RPC completes')
  await switching
  assert.equal(current.byId.s.projectionValues.agentPreset,'aih-nova-worker','host-confirmed preset reaches the session summary through the projection')
  assert.equal(scope.nexusModeState.getSnapshot().current,NOVA)
  assert.equal(fetchCalls.length,0,'Nova is never persisted as the default mode')
  await controls.select('aih-engineering')
  assert.equal(current.byId.s.projectionValues.agentPreset,'aih-engineering')
  assert.equal(settingsWrites.length, 0, 'the refused DSH preset-registry settings namespace is no longer written')
  assert.ok(fetchCalls.length >= 1 && fetchCalls[fetchCalls.length-1].url === '/nexus/mode-default.json' && fetchCalls[fetchCalls.length-1].method === 'POST' && fetchCalls[fetchCalls.length-1].body.preset === 'aih-engineering', 'the chosen mode is persisted through the Nexus default-mode route')
  // A host refusal (DSH 0.2.2-rc.1 rejects re-binding a session's preset scope a second time) must leave the
  // picker showing the session's REAL preset with the error, and must not retry on later session updates.
  rejectSelection=true
  const beforeRefusal=calls.length
  await controls.select(NOVA)
  assert.equal(calls.length,beforeRefusal+1,'exactly one refused attempt')
  assert.equal(scope.nexusModeState.getSnapshot().current,'aih-engineering','the picker reverts to the preset the session really carries')
  assert.ok(scope.nexusModeState.getSnapshot().error,'the refusal is visible')
  assert.equal(novaBound.has('s'),false,'a refused switch leaves no Nova binding behind')
  project('s','aih-engineering')
  await settled()
  assert.equal(calls.length,beforeRefusal+1,'a refused stage is not retried on every session update')
  rejectSelection=false
  current={current:undefined,byId:{}}
  const before=calls.length
  await controls.select(NOVA)
  assert.equal(calls.length,before,'no RPC selection before a session exists')
  assert.equal(scope.nexusModeState.getSnapshot().current,NOVA)
  await controls.select('aih-deepseek')
  assert.equal(scope.nexusModeState.getSnapshot().current,NOVA,'the removed DeepSeek Only mode cannot be selected')
  assert.ok(!scope.nexusModeState.getSnapshot().options.some(o=>o.id==='aih-deepseek'))
  failLoad=true
  await controls.load()
  assert.match(scope.nexusModeState.getSnapshot().error,/offline/,'transport rejection is shown rather than an unhandled promise')
  console.log('PASS: mode selector Remote-namespace contract, synchronous bridge and session projection')
}
module.exports=main
if(require.main===module)main().catch(error=>{console.error(error);process.exitCode=1})
