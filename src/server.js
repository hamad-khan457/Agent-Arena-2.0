'use strict';
// Local server: the front-desk webhook (same contract as the n8n Webhook node)
// plus the dashboard portal and its JSON API. Zero dependencies.
//   npm start  ->  http://localhost:3000

const http = require('http');
const fs = require('fs');
const path = require('path');
const { buildRuntime, ROOT } = require('./runtime/settings');
const { runRequest, createQueue } = require('./runtime/runner');
const { runScenarios } = require('./runtime/scenarios');
const { FAULT_KEYS } = require('./adapters/mockGoogle');
const G = require('./engine/google');
const { parseConfig } = require('./engine/config');

const runtime = buildRuntime();
const enqueue = createQueue();
const PUBLIC = path.join(ROOT, 'public');
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json' };

function send(res, status, body, type) {
  const payload = typeof body === 'string' ? body : JSON.stringify(body, null, 2);
  res.writeHead(status, { 'Content-Type': type || 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(payload);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 1e6) {
        reject(new Error('body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      const type = req.headers['content-type'] || '';
      try {
        if (type.includes('application/x-www-form-urlencoded')) return resolve(Object.fromEntries(new URLSearchParams(data)));
        return resolve(JSON.parse(data));
      } catch (e) {
        return reject(new Error('invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

async function loadSheets() {
  const res = await runtime.google.request(G.sheetsBatchGet(runtime.settings.spreadsheetId));
  if (!res.ok) return { ok: false, error: res.error };
  const vr = res.data.valueRanges || [];
  const vals = (i) => (vr[i] && vr[i].values) || [];
  return {
    ok: true,
    configRows: vals(0),
    appointments: G.rowsToObjects(vals(1), G.APPOINTMENT_HEADER),
    callLog: G.rowsToObjects(vals(2), G.CALLLOG_HEADER),
  };
}

async function loadCalendars() {
  const out = {};
  for (const [provider, id] of Object.entries(runtime.settings.calendars)) {
    const res = await runtime.google.request(G.calendarList(id, '2026-11-01T00:00:00-07:00', '2026-12-01T00:00:00-07:00'));
    out[provider] = res.ok ? (res.data.items || []).map((e) => ({
      id: e.id, summary: e.summary || '(busy)', start: e.start, end: e.end,
      reference: e.extendedProperties && e.extendedProperties.private && e.extendedProperties.private.mmvh_reference,
    })) : { error: res.error };
  }
  return out;
}

async function apiState() {
  const [sheets, calendars] = await Promise.all([loadSheets(), loadCalendars()]);
  const parsed = sheets.ok ? parseConfig(sheets.configRows) : null;
  return {
    mode: runtime.mode,
    llm: Object.assign({ configured: runtime.llmConfigured }, runtime.settings.llm),
    gmail: runtime.settings.gmail,
    sheets,
    config: parsed ? { values: parsed.config, warnings: parsed.warnings, errors: parsed.errors } : null,
    calendars,
    outbox: runtime.mode === 'mock' ? runtime.google.db.outbox : null,
    faults: runtime.mode === 'mock' ? runtime.google.db.faults : null,
    faultKeys: runtime.mode === 'mock' ? FAULT_KEYS : [],
  };
}

async function updateConfig(body) {
  const sheets = await loadSheets();
  if (!sheets.ok) throw new Error('Sheets unavailable');
  const section = String(body.section || '').trim();
  const key = String(body.key || '').trim();
  const value = String(body.value == null ? '' : body.value).trim();
  if (!section || !key) throw new Error('section and key are required');
  const idx = sheets.configRows.findIndex((r) => String(r[0]).trim() === section && String(r[1]).trim() === key);
  const notes = idx >= 0 ? (sheets.configRows[idx][3] || '') : (body.notes || '');
  const row = [section, key, value, notes];
  // Validate before writing so a typo cannot break the live workflow.
  const trial = sheets.configRows.map((r) => r.slice());
  if (idx >= 0) trial[idx] = row;
  else trial.push(row);
  const check = parseConfig(trial);
  if (check.errors.length) throw new Error(check.errors.join('; '));
  const spec = idx >= 0
    ? G.sheetsUpdateRow(runtime.settings.spreadsheetId, 'Config', idx + 1, row, 'D')
    : G.sheetsAppend(runtime.settings.spreadsheetId, 'Config', [row]);
  const res = await runtime.google.request(spec);
  if (!res.ok) throw new Error(`Sheets write failed: ${JSON.stringify(res.error)}`);
  return { ok: true, row };
}

async function addCalendarEvent(body) {
  const id = runtime.settings.calendars[body.provider];
  if (!id) throw new Error('unknown provider');
  const ev = { summary: body.summary || 'Staff meeting', description: 'Added manually from the MMVH dashboard' };
  if (body.allDay) {
    const next = new Date(`${body.date}T00:00:00Z`);
    next.setUTCDate(next.getUTCDate() + 1);
    ev.start = { date: body.date };
    ev.end = { date: next.toISOString().slice(0, 10) };
  } else {
    if (!/^\d{2}:\d{2}$/.test(body.start || '') || !/^\d{2}:\d{2}$/.test(body.end || '') || body.end <= body.start) throw new Error('start/end must be HH:MM with end after start');
    ev.start = { dateTime: `${body.date}T${body.start}:00-07:00`, timeZone: 'America/Phoenix' };
    ev.end = { dateTime: `${body.date}T${body.end}:00-07:00`, timeZone: 'America/Phoenix' };
  }
  const res = await runtime.google.request(G.calendarInsert(id, ev));
  if (!res.ok) throw new Error(`Calendar insert failed: ${JSON.stringify(res.error)}`);
  return { ok: true, id: res.data.id };
}

async function deleteCalendarEvent(body) {
  const id = runtime.settings.calendars[body.provider];
  if (!id) throw new Error('unknown provider');
  const res = await runtime.google.request(G.calendarDelete(id, body.id));
  if (!res.ok) throw new Error(`Calendar delete failed: ${JSON.stringify(res.error)}`);
  return { ok: true };
}

function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const file = path.normalize(path.join(PUBLIC, rel));
  if (!file.startsWith(PUBLIC) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) return send(res, 404, { error: 'not found' });
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
  return undefined;
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  try {
    if (req.method === 'POST' && (p === '/api/request' || p === '/webhook/mmvh-front-desk')) {
      const body = await readBody(req);
      const result = await enqueue(() => runRequest(body, runtime));
      return send(res, 200, result);
    }
    if (req.method === 'GET' && p === '/api/state') return send(res, 200, await apiState());
    if (req.method === 'POST' && p === '/api/config') return send(res, 200, await enqueue(async () => updateConfig(await readBody(req))));
    if (req.method === 'POST' && p === '/api/calendar/event') return send(res, 200, await enqueue(async () => addCalendarEvent(await readBody(req))));
    if (req.method === 'POST' && p === '/api/calendar/delete') return send(res, 200, await enqueue(async () => deleteCalendarEvent(await readBody(req))));
    if (req.method === 'POST' && p === '/api/scenarios') return send(res, 200, await runScenarios());
    if (req.method === 'POST' && p === '/api/faults') {
      if (runtime.mode !== 'mock') return send(res, 400, { error: 'fault injection is only available in mock mode' });
      return send(res, 200, { faults: runtime.google.setFaults(await readBody(req)) });
    }
    if (req.method === 'POST' && p === '/api/reset') {
      if (runtime.mode !== 'mock') return send(res, 400, { error: 'reset is only available in mock mode' });
      runtime.google.reset('demo');
      return send(res, 200, { ok: true });
    }
    if (req.method === 'GET' && p === '/api/health') return send(res, 200, { ok: true, mode: runtime.mode });
    if (req.method === 'GET') return serveStatic(req, res, p);
    return send(res, 404, { error: 'not found' });
  } catch (e) {
    return send(res, 400, { error: e.message });
  }
});

if (require.main === module) {
  server.listen(runtime.port, () => {
    console.log(`MMVH front desk running in ${runtime.mode.toUpperCase()} mode`);
    console.log(`  Dashboard: http://localhost:${runtime.port}`);
    console.log(`  Webhook:   POST http://localhost:${runtime.port}/webhook/mmvh-front-desk`);
    console.log(`  LLM: ${runtime.settings.llm.primaryModel} -> ${runtime.settings.llm.fallbackModel} -> rules${runtime.llmConfigured ? '' : ' (no GROQ_API_KEY: rules only)'}`);
  });
}

module.exports = { server, runtime };
