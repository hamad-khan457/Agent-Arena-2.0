'use strict';
// In-memory (optionally file-backed) stand-in for the Google Sheets, Calendar
// and Gmail REST APIs. It answers the exact HTTP requests the workflow sends,
// so the same logic can be tested locally without n8n or Google accounts.
// Fault injection lets you rehearse outages (calendar down, sheet write fails...).

const fs = require('fs');
const path = require('path');
const { DEFAULT_CONFIG_ROWS, CONFIG_HEADER } = require('../engine/config');
const { APPOINTMENT_HEADER, CALLLOG_HEADER } = require('../engine/google');

const CLINIC_OFFSET = '-07:00';
const MOCK_CALENDARS = {
  'Mr Saanp': 'mmvh-mr-saanp@mock.calendar',
  'Miss Loomri': 'mmvh-miss-loomri@mock.calendar',
};
const FAULT_KEYS = ['sheets_read', 'sheets_append_appointments', 'sheets_append_calllog', 'sheets_update',
  'calendar_read', 'calendar_insert', 'calendar_patch', 'calendar_delete', 'gmail_send', 'llm_primary', 'llm_fallback'];

function demoEvents() {
  return {
    [MOCK_CALENDARS['Mr Saanp']]: [
      {
        id: 'staff-meeting-1116', summary: 'Staff meeting (added manually)', status: 'confirmed',
        start: { dateTime: `2026-11-16T14:00:00${CLINIC_OFFSET}` }, end: { dateTime: `2026-11-16T15:00:00${CLINIC_OFFSET}` },
      },
    ],
    [MOCK_CALENDARS['Miss Loomri']]: [
      {
        id: 'conference-1120', summary: 'Exotics conference (out all day)', status: 'confirmed',
        start: { date: '2026-11-20' }, end: { date: '2026-11-21' },
      },
    ],
  };
}

function freshDb(seed) {
  const events = seed === 'demo' ? demoEvents() : {};
  return {
    sheets: {
      Config: [CONFIG_HEADER].concat(DEFAULT_CONFIG_ROWS.map((r) => r.slice())),
      Appointments: [APPOINTMENT_HEADER.slice()],
      CallLog: [CALLLOG_HEADER.slice()],
    },
    calendars: {
      [MOCK_CALENDARS['Mr Saanp']]: { summary: 'MMVH - Mr Saanp', events: events[MOCK_CALENDARS['Mr Saanp']] || [] },
      [MOCK_CALENDARS['Miss Loomri']]: { summary: 'MMVH - Miss Loomri', events: events[MOCK_CALENDARS['Miss Loomri']] || [] },
    },
    outbox: [],
    faults: {},
    stats: { requests: 0 },
  };
}

function ok(data, status) {
  return { ok: true, status: status || 200, data: data === undefined ? {} : data };
}

function err(status, message) {
  return { ok: false, status, error: { code: status, message } };
}

function eventBounds(e) {
  const s = e.start.dateTime ? Date.parse(e.start.dateTime) : Date.parse(`${e.start.date}T00:00:00${CLINIC_OFFSET}`);
  const en = e.end && e.end.dateTime ? Date.parse(e.end.dateTime)
    : e.end && e.end.date ? Date.parse(`${e.end.date}T00:00:00${CLINIC_OFFSET}`) : s;
  return [s, en];
}

