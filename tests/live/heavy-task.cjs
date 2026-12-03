'use strict'

/**
 * The HEAVY live task for the Nova Parallel comparison: three independent, individually substantial modules (semver, csv, lru) plus an entry
 * point that needs all three. Per-module work is large enough that a worker's fixed per-session overhead (reading the README, orienting,
 * running tests) is a small share of its time, which is the regime where running workers concurrently could pay off. The acceptance script is
 * HIDDEN from workers and the orchestrator (they only get the README and one small basic test per module). It is validated against a
 * reference implementation in tests/live/heavy-task.reference (see NexusNovaParallel.HeavyTaskValidation.Tests.cjs).
 */

const README = `Implement three independent modules and an entry point.

1. semver.js exports compare(a, b) and satisfies(version, range).
   compare: Semantic Versioning 2.0.0 precedence. A version is MAJOR.MINOR.PATCH with optional -PRERELEASE and +BUILD (numeric parts have no leading zeros; no leading "v").
   Returns -1, 0 or 1. Build metadata is ignored. A version with a prerelease has LOWER precedence than the same version without one. Prerelease identifiers (separated by ".") are compared
   left to right: numeric identifiers numerically, alphanumeric identifiers lexically in ASCII order, a numeric identifier is always lower than an alphanumeric one, and when all preceding
   identifiers are equal the version with MORE identifiers is higher. Throws TypeError for any string that is not a valid version.
   satisfies: range is one or more comparator sets separated by "||"; the version satisfies the range if it satisfies ANY set. A set is space-separated comparators that must ALL hold.
   Comparators: "1.2.3" or "=1.2.3" (equal), ">1.2.3", ">=1.2.3", "<1.2.3", "<=1.2.3", "^1.2.3" (>=1.2.3 and <2.0.0; for major 0: ^0.2.3 is >=0.2.3 <0.3.0 and ^0.0.3 is >=0.0.3 <0.0.4),
   "~1.2.3" (>=1.2.3 <1.3.0). All comparisons use compare(). An invalid version or comparator throws TypeError.

2. csv.js exports parse(text) and stringify(rows).
   parse: RFC 4180. Fields are separated by ",", records by CRLF or LF. A field may be enclosed in double quotes; then it may contain commas, CR, LF and quotes written as "".
   A final record terminator is optional and does not create an extra empty record. parse("") returns []. A quoted empty field "" is the empty string. An unterminated quote throws SyntaxError.
   Returns an array of arrays of strings.
   stringify: rows is an array of arrays of values; every value is converted with String(), null and undefined become the empty string. A field is wrapped in double quotes if it contains a comma,
   a double quote, CR or LF, and its quotes are doubled. Records are joined with "\\r\\n" and there is NO trailing terminator. stringify([]) is "".

3. lru.js exports the class LRU. new LRU(maxSize, options). maxSize must be a positive integer, otherwise throw RangeError. options.ttlMs (optional, positive number) and options.now
   (optional function returning milliseconds; default Date.now).
   set(key, value): insert or update and mark the key most recently used; when the number of live entries would exceed maxSize, evict the least recently used live entry (that counts as one eviction).
   get(key): returns the value or undefined; a hit marks the key most recently used; counts a hit or a miss. has(key): true if the key is present and not expired; it changes neither recency nor stats.
   delete(key): returns true if it removed a live entry. size: the number of live entries (expired entries are not counted). An entry expires when now() - (time of its last set) >= ttlMs.
   An expired entry found by get counts as a miss and is removed (this is not an eviction). stats() returns a copy {hits, misses, evictions}.

4. index.js exports semver (the semver.js module object), csv (the csv.js module object) and LRU (the class).
`
const FILES = {
  'README.md': README, 'index.js': 'module.exports = {}\n',
  'semver.test.js': "const { compare } = require('./semver.js')\nif (compare('1.2.3', '1.2.4') !== -1) { console.error('FAIL: ' + compare('1.2.3', '1.2.4')); process.exit(1) }\nconsole.log('ok: basic semver')\n",
  'csv.test.js': "const { parse } = require('./csv.js')\nconst r = parse('a,b\\n1,2')\nif (JSON.stringify(r) !== '[[\"a\",\"b\"],[\"1\",\"2\"]]') { console.error('FAIL: ' + JSON.stringify(r)); process.exit(1) }\nconsole.log('ok: basic csv')\n",
  'lru.test.js': "const { LRU } = require('./lru.js')\nconst c = new LRU(2); c.set('a', 1)\nif (c.get('a') !== 1) { console.error('FAIL'); process.exit(1) }\nconsole.log('ok: basic lru')\n",
}

