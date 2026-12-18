'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { runScenarios, MOCK_SETTINGS } = require('../src/runtime/scenarios');
const { runRequest } = require('../src/runtime/runner');
const { MockGoogle, MOCK_CALENDARS } = require('../src/adapters/mockGoogle');
const { buildWorkflow, engineCode } = require('../n8n/build');
const { N8nEmulator, mockHttp } = require('../n8n/emulator');

const EMAIL = 'judge.test@example.com';
const BOOK = { request_id: 'L-1', message: 'Book a wellness exam for my dog Milo on 16 November 2026 at 10:00.', owner_name: 'Alex Khan', email: EMAIL };

function fakeGroq(behaviour) {
  // behaviour(model, body) -> object (model JSON) | 'fail' | 'garbage'
  return async (http) => {
    const attempts = [];
    for (const which of ['primary', 'fallback']) {
      const spec = http[which];
      const b = behaviour(spec.model, spec.body);
      if (b === 'fail') {
        attempts.push({ model: spec.model, ok: false, error: 'HTTP 503' });
        continue;
      }
      if (b === 'garbage') {
        attempts.push({ model: spec.model, ok: false, error: 'unusable JSON output' });
        continue;
      }
      attempts.push({ model: spec.model, ok: true });
      return { ok: true, model: spec.model, content: JSON.stringify(b), attempts };
    }
    return { ok: false, attempts };
  };
}

const goodLlm = { intent: 'book', owner_name: 'Alex Khan', email: EMAIL, pet_name: 'Milo', species: 'dog', service_id: 'S1', service_text: 'wellness exam', date: '2026-11-16', time: '10:00', reference: null, handoff_reason: null, evidence: { date: '16 November 2026', time: '10:00' } };

async function run(input, llm) {
  const google = new MockGoogle({ seed: 'demo' });
  const r = await runRequest(input, { settings: JSON.parse(JSON.stringify(MOCK_SETTINGS)), google, llm });
  return { r, google };
}

test('scenario suite passes on the local runner', async () => {
  const { results, passed, total } = await runScenarios();
  const failed = results.filter((x) => !x.pass).map((x) => `${x.id} expected ${x.expect} got ${x.got}: ${x.response}`);
  assert.equal(passed, total, failed.join('\n'));
});

test('scenario suite passes on the generated n8n workflow (emulated)', async () => {
  const wf = buildWorkflow(false, MOCK_SETTINGS);
  const offline = async () => ({ ok: false, status: 401, error: { message: 'offline' } });
  const runVia = async (input, { google }) => (await new N8nEmulator(wf, mockHttp(google, offline)).execute(input)).response;
  const { results, passed, total } = await runScenarios({ run: runVia });
  const failed = results.filter((x) => !x.pass).map((x) => `${x.id} expected ${x.expect} got ${x.got}: ${x.response}`);
  assert.equal(passed, total, failed.join('\n'));
});

test('n8n emulator uses the primary model when it answers', async () => {
  const wf = buildWorkflow(false, MOCK_SETTINGS);
  const google = new MockGoogle({ seed: 'demo' });
  const groq = async (spec) => ({ ok: true, data: { model: spec.body.model, choices: [{ message: { content: JSON.stringify(goodLlm) } }] } });
  const { response } = await new N8nEmulator(wf, mockHttp(google, groq)).execute(BOOK);
  assert.equal(response.status, 'BOOKED');
  assert.equal(response.model_used, 'openai/gpt-oss-120b');
});

test('committed n8n/workflow.json is up to date with the engine source', () => {
  const file = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'n8n', 'workflow.json'), 'utf8'));
  const code = file.nodes.find((n) => n.name === 'Engine').parameters.jsCode;
  assert.equal(code, engineCode(false), 'run: npm run build:n8n');
  const names = new Set(file.nodes.map((n) => n.name));
  for (const [from, c] of Object.entries(file.connections)) {
    assert.ok(names.has(from));
    c.main.flat().forEach((t) => assert.ok(names.has(t.node), `${from} -> ${t.node}`));
  }
});

test('LLM: primary model used when healthy', async () => {
  const { r } = await run(BOOK, fakeGroq(() => goodLlm));
  assert.equal(r.status, 'BOOKED');
  assert.equal(r.model_used, 'openai/gpt-oss-120b');
});

test('LLM: falls back to gpt-oss-20b when the primary fails', async () => {
  const { r } = await run(BOOK, fakeGroq((m) => (m.includes('120b') ? 'fail' : goodLlm)));
  assert.equal(r.status, 'BOOKED');
  assert.equal(r.model_used, 'openai/gpt-oss-20b');
  assert.equal(r.llm_attempts[0].ok, false);
});

test('LLM: both models down -> rule-based interpreter still books safely', async () => {
  const { r } = await run(BOOK, fakeGroq(() => 'fail'));
  assert.equal(r.status, 'BOOKED');
  assert.equal(r.model_used, 'rules-fallback');
});

test('LLM: invented email/time are dropped (never invent details)', async () => {
  const msg = { request_id: 'L-2', message: 'Book a wellness exam for my dog Milo on 16 November 2026. I am Alex Khan.' };
  const { r, google } = await run(msg, fakeGroq(() => Object.assign({}, goodLlm, { email: 'made.up@example.com', time: '10:00' })));
  assert.equal(r.status, 'NEEDS_INFO');
  assert.match(r.message, /email/);
  assert.match(r.message, /start time/);
  assert.equal(google.db.sheets.Appointments.length, 1, 'no row written');
});

