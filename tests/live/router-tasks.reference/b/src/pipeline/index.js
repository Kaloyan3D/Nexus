'use strict'
const parse = require('../parse')
const rules = require('../rules')
const format = require('../format')
function run(text, options) { return format.render(rules.apply(parse.lines(text), options)) }
module.exports = { run }
