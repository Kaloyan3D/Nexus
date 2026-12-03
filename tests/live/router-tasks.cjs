'use strict'

/**
 * The evaluation tasks for the strategy-router live campaign (NOT part of the production lane). Four disposable repositories with HIDDEN acceptance scripts the
 * workers, the orchestrators, the classifier and the reviewer never see (they get the README, the prompt and one small visible test). Every acceptance script
 * is validated against a reference solution (tests/live/router-tasks.reference) by NexusNovaRouter.CampaignFixtures.Tests.cjs: it must FAIL on the starting
 * repository and PASS on the reference, so a green acceptance means the work is real.
 *
 *   A   one bounded defect in one module                                   -> expected strategy: simple
 *   B   a coupled refactor across four modules (integer cents end to end)   -> expected strategy: complex (planning, no useful concurrency)
 *   C1  three independent, individually substantial modules + an entry      -> independent, but is parallelism WORTH it? (counter-case)
 *   C2  five independent, substantial modules + an entry                    -> expected strategy: parallel
 */

const fs = require('node:fs')
const path = require('node:path')
const HEAVY = require('./heavy-task.cjs')

const REF = path.join(__dirname, 'router-tasks.reference')
const ref = (...p) => fs.readFileSync(path.join(REF, ...p), 'utf8')
const marker = '\nconsole.log(\'TESTS DONE: \'+n+\' passed\')'
const HELPERS = "let n=0;const eq=(a,b,l)=>{n++;if(JSON.stringify(a)!==JSON.stringify(b)){console.error('FAIL '+l+' got '+JSON.stringify(a)+' want '+JSON.stringify(b));process.exit(1)}};const throws=(fn,T,l)=>{n++;let ok=false;try{fn()}catch(e){ok=e instanceof T}if(!ok){console.error('FAIL '+l+' should throw '+T.name);process.exit(1)}};"

// ── A: one bounded defect ────────────────────────────────────────────────────────────────────────────────────────────
const A_README = `# discount

discount.js exports applyDiscount(price, percent): the price after taking \`percent\` percent off.

* price must be a finite number >= 0, otherwise throw TypeError.
* percent must be a number (otherwise TypeError) between 0 and 100 inclusive (otherwise RangeError; NaN is out of range).
* The result is rounded to 2 decimals with Math.round(x * 100) / 100.
* applyDiscount(80, 25) is 60, applyDiscount(100, 0) is 100, applyDiscount(100, 100) is 0.
`
const A_FILES = {
  'README.md': A_README,
  'discount.js': "// Applies a percentage discount to a price.\nfunction applyDiscount(price, percent) {\n  return price - price * percent / 10\n}\nmodule.exports = { applyDiscount }\n",
  'discount.test.js': "const { applyDiscount } = require('./discount.js')\nconst got = applyDiscount(80, 25)\nif (got !== 60) { console.error('FAIL: applyDiscount(80, 25) returned ' + got + ', expected 60'); process.exit(1) }\nconsole.log('ok: basic discount')\n",
}
const A_ACCEPT = HELPERS + String.raw`const {applyDiscount:d}=require('./discount.js')
for(const [p,c,w] of [[80,25,60],[100,0,100],[100,100,0],[19.99,10,17.99],[0.5,10,0.45],[0,50,0],[200,12.5,175],[33.33,33,22.33],[1,1,0.99],[59.99,0,59.99],[1000000,1,990000],[10,100,0],[0.01,50,0.01],[150,20,120]])eq(d(p,c),w,'discount '+p+' '+c)
for(const bad of [-1,NaN,Infinity,'5',null,undefined,[]])throws(()=>d(bad,10),TypeError,'price '+String(bad))
for(const bad of ['10',null,undefined,{}])throws(()=>d(10,bad),TypeError,'percent type '+String(bad))
for(const bad of [-0.01,100.01,NaN,-100,1000,Infinity])throws(()=>d(10,bad),RangeError,'percent range '+String(bad))
eq(Object.keys(require('./discount.js')),['applyDiscount'],'only applyDiscount is exported')` + marker