function decodeMime(raw) {
  try {
    const text = Buffer.from(raw.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const header = (name) => {
      const m = new RegExp(`^${name}: (.*)$`, 'mi').exec(text);
      if (!m) return '';
      return m[1].replace(/=\?UTF-8\?B\?([^?]+)\?=/g, (_, b) => Buffer.from(b, 'base64').toString('utf8'));
    };
    const parts = text.split(/--mmvh_[a-z0-9]+/);
    const body = (type) => {
      const p = parts.find((x) => x.includes(`Content-Type: ${type}`));
      if (!p) return '';
      const b64 = p.split(/\r?\n\r?\n/).slice(1).join('').replace(/\s+/g, '');
      return Buffer.from(b64, 'base64').toString('utf8');
    };
    return { to: header('To'), subject: header('Subject'), text: body('text/plain'), html: body('text/html') };
  } catch (e) {
    return { to: '', subject: '(undecodable)', text: '', html: '' };
  }
}

class MockGoogle {
  constructor(options) {
    const opts = options || {};
    this.file = opts.file || null;
    this.seed = opts.seed || 'demo';
    this.db = null;
    if (this.file && fs.existsSync(this.file)) {
      try {
        this.db = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      } catch (e) {
        this.db = null;
      }
    }
    if (!this.db) this.reset();
  }

  reset(seed) {
    this.db = freshDb(seed || this.seed);
    this.save();
  }

  save() {
    if (!this.file) return;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(this.db, null, 2));
  }

  setFaults(faults) {
    const next = {};
    for (const k of FAULT_KEYS) if (faults && faults[k]) next[k] = faults[k] === 'once' ? 'once' : true;
    this.db.faults = next;
    this.save();
    return next;
  }

  /** True if the fault is active; 'once' faults are consumed. */
  fault(key) {
    const f = this.db.faults && this.db.faults[key];
    if (!f) return false;
    if (f === 'once') {
      delete this.db.faults[key];
      this.save();
    }
    return true;
  }

  async request(spec) {
    this.db.stats.requests += 1;
    const res = this.route(spec);
    this.save();
    return JSON.parse(JSON.stringify(res));
  }

  route(spec) {
    const url = new URL(spec.url);
    const method = spec.method || 'GET';
    if (url.hostname === 'sheets.googleapis.com') return this.sheets(method, url, spec.body);
    if (url.hostname === 'www.googleapis.com' && url.pathname.startsWith('/calendar/v3/')) return this.calendar(method, url, spec.body);
    if (url.hostname === 'gmail.googleapis.com') return this.gmail(method, url, spec.body);
    return err(404, `mock: unknown endpoint ${url.hostname}${url.pathname}`);
  }

  // ------------------------------------------------------------ Sheets
  sheets(method, url, body) {
    const p = url.pathname;
    const sheetOf = (range) => range.split('!')[0].replace(/^'|'$/g, '');
    if (method === 'GET' && p.endsWith('/values:batchGet')) {
      if (this.fault('sheets_read')) return err(503, 'mock: Sheets unavailable');
      const ranges = url.searchParams.getAll('ranges');
      return ok({
        valueRanges: ranges.map((r) => {
          const rows = this.db.sheets[sheetOf(r)];
          return { range: r, majorDimension: 'ROWS', values: rows ? rows.map((x) => x.slice()) : [] };
        }),
      });
    }
    const m = /\/values\/([^/]+?)(:append)?$/.exec(p);
    if (!m) return err(404, 'mock: unknown Sheets path');
    const range = decodeURIComponent(m[1]);
    const sheet = sheetOf(range);
    const rows = this.db.sheets[sheet];
    if (!rows) return err(400, `mock: Unable to parse range: ${range}`);
    if (method === 'POST' && m[2]) {
      if (this.fault(`sheets_append_${sheet.toLowerCase()}`)) return err(503, `mock: append to ${sheet} failed`);
      const start = rows.length + 1;
      for (const v of (body && body.values) || []) rows.push(v.map((c) => (c === null || c === undefined ? '' : String(c))));
      return ok({ updates: { updatedRange: `${sheet}!A${start}`, updatedRows: (body.values || []).length } });
    }
    if (method === 'PUT') {
      if (this.fault('sheets_update')) return err(503, 'mock: update failed');
      const rm = /!([A-Z]+)(\d+)/.exec(range);
      if (!rm) return err(400, 'mock: bad range');
      const rowIdx = Number(rm[2]) - 1;
      (body.values || []).forEach((v, i) => {
        rows[rowIdx + i] = v.map((c) => (c === null || c === undefined ? '' : String(c)));
      });
      return ok({ updatedRange: range, updatedRows: (body.values || []).length });
    }
    if (method === 'GET') return ok({ range, values: rows.map((x) => x.slice()) });
    return err(405, 'mock: method not allowed');
  }

  // ------------------------------------------------------------ Calendar
  calendar(method, url, body) {
    const m = /^\/calendar\/v3\/calendars\/([^/]+)\/events(?:\/([^/]+))?$/.exec(url.pathname);
    if (!m) return err(404, 'mock: unknown Calendar path');
    const cal = this.db.calendars[decodeURIComponent(m[1])];
    if (!cal) return err(404, 'mock: calendar not found');
    const eventId = m[2] ? decodeURIComponent(m[2]) : null;
    if (method === 'GET' && !eventId) {
      if (this.fault('calendar_read')) return err(503, 'mock: Calendar unavailable');
      const tMin = url.searchParams.get('timeMin') ? Date.parse(url.searchParams.get('timeMin')) : -Infinity;
      const tMax = url.searchParams.get('timeMax') ? Date.parse(url.searchParams.get('timeMax')) : Infinity;
      const items = cal.events.filter((e) => {
        const [s, en] = eventBounds(e);
        return en > tMin && s < tMax;
      });
      items.sort((a, b) => eventBounds(a)[0] - eventBounds(b)[0]);
      return ok({ kind: 'calendar#events', summary: cal.summary, items });
    }
    if (method === 'POST' && !eventId) {
      if (this.fault('calendar_insert')) return err(503, 'mock: Calendar insert failed');
      if (!body || !body.start || !body.end) return err(400, 'mock: start and end required');
      const ev = Object.assign({}, body, {
        id: `evt${Date.now().toString(36)}${Math.random().toString(36).slice(2, 7)}`,
        status: 'confirmed',
        created: new Date().toISOString(),
      });
      cal.events.push(ev);
      return ok(ev);
    }
    const idx = cal.events.findIndex((e) => e.id === eventId);
    if (method === 'PATCH') {
      if (this.fault('calendar_patch')) return err(503, 'mock: Calendar patch failed');
      if (idx < 0) return err(404, 'mock: event not found');
      Object.assign(cal.events[idx], body, { updated: new Date().toISOString() });
      return ok(cal.events[idx]);
    }
    if (method === 'DELETE') {
      if (this.fault('calendar_delete')) return err(503, 'mock: Calendar delete failed');
      if (idx < 0) return err(410, 'mock: resource has been deleted');
      cal.events.splice(idx, 1);
      return ok({}, 204);
    }
    if (method === 'GET' && eventId) return idx < 0 ? err(404, 'mock: event not found') : ok(cal.events[idx]);
    return err(405, 'mock: method not allowed');
  }

  // ------------------------------------------------------------ Gmail
  gmail(method, url, body) {
    if (method !== 'POST' || !url.pathname.endsWith('/messages/send')) return err(404, 'mock: unknown Gmail path');
    if (this.fault('gmail_send')) return err(503, 'mock: Gmail unavailable');
    if (!body || !body.raw) return err(400, 'mock: raw required');
    const msg = Object.assign({ id: `msg${Date.now().toString(36)}`, sentAt: new Date().toISOString() }, decodeMime(body.raw));
    this.db.outbox.unshift(msg);
    this.db.outbox = this.db.outbox.slice(0, 100);
    return ok({ id: msg.id, labelIds: ['SENT'] });
  }
}

module.exports = { MockGoogle, MOCK_CALENDARS, FAULT_KEYS };