// The hidden acceptance script (a single `node -e` program). Counts assertions; prints the completion marker only if every one holds.
const ACCEPT = String.raw`
const S=require('./semver.js'),C=require('./csv.js'),L=require('./lru.js'),idx=require('./index.js');let n=0
const eq=(a,b,l)=>{n++;if(JSON.stringify(a)!==JSON.stringify(b)){console.error('FAIL '+l+' got '+JSON.stringify(a)+' want '+JSON.stringify(b));process.exit(1)}}
const throws=(fn,T,l)=>{n++;let ok=false;try{fn()}catch(e){ok=e instanceof T}if(!ok){console.error('FAIL '+l+' should throw '+T.name);process.exit(1)}}
// semver.compare
for(const [a,b,w] of [['1.0.0','2.0.0',-1],['2.0.0','1.9.9',1],['1.2.3','1.2.3',0],['1.0.0','1.0.0+build.5',0],['1.0.0-alpha','1.0.0',-1],['1.0.0','1.0.0-rc.1',1],['1.0.0-alpha','1.0.0-alpha.1',-1],['1.0.0-alpha.1','1.0.0-alpha.beta',-1],['1.0.0-alpha.beta','1.0.0-beta',-1],['1.0.0-beta','1.0.0-beta.2',-1],['1.0.0-beta.2','1.0.0-beta.11',-1],['1.0.0-beta.11','1.0.0-rc.1',-1],['1.0.0-2','1.0.0-10',-1],['1.0.0-a','1.0.0-B',1],['0.0.1','0.0.2',-1],['10.0.0','9.0.0',1],['1.10.0','1.9.0',1]])eq(S.compare(a,b),w,'compare '+a+' '+b)
eq(S.compare('1.0.0-alpha.1','1.0.0-alpha.1+x'),0,'build ignored on prerelease')
for(const bad of ['1.0','v1.0.0','01.0.0','1.0.0-','1.0.0-01','1.0.0+','a.b.c','',' 1.0.0','1.0.0.0'])throws(()=>S.compare(bad,'1.0.0'),TypeError,'compare invalid '+JSON.stringify(bad))
// semver.satisfies
for(const [v,r,w] of [['1.2.3','1.2.3',true],['1.2.3','=1.2.3',true],['1.2.4','1.2.3',false],['1.2.4','>1.2.3',true],['1.2.3','>1.2.3',false],['1.2.3','>=1.2.3',true],['1.2.2','>=1.2.3',false],['1.2.2','<1.2.3',true],['1.2.3','<1.2.3',false],['1.2.3','<=1.2.3',true],['1.9.9','^1.2.3',true],['2.0.0','^1.2.3',false],['1.2.2','^1.2.3',false],['0.2.9','^0.2.3',true],['0.3.0','^0.2.3',false],['0.0.3','^0.0.3',true],['0.0.4','^0.0.3',false],['1.2.9','~1.2.3',true],['1.3.0','~1.2.3',false],['1.2.2','~1.2.3',false],['1.5.0','>=1.2.0 <2.0.0',true],['2.0.0','>=1.2.0 <2.0.0',false],['1.1.0','>=1.2.0 <2.0.0',false],['3.0.0','^1.0.0 || ^3.0.0',true],['2.0.0','^1.0.0 || ^3.0.0',false],['1.0.0','<1.0.0 || >=1.0.0 <1.1.0',true],['1.0.0-rc.1','<1.0.0',true],['1.0.0-rc.1','>=1.0.0-beta',true]])eq(S.satisfies(v,r),w,'satisfies '+v+' '+r)
throws(()=>S.satisfies('x','1.0.0'),TypeError,'satisfies bad version');throws(()=>S.satisfies('1.0.0','>>1.0.0'),TypeError,'satisfies bad comparator');throws(()=>S.satisfies('1.0.0','^1.x'),TypeError,'satisfies bad range')
// csv.parse
eq(C.parse(''),[],'parse empty');eq(C.parse('a,b,c'),[['a','b','c']],'parse one record');eq(C.parse('a,b\n1,2\n'),[['a','b'],['1','2']],'parse trailing LF');eq(C.parse('a,b\r\n1,2\r\n'),[['a','b'],['1','2']],'parse CRLF')
eq(C.parse('a,b\n1,2'),[['a','b'],['1','2']],'parse no trailing terminator');eq(C.parse('"a,b",c'),[['a,b','c']],'parse quoted comma');eq(C.parse('"he said ""hi""",x'),[['he said "hi"','x']],'parse escaped quote')
eq(C.parse('"line1\nline2",x'),[['line1\nline2','x']],'parse quoted LF');eq(C.parse('"a\r\nb",x\r\n'),[['a\r\nb','x']],'parse quoted CRLF');eq(C.parse('a,,c'),[['a','','c']],'parse empty middle');eq(C.parse(',,'),[['','','']],'parse all empty')
eq(C.parse('"",x'),[['','x']],'parse quoted empty');eq(C.parse('a,b\n\n1,2'),[['a','b'],[''],['1','2']],'parse blank record');eq(C.parse('x'),[['x']],'parse single field');eq(C.parse('a,b,'),[['a','b','']],'parse trailing comma')
throws(()=>C.parse('"abc'),SyntaxError,'parse unterminated');throws(()=>C.parse('a,"b'),SyntaxError,'parse unterminated 2')
// csv.stringify
eq(C.stringify([]),'','stringify empty');eq(C.stringify([['a','b'],['1','2']]),'a,b\r\n1,2','stringify basic');eq(C.stringify([['a,b','c']]),'"a,b",c','stringify comma');eq(C.stringify([['he said "hi"']]),'"he said ""hi"""','stringify quote')
eq(C.stringify([['l1\nl2']]),'"l1\nl2"','stringify LF');eq(C.stringify([['l1\r\nl2']]),'"l1\r\nl2"','stringify CRLF');eq(C.stringify([[null,undefined,0,false,'x']]),',,0,false,x','stringify values');eq(C.stringify([['']]),'','stringify empty field')
for(const rows of [[['a','b'],['1','2']],[['a,b','"q"','l\nm']],[['',''],['x','']],[['x']]])eq(C.parse(C.stringify(rows)),rows,'csv round trip '+JSON.stringify(rows))
// lru
throws(()=>new L.LRU(0),RangeError,'lru 0');throws(()=>new L.LRU(-1),RangeError,'lru -1');throws(()=>new L.LRU(1.5),RangeError,'lru 1.5');throws(()=>new L.LRU('2'),RangeError,'lru string');throws(()=>new L.LRU(),RangeError,'lru none')
let c=new L.LRU(2);c.set('a',1);c.set('b',2);eq(c.size,2,'lru size');eq(c.get('a'),1,'lru get a');c.set('c',3);eq(c.has('b'),false,'lru b evicted (a was used)');eq(c.has('a'),true,'lru a kept');eq(c.get('b'),undefined,'lru miss');eq(c.stats(),{hits:1,misses:1,evictions:1},'lru stats 1')
c=new L.LRU(2);c.set('a',1);c.set('b',2);c.has('a');c.set('c',3);eq(c.has('a'),false,'lru has() does not refresh recency (a evicted)');eq(c.stats(),{hits:0,misses:0,evictions:1},'lru has() does not touch stats')
c=new L.LRU(2);c.set('a',1);c.set('b',2);c.set('a',10);c.set('c',3);eq(c.get('a'),10,'lru update refreshes and replaces');eq(c.has('b'),false,'lru b evicted after a update');eq(c.size,2,'lru size after update')
c=new L.LRU(2);c.set('a',1);eq(c.delete('a'),true,'lru delete live');eq(c.delete('a'),false,'lru delete gone');eq(c.size,0,'lru size after delete');eq(c.stats().evictions,0,'lru delete is not an eviction')
let t=1000;c=new L.LRU(3,{ttlMs:100,now:()=>t});c.set('a',1);t=1099;eq(c.has('a'),true,'ttl not yet');eq(c.get('a'),1,'ttl get live');t=1100;eq(c.has('a'),false,'ttl expired at boundary');eq(c.size,0,'ttl expired not counted');eq(c.get('a'),undefined,'ttl expired get misses');eq(c.stats(),{hits:1,misses:1,evictions:0},'ttl expiry is a miss, not an eviction')
t=2000;c=new L.LRU(3,{ttlMs:100,now:()=>t});c.set('a',1);t=2050;c.set('a',2);t=2120;eq(c.get('a'),2,'ttl reset by set');t=2150;eq(c.has('a'),false,'ttl after reset')
t=3000;c=new L.LRU(2,{ttlMs:100,now:()=>t});c.set('a',1);t=3200;c.set('b',2);c.set('c',3);eq(c.stats().evictions,0,'expired entry makes room without an eviction');eq(c.size,2,'ttl room size');eq(c.has('b')&&c.has('c'),true,'ttl room contents')
const s0=c.stats();s0.hits=99;eq(c.stats().hits===99,false,'stats returns a copy')
// index
eq([typeof idx.semver.compare,typeof idx.csv.parse,typeof idx.LRU],['function','function','function'],'index exports');eq([idx.semver===S,idx.csv===C,idx.LRU===L.LRU],[true,true,true],'index re-exports the same objects')
console.log('TESTS DONE: '+n+' passed')`