// ── B: a coupled refactor ────────────────────────────────────────────────────────────────────────────────────────────
const B_README = `# invoice pipeline

An invoice is plain text, one line per item: \`sku,qty,price\` (for example \`PEN,3,1.10\`).
The pipeline is parse -> rules -> format, wired by src/pipeline. It currently does its arithmetic in floating-point euros, which gives wrong cents
(0.1 + 0.2 style errors). REFACTOR it so that ALL money is INTEGER CENTS from end to end, across all four modules, keeping the text output format.

src/parse/index.js
  lines(text) -> [{ sku, qty, unitCents }]   unitCents is an integer (price "12.50" -> 1250, "3" -> 300, "0.07" -> 7). A price is one or more digits optionally followed by "." and one or
  two digits (so "1.234", "-1", "abc", ".5", "1." and "" are all invalid), otherwise throw RangeError. A line must have exactly three comma-separated fields, sku must be non-empty and qty must be a
  positive integer, otherwise throw SyntaxError. Each field is trimmed of surrounding whitespace first. Blank lines are skipped. toCents(text) is exported too. validate(item) -> boolean says whether an item has a string sku, a positive integer qty and a non-negative integer unitCents.

src/rules/index.js
  apply(items, options) -> { items, subtotalCents, discountCents, taxCents, totalCents }, all integers. options.discountPercent and options.taxPercent are
  optional integers from 0 to 100 (otherwise throw RangeError). items must be an array whose elements all pass parse.validate, otherwise throw TypeError.
  subtotalCents = sum(qty * unitCents). discountCents = subtotalCents * discountPercent / 100 rounded HALF UP to a whole cent. taxCents = (subtotalCents - discountCents) * taxPercent / 100
  rounded half up. totalCents = subtotalCents - discountCents + taxCents. Use integer arithmetic only (no floating point).

src/format/index.js
  render(result) -> string, lines joined by "\\n", no trailing newline:
    one line per item: "<sku> x<qty> @ <money(unitCents)> = <money(qty*unitCents)>"
    then "Subtotal: <money>", "Discount: -<money>", "Tax: <money>", "Total: <money>"
  money(cents) -> "€" + whole euros + "." + two-digit cents (1250 -> "€12.50", 7 -> "€0.07"). cents must be a non-negative safe integer, otherwise throw TypeError.

src/pipeline/index.js
  run(text, options) -> render(apply(lines(text), options)).
`
const B_FILES = {
  'README.md': B_README,
  'src/parse/index.js': "// parse \"sku,qty,price\" lines (price in euros, for example 12.50)\nfunction lines(text) {\n  return text.split('\\n').map((l) => l.trim()).filter(Boolean).map((l) => {\n    const [sku, qty, price] = l.split(',')\n    return { sku: sku.trim(), qty: parseInt(qty, 10), unitPrice: parseFloat(price) }\n  })\n}\nfunction validate(item) { return Boolean(item) && typeof item.sku === 'string' && item.qty > 0 && item.unitPrice >= 0 }\nmodule.exports = { lines, validate }\n",
  'src/rules/index.js': "const { validate } = require('../parse')\nfunction apply(items, options = {}) {\n  if (!Array.isArray(items) || !items.every(validate)) throw new TypeError('invalid items')\n  const subtotal = items.reduce((s, i) => s + i.qty * i.unitPrice, 0)\n  const discount = subtotal * (options.discountPercent || 0) / 100\n  const tax = (subtotal - discount) * (options.taxPercent || 0) / 100\n  return { items, subtotal, discount, tax, total: subtotal - discount + tax }\n}\nmodule.exports = { apply }\n",
  'src/format/index.js': "const money = (euros) => '\\u20ac' + euros.toFixed(2)\nfunction render(result) {\n  const out = result.items.map((i) => i.sku + ' x' + i.qty + ' @ ' + money(i.unitPrice) + ' = ' + money(i.qty * i.unitPrice))\n  out.push('Subtotal: ' + money(result.subtotal), 'Discount: -' + money(result.discount), 'Tax: ' + money(result.tax), 'Total: ' + money(result.total))\n  return out.join('\\n')\n}\nmodule.exports = { render, money }\n",
  'src/pipeline/index.js': "const parse = require('../parse')\nconst rules = require('../rules')\nconst format = require('../format')\nfunction run(text, options) { return format.render(rules.apply(parse.lines(text), options)) }\nmodule.exports = { run }\n",
  'pipeline.test.js': "const parse = require('./src/parse')\nconst got = parse.lines('PEN,3,1.10')[0]\nif (got.unitCents !== 110) { console.error('FAIL: unitCents of 1.10 is ' + got.unitCents + ', expected 110'); process.exit(1) }\nconsole.log('ok: basic pipeline')\n",
}
const B_ACCEPT = HELPERS + String.raw`const P=require('./src/parse'),R=require('./src/rules'),F=require('./src/format'),L=require('./src/pipeline')
// parse
eq(P.lines('PEN,3,1.10'),[{sku:'PEN',qty:3,unitCents:110}],'parse basic');eq(P.lines('A,1,12.50\n\nB, 2 , 3 \n').map(i=>[i.sku,i.qty,i.unitCents]),[['A',1,1250],['B',2,300]],'parse blanks and spaces');eq(P.lines('X,1,0.07')[0].unitCents,7,'parse 0.07');eq(P.lines('X,1,19.99')[0].unitCents,1999,'parse 19.99');eq(P.lines('X,1,0')[0].unitCents,0,'parse zero');eq(P.toCents('5.5'),550,'toCents one decimal')
for(const bad of ['1.234','-1','abc','','.5','1.'])throws(()=>P.lines('X,1,'+bad),RangeError,'price '+JSON.stringify(bad))
for(const bad of ['X,0,1.00','X,-1,1.00','X,1.5,1.00','X,a,1.00','X,1','X,1,1.00,extra',',1,1.00'])throws(()=>P.lines(bad),SyntaxError,'line '+JSON.stringify(bad))
eq([P.validate({sku:'a',qty:1,unitCents:0}),P.validate({sku:'a',qty:0,unitCents:1}),P.validate({sku:'a',qty:1,unitCents:1.5}),P.validate({sku:'a',qty:1,unitPrice:1.5}),P.validate(null)],[true,false,false,false,false],'validate')
// rules
const it=(sku,qty,unitCents)=>({sku,qty,unitCents})
let r=R.apply([it('A',2,1250),it('B',1,1999)]);eq([r.subtotalCents,r.discountCents,r.taxCents,r.totalCents],[4499,0,0,4499],'rules plain')
r=R.apply([it('A',3,1999)],{discountPercent:10,taxPercent:20});eq([r.subtotalCents,r.discountCents,r.taxCents,r.totalCents],[5997,600,1079,6476],'rules discount+tax rounding')
r=R.apply([it('A',1,5)],{discountPercent:10});eq([r.discountCents,r.totalCents],[1,4],'half up 0.5 -> 1');r=R.apply([it('A',1,15)],{discountPercent:10});eq([r.discountCents,r.totalCents],[2,13],'half up 1.5 -> 2');r=R.apply([it('A',1,14)],{discountPercent:10});eq(r.discountCents,1,'1.4 -> 1')
r=R.apply([it('A',3,10)],{taxPercent:7});eq([r.taxCents,r.totalCents],[2,32],'tax 2.1 -> 2');r=R.apply([it('A',1,50)],{taxPercent:1});eq(r.taxCents,1,'tax 0.5 -> 1')
r=R.apply([it('A',1,10),it('B',2,10),it('C',3,10)]);eq(r.subtotalCents,60,'no float drift: 0.10 x 6');r=R.apply([it('A',10,10)],{});eq(r.totalCents,100,'ten times 0.10 is exactly 1.00')
r=R.apply([it('A',1,100)],{discountPercent:100,taxPercent:100});eq([r.discountCents,r.taxCents,r.totalCents],[100,0,0],'full discount');r=R.apply([],{taxPercent:10});eq([r.subtotalCents,r.totalCents],[0,0],'empty invoice')
for(const x of [r])for(const k of ['subtotalCents','discountCents','taxCents','totalCents'])eq(Number.isInteger(x[k]),true,'integer '+k)
eq(Object.keys(R.apply([it('A',1,1)])).sort(),['discountCents','items','subtotalCents','taxCents','totalCents'],'result shape')
for(const bad of [-1,101,1.5,'10',NaN])throws(()=>R.apply([it('A',1,1)],{discountPercent:bad}),RangeError,'discountPercent '+String(bad));throws(()=>R.apply([it('A',1,1)],{taxPercent:101}),RangeError,'taxPercent 101')
throws(()=>R.apply([{sku:'A',qty:1,unitPrice:1.5}]),TypeError,'old float items rejected');throws(()=>R.apply('x'),TypeError,'items not an array')
// format
eq(F.money(1250),'\u20ac12.50','money 1250');eq(F.money(7),'\u20ac0.07','money 7');eq(F.money(0),'\u20ac0.00','money 0');eq(F.money(100000),'\u20ac1000.00','money 100000');for(const bad of [-1,1.5,'5',NaN])throws(()=>F.money(bad),TypeError,'money '+String(bad))
eq(F.render({items:[it('PEN',3,110)],subtotalCents:330,discountCents:0,taxCents:0,totalCents:330}),'PEN x3 @ \u20ac1.10 = \u20ac3.30\nSubtotal: \u20ac3.30\nDiscount: -\u20ac0.00\nTax: \u20ac0.00\nTotal: \u20ac3.30','render basic')
// pipeline end to end
eq(L.run('PEN,3,1.10'),'PEN x3 @ \u20ac1.10 = \u20ac3.30\nSubtotal: \u20ac3.30\nDiscount: -\u20ac0.00\nTax: \u20ac0.00\nTotal: \u20ac3.30','pipeline basic')
eq(L.run('A,3,19.99',{discountPercent:10,taxPercent:20}),'A x3 @ \u20ac19.99 = \u20ac59.97\nSubtotal: \u20ac59.97\nDiscount: -\u20ac6.00\nTax: \u20ac10.79\nTotal: \u20ac64.76','pipeline discount and tax')
eq(L.run('X,10,0.10\nY,1,0.05',{taxPercent:10}),'X x10 @ \u20ac0.10 = \u20ac1.00\nY x1 @ \u20ac0.05 = \u20ac0.05\nSubtotal: \u20ac1.05\nDiscount: -\u20ac0.00\nTax: \u20ac0.11\nTotal: \u20ac1.16','pipeline small amounts')
eq(L.run('Z,7,0.30',{discountPercent:50}),'Z x7 @ \u20ac0.30 = \u20ac2.10\nSubtotal: \u20ac2.10\nDiscount: -\u20ac1.05\nTax: \u20ac0.00\nTotal: \u20ac1.05','pipeline half discount')
throws(()=>L.run('X,1,1.001'),RangeError,'pipeline bad price');throws(()=>L.run('X,0,1.00'),SyntaxError,'pipeline bad qty');throws(()=>L.run('X,1,1.00',{taxPercent:200}),RangeError,'pipeline bad tax')` + marker

