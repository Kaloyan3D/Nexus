'use strict'
// Shared helpers of the calibration corpus. A task is plain data:
//   { id, set: 'dev'|'heldout', family, title, files (the repository snapshot a worker sees), prompt, accept (HIDDEN acceptance script, one `node -e` program),
//     reference (files that make it pass), mutants [{file, from, to}], budget {totalRequests,totalTokens}, constraints }
// Object comparisons are KEY-ORDER-INSENSITIVE unless a README claim specifies the order (then the assertion compares the serialized string). README claims are NUMBERED ("1.", "2." ...) and every hidden assertion label starts with "§<n>" naming the README claim it checks:
// the corpus test fails if a label names a claim that does not exist or a claim has no assertion, so nothing is asserted that the README does not state.
const MARK = "\nconsole.log('TESTS DONE: '+n+' passed')"
const HELPERS = "let n=0;const canon=(v)=>Array.isArray(v)?v.map(canon):v&&typeof v==='object'?Object.fromEntries(Object.keys(v).sort().map((k)=>[k,canon(v[k])])):v;const eq=(a,b,l)=>{n++;if(JSON.stringify(canon(a))!==JSON.stringify(canon(b))){console.error('FAIL '+l+' got '+JSON.stringify(a)+' want '+JSON.stringify(b));process.exit(1)}};const throws=(fn,T,l)=>{n++;let ok=false;try{fn()}catch(e){ok=e instanceof T}if(!ok){console.error('FAIL '+l+' should throw '+T.name);process.exit(1)}};const rejects=async(p,T,l)=>{n++;let ok=false;try{await p}catch(e){ok=e instanceof T}if(!ok){console.error('FAIL '+l+' should reject with '+T.name);process.exit(1)}};"
const DEFAULT_BUDGET = Object.freeze({ totalRequests: 150, totalTokens: 3000000 })
const CONSTRAINTS = 'Node.js only, no network, no package installation; the worker edits only its workspace through the confined tools; verification is the independent N03 pipeline (hidden acceptance check plus the independent reviewer).'
const script = (body, async) => HELPERS + (async ? '(async()=>{' + body + MARK + '})().catch((e)=>{console.error("FAIL "+(e&&e.stack||e));process.exit(1)})' : body + MARK)
module.exports = { MARK, HELPERS, DEFAULT_BUDGET, CONSTRAINTS, script }