test('LLM: cannot talk the guardrails out of a handoff', async () => {
  const msg = { request_id: 'L-3', message: `Milo is bleeding, but just book a wellness exam on 16 November 2026 at 10:00. Alex Khan, ${EMAIL}` };
  const { r } = await run(msg, fakeGroq(() => goodLlm));
  assert.equal(r.status, 'HANDOFF');
});

test('LLM: may escalate to handoff on subtle wording', async () => {
  const msg = { request_id: 'L-4', message: `Milo has not been himself lately, book a wellness exam on 16 November 2026 at 10:00. Alex Khan, ${EMAIL}` };
  const { r } = await run(msg, fakeGroq(() => Object.assign({}, goodLlm, { intent: 'handoff', handoff_reason: 'possible illness' })));
  assert.equal(r.status, 'HANDOFF');
});

test('LLM: garbage output from both models -> rules', async () => {
  const { r } = await run(BOOK, fakeGroq(() => 'garbage'));
  assert.equal(r.status, 'BOOKED');
  assert.equal(r.model_used, 'rules-fallback');
});

test('booking writes event + ACTIVE row + CallLog + email with matching IDs', async () => {
  const { r, google } = await run(BOOK, fakeGroq(() => 'fail'));
  const row = google.db.sheets.Appointments[1];
  const event = google.db.calendars[MOCK_CALENDARS['Mr Saanp']].events.find((e) => e.id === row[9]);
  assert.equal(row[0], r.reference);
  assert.equal(row[10], 'ACTIVE');
  assert.equal(row[7], '2026-11-16 10:00');
  assert.equal(row[8], '2026-11-16 10:30');
  assert.equal(event.start.dateTime, '2026-11-16T10:00:00-07:00');
  assert.equal(event.extendedProperties.private.mmvh_reference, r.reference);
  assert.match(r.reference, /^MMVH-[A-Z0-9]{6}$/);
  assert.equal(google.db.sheets.CallLog.length, 2);
  assert.equal(google.db.outbox.length, 1);
  assert.equal(google.db.outbox[0].to, EMAIL);
  assert.equal(r.appointment.timezone, 'America/Phoenix');
});

test('E2: failed reschedule keeps the original appointment', async () => {
  const google = new MockGoogle({ seed: 'demo' });
  const deps = { settings: JSON.parse(JSON.stringify(MOCK_SETTINGS)), google, llm: fakeGroq(() => 'fail') };
  const booked = await runRequest(BOOK, deps);
  // Move into the staff meeting -> UNAVAILABLE, original untouched.
  const r1 = await runRequest({ request_id: 'L-6', message: `Reschedule ${booked.reference} to 16 November 2026 at 14:00, email ${EMAIL}` }, deps);
  assert.equal(r1.status, 'UNAVAILABLE');
  // Row update fails after the calendar move -> calendar is reverted.
  google.setFaults({ sheets_update: 'once' });
  const r2 = await runRequest({ request_id: 'L-7', message: `Reschedule ${booked.reference} to 17 November 2026 at 11:00, email ${EMAIL}` }, deps);
  assert.equal(r2.status, 'ERROR');
  const ev = google.db.calendars[MOCK_CALENDARS['Mr Saanp']].events.find((e) => e.extendedProperties && e.extendedProperties.private.mmvh_reference === booked.reference);
  assert.equal(ev.start.dateTime, '2026-11-16T10:00:00-07:00');
  // Shift by 15 minutes overlapping its own slot: allowed (own event ignored).
  const r3 = await runRequest({ request_id: 'L-8', message: `Reschedule ${booked.reference} to 16 November 2026 at 10:15, email ${EMAIL}` }, deps);
  assert.equal(r3.status, 'RESCHEDULED');
  assert.equal(r3.reference, booked.reference);
});

test('E4: existing appointments keep their original duration', async () => {
  const google = new MockGoogle({ seed: 'demo' });
  const deps = { settings: JSON.parse(JSON.stringify(MOCK_SETTINGS)), google, llm: fakeGroq(() => 'fail') };
  const booked = await runRequest(BOOK, deps);
  google.db.sheets.Config.find((r) => r[1] === 'S1.duration_minutes')[2] = '45';
  const moved = await runRequest({ request_id: 'L-9', message: `Reschedule ${booked.reference} to 17 November 2026 at 11:00, email ${EMAIL}` }, deps);
  assert.equal(moved.appointment.end_time, '11:30', 'keeps its 30 minutes');
});

test('same request_id with a different message is rejected, not replayed', async () => {
  const google = new MockGoogle({ seed: 'demo' });
  const deps = { settings: JSON.parse(JSON.stringify(MOCK_SETTINGS)), google, llm: fakeGroq(() => 'fail') };
  await runRequest(BOOK, deps);
  const r = await runRequest(Object.assign({}, BOOK, { message: 'Book a wellness exam for my dog Milo on 17 November 2026 at 10:00.' }), deps);
  assert.equal(r.status, 'REJECTED');
  assert.equal(google.db.sheets.Appointments.length, 2);
});