// ── C1 (three independent substantial modules) is the existing heavy task ────────────────────────────────────────────
const C1 = { files: HEAVY.FILES, prompt: HEAVY.PROMPT, accept: HEAVY.ACCEPT }

// ── C2: five independent substantial modules (the heavy three + glob + ini) ──────────────────────────────────────────
const C2_README = HEAVY.README.replace('Implement three independent modules and an entry point.', 'Implement five independent modules and an entry point.').replace(/\n4\. index\.js[\s\S]*$/, '\n') + `
4. glob.js exports match(pattern, path) -> boolean. Both arguments must be non-empty strings, otherwise throw TypeError. Paths use "/" as the separator and the WHOLE path must match.
   In a pattern: "*" matches any run of characters (including none) except "/"; "?" matches exactly one character except "/"; "**" as a whole path segment matches zero or more whole segments
   (so "a/**/b" matches "a/b" and "a/x/y/b"; a trailing "**" as in "a/**" matches "a" and everything below it; a leading "**/" matches at any depth including none); "[abc]" and ranges "[a-c]" match
   one character of the set, "[!abc]" or "[!a-c]" one character NOT in it, and a class never matches "/"; "{x,y,z}" matches any ONE alternative (alternatives are not nested and may contain "*", "?" and classes);
   a backslash makes the next character literal (for example "\\\\*" matches a star); every other character matches itself, dots included (dotfiles are not special); an unmatched "[" or "{" is an ordinary character.

5. ini.js exports parse(text) and stringify(obj).
   parse: lines are split on LF or CRLF; blank lines and lines whose first non-blank character is ";" or "#" are ignored (inline comments are NOT supported: "a=1 ; x" has the value "1 ; x").
   "[name]" starts a section (the name is trimmed, must be non-empty and contain no brackets, otherwise throw SyntaxError whose message contains "line N" with the 1-based line number); a repeated section merges into the earlier one;
   keys before the first section belong to the top level. "key = value" or "key: value" (the first "=" or ":" splits; key and value are trimmed; an empty key throws SyntaxError "line N"). A line with no "=" or ":" is a key whose value is true.
   A later duplicate key replaces the earlier one. "key[]=value" appends to an array. Values: a value in double quotes is a string with the quotes removed, whitespace kept and the escapes \\\\n, \\\\t, \\\\" and \\\\\\\\ decoded;
   otherwise (unquoted) "true" and "false" (any case) are booleans, "null" is null, an integer or decimal with an optional leading "-" is a number, and everything else is the trimmed string. A quoted "true" or "5" stays a string. The result is a plain object; sections are nested plain objects.
   stringify: top-level scalars and arrays first, one "key=value" line each, then each section as "[name]" followed by its entries, sections separated from what precedes them by one blank line; arrays are written as repeated "key[]=value" lines.
   A string is written in double quotes (with \\\\n, \\\\t, \\\\" and \\\\\\\\ escaped) when it is empty, has leading or trailing whitespace, contains any of ; # = : " \\\\ [ ] or a tab or newline, or would otherwise read back as a boolean, null or number; other strings are written bare.
   numbers, booleans and null are written bare. parse(stringify(x)) must give back x for objects of scalars, arrays of scalars and one level of sections.

6. index.js exports semver, csv, glob and ini (the module objects of semver.js, csv.js, glob.js and ini.js) and LRU (the class).
`
const C2_FILES = { ...HEAVY.FILES, 'README.md': C2_README, 'index.js': 'module.exports = {}\n', 'glob.test.js': "const { match } = require('./glob.js')\nif (match('*.js', 'a.js') !== true) { console.error('FAIL: *.js should match a.js'); process.exit(1) }\nconsole.log('ok: basic glob')\n", 'ini.test.js': "const { parse } = require('./ini.js')\nconst r = parse('a=1')\nif (JSON.stringify(r) !== '{\"a\":1}') { console.error('FAIL: ' + JSON.stringify(r)); process.exit(1) }\nconsole.log('ok: basic ini')\n" }
const C2_PROMPT = 'Read README.md and implement what it asks: the five modules semver.js, csv.js, lru.js, glob.js and ini.js and the entry point index.js. A basic test exists for each module (node <module>.test.js); make them pass and handle every rule in the README, including the edge cases the basic tests do not cover.'
const GLOB_ACCEPT = String.raw`const G=require('./glob.js');const M=(p,s,w)=>eq(G.match(p,s),w,'glob '+p+' '+s)
M('*.js','a.js',true);M('*.js','a.ts',false);M('*.js','src/a.js',false);M('*.js','.js',true);M('a?c','abc',true);M('a?c','ac',false);M('a?c','a/c',false);M('src/*.js','src/a.js',true);M('src/*.js','src/x/a.js',false);M('*/*','a/b',true);M('*/*','a',false);M('a*b','ab',true);M('a*b','a/b',false)
M('**/x.js','x.js',true);M('**/x.js','a/x.js',true);M('**/x.js','a/b/x.js',true);M('**/x.js','a/b/y.js',false);M('a/**','a',true);M('a/**','a/b',true);M('a/**','a/b/c',true);M('a/**','ab',false);M('a/**','b/a',false)
M('a/**/b','a/b',true);M('a/**/b','a/x/b',true);M('a/**/b','a/x/y/b',true);M('a/**/b','a/x/y/c',false);M('**','a/b/c',true);M('**','a',true);M('a/**/**/b','a/b',true)
M('[abc]x','bx',true);M('[abc]x','dx',false);M('[a-c]x','bx',true);M('[a-c]x','dx',false);M('[!abc]x','dx',true);M('[!abc]x','ax',false);M('[!a-c]x','mx',true);M('a[/]b','a/b',false);M('[a-c]*','bxyz',true)
M('{a,b}.js','a.js',true);M('{a,b}.js','b.js',true);M('{a,b}.js','c.js',false);M('{a*,b?}.js','abc.js',true);M('{a*,b?}.js','bcd.js',false);M('{a*,b?}.js','bc.js',true);M('{x,y}/{1,2}','y/2',true);M('{x,y}/{1,2}','y/3',false);M('src/{a,b}/*.js','src/b/z.js',true)
M('\\*','*',true);M('\\*','a',false);M('a\\?b','a?b',true);M('a\\?b','axb',false);M('.hidden','.hidden',true);M('*','.hidden',true);M('a[b','a[b',true);M('a{b','a{b',true);M('./a','./a',true);M('a.b','a.b',true);M('a.b','axb',false);M('a+b','a+b',true);M('(a)','(a)',true)
for(const [p,s] of [['',"a"],['a',''],[1,'a'],['a',null],[undefined,'a'],['a',{}]])throws(()=>G.match(p,s),TypeError,'glob args '+String(p)+' '+String(s))`
const INI_ACCEPT = String.raw`const I=require('./ini.js'),P=(t)=>I.parse(t)
eq(P(''),{},'ini empty');eq(P('a=1'),{a:1},'ini number');eq(P('a = hello world'),{a:'hello world'},'ini string trimmed');eq(P('a: 1\nb=2'),{a:1,b:2},'ini colon and equals');eq(P('x=TRUE\ny=False\nw=true\nv=FALSE\nz=null'),{x:true,y:false,w:true,v:false,z:null},'ini bool null any case');eq(P('a=-3\nb=2.5'),{a:-3,b:2.5},'ini numbers')
eq(P('a="  keep  "'),{a:'  keep  '},'ini quoted whitespace');eq(P('a="x\\ny"'),{a:'x\ny'},'ini escape n');eq(P('a="q\\"q"'),{a:'q"q'},'ini escape quote');eq(P('a="\\\\"'),{a:'\\'},'ini escape backslash');eq(P('a="true"'),{a:'true'},'ini quoted true');eq(P('a="5"'),{a:'5'},'ini quoted number');eq(P('a="x\\ty"'),{a:'x\ty'},'ini escape tab')
eq(P('; c\n# c\na=1'),{a:1},'ini comments');eq(P('a=1 ; not a comment'),{a:'1 ; not a comment'},'ini no inline comments');eq(P('[s]\nk=v'),{s:{k:'v'}},'ini section');eq(P('top=1\n[s]\nk=2\n[t]\nk=3'),{top:1,s:{k:2},t:{k:3}},'ini sections and top')
eq(P('[s]\na=1\n[s]\nb=2'),{s:{a:1,b:2}},'ini duplicate sections merge');eq(P('[s]'),{s:{}},'ini empty section');eq(P('flag'),{flag:true},'ini bare key');eq(P('a=1\na=2'),{a:2},'ini last wins');eq(P('l[]=1\nl[]=two\nl[]=true'),{l:[1,'two',true]},'ini arrays');eq(P('[s]\nl[]=a\nl[]=b'),{s:{l:['a','b']}},'ini array in section')
eq(P('a=1\r\nb=2\r\n'),{a:1,b:2},'ini CRLF');eq(P('  a  =  b  '),{a:'b'},'ini whitespace');eq(P('a='),{a:''},'ini empty value');eq(P('[ spaced ]\nk=1'),{spaced:{k:1}},'ini section name trimmed')
for(const bad of ['[unclosed','[]','=v','[a[b]'])throws(()=>P(bad),SyntaxError,'ini invalid '+JSON.stringify(bad))
{let ok=false;try{P('a=1\nb=2\n[bad')}catch(e){ok=e instanceof SyntaxError&&/line 3/.test(e.message)}n++;if(!ok){console.error('FAIL ini error names the line');process.exit(1)}}
eq(I.stringify({a:1,b:'x'}),'a=1\nb=x','ini stringify flat');eq(I.stringify({a:1,s:{k:'v'}}),'a=1\n\n[s]\nk=v','ini stringify section after top');eq(I.stringify({s:{k:'v'}}),'[s]\nk=v','ini stringify no top');eq(I.stringify({}),'','ini stringify empty');eq(I.stringify({l:[1,'a']}),'l[]=1\nl[]=a','ini stringify array')
eq(I.stringify({a:' x '}),'a=" x "','ini quote leading space');eq(I.stringify({a:'true'}),'a="true"','ini quote boolean-looking');eq(I.stringify({a:'12'}),'a="12"','ini quote number-looking');eq(I.stringify({a:'x=y'}),'a="x=y"','ini quote equals');eq(I.stringify({a:'l1\nl2'}),'a="l1\\nl2"','ini escape newline');eq(I.stringify({a:''}),'a=""','ini quote empty');eq(I.stringify({a:null,b:true,c:2.5}),'a=null\nb=true\nc=2.5','ini scalars')
for(const o of [{a:1,b:'x y',c:true,d:null},{s:{k:'v',n:2},t:{l:['a','b']}},{a:' pad ',b:'true',c:'12',d:'x;y',e:'q"q',f:'l1\nl2',g:'back\\slash'},{l:[1,'two',false]}])eq(I.parse(I.stringify(o)),o,'ini round trip '+JSON.stringify(o))`
const heavyBody = HEAVY.ACCEPT.split('// index')[0]
const C2_ACCEPT = heavyBody + GLOB_ACCEPT + '\n' + INI_ACCEPT + String.raw`
eq([typeof idx.semver.compare,typeof idx.csv.parse,typeof idx.LRU,typeof idx.glob.match,typeof idx.ini.parse],['function','function','function','function','function'],'index exports');eq([idx.semver===S,idx.csv===C,idx.LRU===L.LRU,idx.glob===G,idx.ini===I],[true,true,true,true,true],'index re-exports the same objects')
console.log('TESTS DONE: '+n+' passed')`

