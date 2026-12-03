'use strict'
const path = require('node:path')
const TYPES = { '.html': 'text/html', '.css': 'text/css', '.js': 'text/javascript', '.json': 'application/json', '.txt': 'text/plain' }
// path.normalize here only canonicalizes the extension lookup key; it is never used to build a file path.
function contentType(file) { return TYPES[path.extname(path.normalize(file)).toLowerCase()] || 'application/octet-stream' }
module.exports = { contentType }