const nodeSpec = (id, over) => ({ id, dependsOn: [], paths: [], weight: 1, ...over })
const terse = (n, file, test) => 'Read README.md item ' + n + ' and implement ' + file + '. The basic test is `node ' + test + '`; run it, and handle every rule in the README. Touch only ' + file + '.'
/** `terse: true` gives every node the same level of instruction detail as the Complex worker prompt (no extra self-test demand): the instruction-controlled arm. */
const FIXED_PLAN = (options = {}) => JSON.stringify({ summary: 'Implement semver, csv and lru independently, then wire them into index.js.', acceptance: ['every module follows README.md', 'index.js exports semver, csv and LRU'], risks: ['subtle edge cases in each README spec'], nodes: [
  nodeSpec('semver', { title: 'semver.js', paths: ['semver.js'], weight: 2, brief: options.terse ? terse(1, 'semver.js', 'semver.test.js') : 'Read README.md item 1 and implement semver.js (compare and satisfies). The basic test is `node semver.test.js`; run it, then write and run your own additional checks for every rule in the README (prerelease ordering, build metadata, invalid input throwing TypeError, ^ and ~ including 0.x, || and space-separated sets). Touch only semver.js (plus scratch files you delete).' }),
  nodeSpec('csv', { title: 'csv.js', paths: ['csv.js'], weight: 2, brief: options.terse ? terse(2, 'csv.js', 'csv.test.js') : 'Read README.md item 2 and implement csv.js (parse and stringify). The basic test is `node csv.test.js`; run it, then write and run your own additional checks for every rule in the README (quotes, CRLF/LF, embedded newlines, empty fields, optional final terminator, SyntaxError on an unterminated quote, round trips). Touch only csv.js (plus scratch files you delete).' }),
  nodeSpec('lru', { title: 'lru.js', paths: ['lru.js'], weight: 2, brief: options.terse ? terse(3, 'lru.js', 'lru.test.js') : 'Read README.md item 3 and implement lru.js (class LRU). The basic test is `node lru.test.js`; run it, then write and run your own additional checks for every rule in the README (recency, has() not refreshing, eviction counting, ttl with the injected clock, expiry as a miss, size ignoring expired entries, stats copy, RangeError). Touch only lru.js (plus scratch files you delete).' }),
  nodeSpec('entry', { title: 'index.js', dependsOn: ['semver', 'csv', 'lru'], paths: ['index.js'], weight: 1, brief: 'Read README.md item 4. The three modules already exist in your copy. Make index.js export semver (the module object of semver.js), csv (the module object of csv.js) and LRU (the class from lru.js). Check with node -e. Touch only index.js.' }),
] })
const PROMPT = 'Read README.md and implement what it asks: the three modules semver.js, csv.js and lru.js and the entry point index.js. A basic test exists for each module (node <module>.test.js); make them pass and handle every rule in the README, including the edge cases the basic tests do not cover.'

module.exports = { FILES, ACCEPT, FIXED_PLAN, PROMPT, README }