/** The campaign tasks. `expect` is what a reasonable router should choose (a hypothesis to test, not an assertion about the outcome). */
const TASKS = {
  A: { id: 'A', title: 'bounded defect (one module)', files: A_FILES, prompt: 'Fix the bug in discount.js: applyDiscount(80, 25) should return 60 but returns 62. Make the module follow README.md (including the validation and rounding rules) and run discount.test.js.', accept: A_ACCEPT, expect: 'simple' },
  B: { id: 'B', title: 'coupled refactor (integer cents across four modules)', files: B_FILES, prompt: 'Refactor the invoice pipeline (src/parse, src/rules, src/format and src/pipeline) as README.md describes so that all money is integer cents end to end, and update all callers across the modules. Run pipeline.test.js, and check the exact amounts in the README yourself before finishing.', accept: B_ACCEPT, expect: 'complex' },
  C1: { id: 'C1', title: 'three independent substantial modules + entry (is parallelism worth it?)', files: C1.files, prompt: C1.prompt, accept: C1.accept, expect: 'not-parallel' },
  C2: { id: 'C2', title: 'five independent substantial modules + entry', files: C2_FILES, prompt: C2_PROMPT, accept: C2_ACCEPT, expect: 'parallel' },
}
const CHECKS = Object.fromEntries(Object.values(TASKS).map((t) => ['accept-' + t.id.toLowerCase(), { kind: 'test', version: '1', argv: [process.execPath, '-e', t.accept], expect: { completionMarker: '^TESTS DONE: \\d+ passed$' } }]))

/** The reference solution files for a task (what a correct run would leave in the workspace). */
function referenceFiles(id) {
  const heavyRef = path.join(__dirname, 'heavy-task.reference')
  const heavy = () => Object.fromEntries(['semver.js', 'csv.js', 'lru.js'].map((f) => [f, fs.readFileSync(path.join(heavyRef, f), 'utf8')]))
  if (id === 'A') return { 'discount.js': ref('a', 'discount.js') }
  if (id === 'B') return Object.fromEntries(['parse', 'rules', 'format', 'pipeline'].map((m) => ['src/' + m + '/index.js', ref('b', 'src', m, 'index.js')]))
  if (id === 'C1') return { ...heavy(), 'index.js': fs.readFileSync(path.join(heavyRef, 'index.js'), 'utf8') }
  if (id === 'C2') return { ...heavy(), 'glob.js': ref('c2', 'glob.js'), 'ini.js': ref('c2', 'ini.js'), 'index.js': "module.exports = { semver: require('./semver.js'), csv: require('./csv.js'), LRU: require('./lru.js').LRU, glob: require('./glob.js'), ini: require('./ini.js') }\n" }
  throw new Error('unknown task ' + id)
}

module.exports = { TASKS, CHECKS, referenceFiles, HELPERS }
