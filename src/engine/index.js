'use strict';
// Bundle entry: n8n Code nodes get `MMVH = { flow, ... }` from this module.

const flow = require('./flow');
const config = require('./config');
const google = require('./google');
const time = require('./time');

module.exports = { flow, config, google, time };
