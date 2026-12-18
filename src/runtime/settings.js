'use strict';
// Reads .env (no dependency) and builds the workflow settings + adapters.

const fs = require('fs');
const path = require('path');
const { MockGoogle, MOCK_CALENDARS } = require('../adapters/mockGoogle');
const { LiveGoogle } = require('../adapters/liveGoogle');
const { createLlmClient } = require('../adapters/llmClient');

const ROOT = path.resolve(__dirname, '..', '..');

function loadEnv(file) {
  const p = file || path.join(ROOT, '.env');
  if (!fs.existsSync(p)) return;
  for (const line of fs.readFileSync(p, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$/.exec(line);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if (/^".*"$|^'.*'$/.test(v)) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

function bool(v, dflt) {
  if (v === undefined || v === '') return dflt;
  return /^(1|true|yes|on)$/i.test(v);
}

function buildRuntime(overrides) {
  loadEnv();
  const env = process.env;
  const mode = (overrides && overrides.mode) || (env.GOOGLE_MODE || 'mock').toLowerCase();
  const live = mode === 'live';
  const settings = {
    spreadsheetId: live ? env.SPREADSHEET_ID : 'mock-spreadsheet',
    calendars: live
      ? { 'Mr Saanp': env.CALENDAR_MR_SAANP, 'Miss Loomri': env.CALENDAR_MISS_LOOMRI }
      : Object.assign({}, MOCK_CALENDARS),
    llm: {
      baseUrl: env.LLM_BASE_URL || 'https://api.groq.com/openai/v1',
      primaryModel: env.LLM_PRIMARY_MODEL || 'openai/gpt-oss-120b',
      fallbackModel: env.LLM_FALLBACK_MODEL || 'openai/gpt-oss-20b',
    },
    gmail: {
      enabled: bool(env.GMAIL_ENABLED, true),
      fromName: env.GMAIL_FROM_NAME || 'Meow Meow Veterinary Hospital',
      fromAddress: env.GMAIL_FROM_ADDRESS || '',
    },
  };
  if (live && (!settings.spreadsheetId || !settings.calendars['Mr Saanp'] || !settings.calendars['Miss Loomri'])) {
    throw new Error('Live mode needs SPREADSHEET_ID, CALENDAR_MR_SAANP and CALENDAR_MISS_LOOMRI in .env (npm run google:setup creates them).');
  }
  const google = live
    ? new LiveGoogle({ clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, refreshToken: env.GOOGLE_REFRESH_TOKEN })
    : new MockGoogle({ file: path.join(ROOT, 'data', 'mock-db.json'), seed: 'demo' });
  const faults = live ? null : (key) => google.fault(key);
  const llm = createLlmClient({ apiKey: env.GROQ_API_KEY || env.LLM_API_KEY, timeoutMs: Number(env.LLM_TIMEOUT_MS) || 25000, faults });
  return {
    mode: live ? 'live' : 'mock',
    settings,
    google,
    llm,
    llmConfigured: !!(env.GROQ_API_KEY || env.LLM_API_KEY),
    port: Number(env.PORT) || 3000,
  };
}

module.exports = { buildRuntime, loadEnv, ROOT };
