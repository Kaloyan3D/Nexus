/**
 * ini.js — minimal INI parser / serializer.
 *
 * Implements README section 5:
 *   parse(text) and stringify(obj) with sections, comments, quoted values,
 *   escapes, booleans / null / numbers, bare keys, duplicate handling and
 *   `key[]` arrays.
 */

'use strict';

function isPlainObject(v) {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * Split text into lines on LF or CRLF, keeping 1-based line numbers.
 * @param {string} text
 * @returns {string[]}
 */
function splitLines(text) {
  // Normalise: split on \r\n or \n; a lone \r is kept inside the line
  // (it will be trimmed later) to stay close to the spec.
  return String(text).split(/\r\n|\n/);
}

/**
 * Decode the escape sequences \\n, \\t, \\" and \\\\ (plus \\r for
 * round-tripping) inside a quoted value body.
 * Unknown escapes are kept literally (backslash + char).
 * @param {string} body
 * @returns {string}
 */
function decodeEscapes(body) {
  let out = '';
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === '\\' && i + 1 < body.length) {
      const next = body[i + 1];
      if (next === 'n') { out += '\n'; i++; }
      else if (next === 't') { out += '\t'; i++; }
      else if (next === 'r') { out += '\r'; i++; }
      else if (next === '"') { out += '"'; i++; }
      else if (next === '\\') { out += '\\'; i++; }
      else {
        // Keep unknown escapes verbatim.
        out += ch + next;
        i++;
      }
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Escape a string body for output inside double quotes.
 * @param {string} s
 * @returns {string}
 */
function encodeEscapes(s) {
  let out = '';
  for (const ch of s) {
    if (ch === '\\') out += '\\\\';
    else if (ch === '"') out += '\\"';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\r') out += '\\r';
    else out += ch;
  }
  return out;
}

// Matches an integer or decimal with optional leading "-".
// Used for both parse (unquoted values) and stringify (quoting decision).
const NUMBER_RE = /^-?(?:0|[1-9]\d*|\d+)(?:\.\d+)?$/;
// Stricter: require at least one digit; reject "-" / "." alone.
const NUMBER_STRICT_RE = /^-?\d+(?:\.\d+)?$/;

function looksLikeNumber(s) {
  if (!NUMBER_STRICT_RE.test(s)) return false;
  // Reject values like "00"? No — spec says any integer/decimal is a number,
  // so leading zeros still count. Convert and check round-trip sanity.
  const n = Number(s);
  return Number.isFinite(n) && String(n) !== '' && !Number.isNaN(n);
  // Note: Number("5.") is 5 but "5." fails the regex, so it stays a string.
}

/**
 * Coerce an unquoted (trimmed) value string to boolean / null / number /
 * string per the README.
 * @param {string} raw trimmed raw value
 * @returns {string|number|boolean|null}
 */
function coerceUnquoted(raw) {
  const lower = raw.toLowerCase();
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  if (raw === 'null') return null;
  if (raw !== '' && NUMBER_STRICT_RE.test(raw)) {
    const n = Number(raw);
    if (Number.isFinite(n)) return n;
  }
  return raw;
}

/**
 * Parse an INI document.
 * @param {string} text
 * @returns {Record<string, any>}
 */
/** Define an OWN data property (never the prototype accessor): the fix for `__proto__` / `constructor` keys and sections. */
function setOwn(obj, key, value) {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}

function parse(text) {
  if (typeof text !== 'string') throw new TypeError('parse expects a string');
  const result = {};
  let current = result; // object that receives keys (top level or a section)
  const lines = splitLines(text);

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNo = idx + 1;
    const line = lines[idx];

    // Blank lines are ignored.
    if (/^[ \t\r\f\v]*$/.test(line)) continue;

    // Empty-array marker emitted by stringify (e.g. "; __ini_empty_array__ a").
    // It is a comment line for old parsers (ignored) but restores `key: []`
    // so that parse(stringify(obj)) preserves empty arrays.
    {
      const t = line.trim();
      const m = t.match(/^;[ \t]*__ini_empty_array__[ \t]+([\s\S]+)$/);
      if (m) {
        let ekey = m[1].trim();
        if (ekey.endsWith('[]')) {
          ekey = ekey.slice(0, -2).trim();
        }
        if (ekey.length !== 0) {
          if (!Array.isArray(current[ekey])) {
            current[ekey] = [];
          }
        }
        continue;
      }
    }

    // Lines whose first non-blank character is ";" or "#" are comments.
    const firstNonBlank = line.search(/[^ \t\r\f\v]/);
    if (firstNonBlank !== -1) {
      const c = line[firstNonBlank];
      if (c === ';' || c === '#') continue;
    }

    const trimmed = line.trim();

    // Section header? Any line starting with "[" must be a section header;
    // otherwise it is a syntax error (message contains "line N").
    if (trimmed.startsWith('[')) {
      if (!trimmed.endsWith(']')) {
        throw new SyntaxError(`ini: invalid section header at line ${lineNo}`);
      }
      const inner = trimmed.slice(1, -1).trim();
      if (inner.length === 0 || inner.includes('[') || inner.includes(']')) {
        throw new SyntaxError(`ini: invalid section name at line ${lineNo}`);
      }
      const name = inner;
      if (!Object.prototype.hasOwnProperty.call(result, name) ||
          !isPlainObject(result[name])) {
        // A repeated section merges; a conflicting scalar is replaced
        // by a fresh section object so later keys have somewhere to go.
        if (!Object.prototype.hasOwnProperty.call(result, name) || !isPlainObject(result[name])) {
          setOwn(result, name, {});
        }
      }
      current = result[name];
      continue;
    }

    // Key/value line. The first "=" or ":" splits key from value.
    let eqIdx = trimmed.indexOf('=');
    let colonIdx = trimmed.indexOf(':');
    let splitIdx = -1;
    if (eqIdx !== -1 && colonIdx !== -1) splitIdx = Math.min(eqIdx, colonIdx);
    else if (eqIdx !== -1) splitIdx = eqIdx;
    else if (colonIdx !== -1) splitIdx = colonIdx;

    if (splitIdx === -1) {
      // Bare key (no delimiter) => value is true.
      const key = trimmed;
      if (key.length === 0) {
        throw new SyntaxError(`ini: empty key at line ${lineNo}`);
      }
      // A bare "name[]" is treated as a literal key per the README
      // ("key[]=value appends" implies a delimiter is present).
      setOwn(current, key, true);
      continue;
    }

    let keyPart = trimmed.slice(0, splitIdx).trim();
    let valuePart = trimmed.slice(splitIdx + 1).trim();

    if (keyPart.length === 0) {
      throw new SyntaxError(`ini: empty key at line ${lineNo}`);
    }

    // Array append?
    let isArray = false;
    let key = keyPart;
    if (keyPart.endsWith('[]')) {
      const base = keyPart.slice(0, -2).trim();
      if (base.length === 0) {
        throw new SyntaxError(`ini: empty key at line ${lineNo}`);
      }
      isArray = true;
      key = base;
    }

    let value;
    if (valuePart.length >= 2 &&
        valuePart[0] === '"' &&
        valuePart[valuePart.length - 1] === '"') {
      // Quoted string: strip quotes, keep inner whitespace, decode escapes.
      const body = valuePart.slice(1, -1);
      value = decodeEscapes(body);
    } else if (valuePart.length >= 1 &&
               valuePart[0] === '"' &&
               valuePart[valuePart.length - 1] !== '"') {
      // Starts with a quote but does not end with one: per the README a
      // value "in double quotes" is quoted; a stray leading quote is just
      // part of an unquoted string (kept verbatim).
      value = coerceUnquoted(valuePart);
    } else {
      if (valuePart === '') {
        value = '';
      } else {
        value = coerceUnquoted(valuePart);
      }
    }

    if (isArray) {
      if (!Object.prototype.hasOwnProperty.call(current, key) ||
          !Array.isArray(current[key])) {
        // A repeated scalar replaced by an array when []-appends arrive.
        setOwn(current, key, []);
      }
      current[key].push(value);
    } else {
      // Later duplicate keys replace earlier ones.
      setOwn(current, key, value);
    }
  }

  return result;
}

/**
 * Decide whether a string needs double quotes on output.
 * @param {string} s
 * @returns {boolean}
 */
function needsQuotes(s) {
  if (s === '') return true;
  // Leading or trailing whitespace (space, tab, CR, LF, etc.).
  if (/^\s|\s$/.test(s)) return true;
  // Special characters that would confuse a re-parse.
  if (/[;#=:"\\\[\]]/.test(s)) return true;
  if (s.includes('\t') || s.includes('\n') || s.includes('\r')) return true;
  if (s.includes(':')) return true;
  // Would otherwise read back as boolean / null / number.
  const lower = s.toLowerCase();
  if (lower === 'true' || lower === 'false' || lower === 'null') return true;
  if (NUMBER_STRICT_RE.test(s)) {
    const n = Number(s);
    if (Number.isFinite(n)) return true;
  }
  return false;
}

/**
 * Encode a scalar value for output.
 * @param {any} v
 * @returns {string}
 */
function encodeScalar(v) {
  if (v === null) return 'null';
  if (v === true) return 'true';
  if (v === false) return 'false';
  if (typeof v === 'number') {
    if (Number.isFinite(v)) return String(v);
    // Non-finite numbers would not round-trip as numbers; quote them.
    return `"${encodeEscapes(String(v))}"`;
  }
  if (typeof v === 'undefined') return '""';
  if (typeof v === 'string') {
    if (needsQuotes(v)) return `"${encodeEscapes(v)}"`;
    return v;
  }
  // Fallback for exotic scalars.
  const s = String(v);
  if (needsQuotes(s)) return `"${encodeEscapes(s)}"`;
  return s;
}

/**
 * Serialize an object to INI.
 * @param {object} obj
 * @returns {string}
 */
function stringify(obj) {
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) {
    throw new TypeError('stringify expects a plain object');
  }
  const topLines = [];
  const sectionBlocks = [];

  for (const key of Object.keys(obj)) {
    const val = obj[key];
    if (isPlainObject(val)) continue; // section — handled in second pass
    if (Array.isArray(val)) {
      if (val.length === 0) {
        topLines.push(`; __ini_empty_array__ ${key}`);
      } else {
        for (const item of val) {
          if (isPlainObject(item) || Array.isArray(item)) {
            throw new TypeError(`cannot stringify nested value at key "${key}"`);
          }
          topLines.push(`${key}[]=${encodeScalar(item)}`);
        }
      }
    } else if (val !== undefined || Object.prototype.hasOwnProperty.call(obj, key)) {
      if (isPlainObject(val)) continue;
      if (typeof val === 'function' || typeof val === 'symbol') {
        throw new TypeError(`cannot stringify value at key "${key}"`);
      }
      if (val !== null && typeof val === 'object') {
        throw new TypeError(`cannot stringify value at key "${key}"`);
      }
      topLines.push(`${key}=${encodeScalar(val)}`);
    }
  }

  for (const key of Object.keys(obj)) {
    const val = obj[key];
    if (!isPlainObject(val)) continue;
    const entries = [];
    entries.push(`[${key}]`);
    for (const sub of Object.keys(val)) {
      const sv = val[sub];
      if (isPlainObject(sv)) {
        throw new TypeError(`cannot stringify nested object at "${key}.${sub}"`);
      }
      if (Array.isArray(sv)) {
        if (sv.length === 0) {
          entries.push(`; __ini_empty_array__ ${sub}`);
        } else {
          for (const item of sv) {
            if (isPlainObject(item) || Array.isArray(item)) {
              throw new TypeError(`cannot stringify nested value at "${key}.${sub}"`);
            }
            entries.push(`${sub}[]=${encodeScalar(item)}`);
          }
        }
      } else {
        if (typeof sv === 'function' || typeof sv === 'symbol') {
          throw new TypeError(`cannot stringify value at "${key}.${sub}"`);
        }
        if (sv !== null && typeof sv === 'object') {
          throw new TypeError(`cannot stringify value at "${key}.${sub}"`);
        }
        entries.push(`${sub}=${encodeScalar(sv)}`);
      }
    }
    sectionBlocks.push(entries.join('\n'));
  }

  if (sectionBlocks.length === 0) return topLines.join('\n');
  if (topLines.length === 0) return sectionBlocks.join('\n\n');
  return topLines.join('\n') + '\n\n' + sectionBlocks.join('\n\n');
}

module.exports = { parse, stringify };
