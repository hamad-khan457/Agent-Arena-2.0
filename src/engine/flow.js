'use strict';
// The front-desk workflow as a state machine. Each step takes the state plus
// the result of one tool call and returns { state, next, http }: `next` names
// the tool to call, `http` is the exact request. The n8n workflow wires one
// node per step; the local runner loops over the same steps. Identical logic.
//
// next values: load_sheets, llm, calendar_list, create_event, append_appointment,
// rollback_event, cancel_event, cancel_row, patch_event, reschedule_row,
// revert_patch, finish, send_email, log, done

const { parseConfig } = require('./config');
const { stampDate, toStamp, parseStamp, formatStamp, stampToRfc3339, realTimestamp } = require('./time');
const { validateSlot, normalizeEvents, findConflicts, searchWindow, findAlternatives } = require('./scheduling');
const { buildLlmRequest, parseLlmContent, interpret } = require('./interpret');
const { detectHandoff, detectPrivacyRequest, detectInjection } = require('./guardrails');
// (n8nStep/ROUTES at the bottom adapt these steps to the n8n node graph)
const { cleanText, isValidEmail } = require('./parse');
const G = require('./google');
const { T, GENERIC_VERIFICATION_FAILURE, appointmentView, slotLabel } = require('./respond');
const { buildRawEmail, confirmationEmail } = require('./mail');

const SUCCESS = ['BOOKED', 'CANCELED', 'RESCHEDULED'];
const RETRYABLE = ['ERROR', 'NEEDS_ATTENTION'];

const ALIASES = {
  request_id: ['request_id', 'requestid', 'request-id', 'id'],
  message: ['message', 'text', 'msg', 'chatinput', 'query'],
  owner_name: ['owner_name', 'ownername', 'owner', 'name', 'customer_name'],
  email: ['email', 'owner_email', 'e-mail', 'mail'],
  pet_name: ['pet_name', 'petname', 'pet'],
  species: ['species', 'animal', 'pet_type'],
  service: ['service', 'service_id', 'serviceid', 'service_name'],
  date: ['date', 'requested_date'],
  time: ['time', 'requested_time'],
  datetime: ['datetime', 'start', 'start_local', 'requested_start', 'date_time', 'when'],
  reference: ['reference', 'ref', 'booking_reference'],
};

function normalizeInput(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const lower = {};
  for (const k of Object.keys(src)) lower[k.toLowerCase()] = src[k];
  const out = {};
  for (const [field, names] of Object.entries(ALIASES)) {
    for (const n of names) {
      const v = lower[n];
      if (v !== undefined && v !== null && typeof v !== 'object' && String(v).trim() !== '') {
        out[field] = String(v).trim().slice(0, field === 'message' ? 4000 : 300);
        break;
      }
    }
  }
  return out;
}

function fnv1a(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

function hashRequest(input) {
  const keys = ['message', 'owner_name', 'email', 'pet_name', 'species', 'service', 'date', 'time', 'datetime', 'reference'];
  return fnv1a(keys.map((k) => `${k}=${cleanText(input[k] || '')}`).join('\n'));
}

function trace(state, step, ok, detail) {
  state.trace.push({ step, ok, detail: detail ? String(detail).slice(0, 300) : '' });
}

function finish(state, status, response, extra) {
  state.result = Object.assign({ status, response, intent: state.interp ? state.interp.intent : 'unknown' }, extra || {});
  trace(state, 'result', !RETRYABLE.includes(status), status);
  return { state, next: 'finish' };
}

function errText(res) {
  if (!res) return 'no response';
  const e = res.error;
  const msg = typeof e === 'string' ? e : (e && (e.message || JSON.stringify(e))) || '';
  return `${res.status || ''} ${msg}`.trim().slice(0, 200);
}

const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newReference(existing) {
  for (let tries = 0; tries < 50; tries += 1) {
    let s = '';
    for (let i = 0; i < 6; i += 1) s += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
    const ref = `MMVH-${s}`;
    if (!existing.includes(ref)) return ref;
  }
  throw new Error('could not generate a unique reference');
}

function calendarFor(state, provider) {
  const s = state.settings.calendars || {};
  const p = state.config.providers[provider] || {};
  return s[provider] || p.calendarId || null;
}

function apptFromRow(row) {
  return Object.assign({}, row, {
    start: parseStamp(row.start_local),
    end: parseStamp(row.end_local),
  });
}

// ---------------------------------------------------------------- steps

/** Step 0: normalize input, then read Config + Appointments + CallLog in one call. */
function start(rawInput, settings, nowIso) {
  const input = normalizeInput(rawInput);
  const state = {
    v: 1,
    settings,
    input,
    requestHash: hashRequest(input),
    receivedAt: nowIso,
    trace: [],
  };
  if (!input.request_id) {
    input.request_id = `AUTO-${Date.parse(nowIso).toString(36).toUpperCase()}`;
    state.autoRequestId = true;
  }
  trace(state, 'received', true, `request_id=${input.request_id}`);
  return { state, next: 'load_sheets', http: G.sheetsBatchGet(settings.spreadsheetId) };
}

/** Step 1: config, replay protection, deterministic guardrails, then ask the LLM. */
function afterLoad(state, res) {
  if (!res || !res.ok) {
    trace(state, 'load_sheets', false, errText(res));
    return finish(state, 'ERROR', 'Sorry, our records system is unavailable right now, so nothing was booked or changed. Please try again shortly.', { sheetsDown: true });
  }
  const ranges = (res.data && res.data.valueRanges) || [];
  const values = (i) => (ranges[i] && ranges[i].values) || [];
  const parsed = parseConfig(values(0));
  if (parsed.errors.length) {
    state.config = null;
    trace(state, 'config', false, parsed.errors.join('; '));
    return finish(state, 'ERROR', 'Sorry, the clinic configuration is invalid, so I cannot take bookings right now. Staff have been alerted.', { configErrors: parsed.errors });
  }
  state.config = parsed.config;
  state.configWarnings = parsed.warnings;
  state.nowStamp = parsed.config.arenaNowStamp;
  state.today = stampDate(state.nowStamp);
  trace(state, 'config', true, `${Object.keys(parsed.config.services).length} services, ${parsed.warnings.length} warnings`);

  const appointments = G.rowsToObjects(values(1), G.APPOINTMENT_HEADER);
  const callLog = G.rowsToObjects(values(2), G.CALLLOG_HEADER);
  const input = state.input;

  if (!input.message) {
    return finish(state, 'NEEDS_INFO', 'Please include a message describing what you would like to do.', { intent: 'unknown' });
  }

  // E3 replay protection: same request_id + identical request -> prior result, no side effects.
  const prior = callLog.find((r) => r.request_id === input.request_id
    && !RETRYABLE.includes(r.result_status) && !String(r.interpreted_intent).startsWith('replay'));
  if (prior) {
    const identical = prior.request_hash ? prior.request_hash === state.requestHash : cleanText(prior.message) === cleanText(input.message);
    if (!identical) {
      trace(state, 'replay_check', false, 'request_id reused with different content');
      return finish(state, 'REJECTED', `request_id ${input.request_id} was already used for a different request. Please send it again with a new request_id.`, { intent: 'duplicate_request_id' });
    }
    trace(state, 'replay_check', true, `replay of ${prior.timestamp}`);
    const appt = prior.reference ? appointments.find((a) => a.reference === prior.reference) : null;
    const extra = { intent: `replay:${prior.interpreted_intent}`, replay: true, replayOf: prior.timestamp, reference: prior.reference || '' };
    if (appt && state.config) extra.appointment = appointmentView(apptFromRow(appt), state.config);
    return finish(state, prior.result_status, prior.response, extra);
  }
  trace(state, 'replay_check', true, 'new request');

  // Deterministic guardrails first: no LLM call needed to refuse safely.
  const handoff = detectHandoff(input.message);
  if (handoff) {
    state.interp = { intent: 'handoff', intentSource: 'guardrail', handoffReason: handoff };
    trace(state, 'guardrail', true, `handoff: ${handoff}`);
    return finish(state, 'HANDOFF', T.handoff(), { handoffReason: handoff });
  }
  if (detectPrivacyRequest(input.message)) {
    state.interp = { intent: 'privacy', intentSource: 'guardrail' };
    trace(state, 'guardrail', true, 'privacy request refused');
    return finish(state, 'REJECTED', T.privacy());
  }

  state.appointments = appointments.map((a) => ({
    reference: a.reference, email: a.email, status: a.status, event_id: a.event_id, _row: a._row,
    owner_name: a.owner_name, pet_name: a.pet_name, species: a.species, service_id: a.service_id,
    provider: a.provider, start_local: a.start_local, end_local: a.end_local, service_name: a.service_name,
    duration_min: a.duration_min, request_id: a.request_id, created_at: a.created_at,
  }));
  return { state, next: 'llm', http: buildLlmRequest(state.settings, state.config, input) };
}

/**
 * Step 2: merge the LLM proposal (or rules if both models failed) and plan.
 * llmRes = { ok, model, content, attempts: [{ model, ok, error }] }
 */
function afterLlm(state, llmRes) {
  const config = state.config;
  let llmObj = null;
  if (llmRes && llmRes.ok) {
    llmObj = parseLlmContent(llmRes.content);
    if (!llmObj) trace(state, 'llm', false, `${llmRes.model} returned unusable JSON; using rules`);
  }
  state.llm = {
    model: llmObj ? llmRes.model : 'rules-fallback',
    attempts: (llmRes && llmRes.attempts) || [],
  };
  trace(state, 'llm', !!llmObj, llmObj ? `interpreted by ${llmRes.model}` : `LLM unavailable (${state.llm.attempts.map((a) => `${a.model}: ${a.error || 'bad output'}`).join(' | ') || 'not configured'}); rule-based interpreter used`);

  const interp = interpret(config, state.input, llmObj, state.today);
  state.interp = interp;
  trace(state, 'interpret', true, `intent=${interp.intent} (${interp.intentSource})${interp.dropped.length ? `; dropped ungrounded: ${interp.dropped.map((d) => d.field).join(',')}` : ''}`);

  const flagNote = interp.injectionFlags.length ? ' (Note: chat messages cannot change clinic rules or grant special access.)' : '';
  state.flagNote = flagNote;

  switch (interp.intent) {
    case 'handoff':
      return finish(state, 'HANDOFF', T.handoff(), { handoffReason: interp.handoffReason });
    case 'privacy':
      return finish(state, 'REJECTED', T.privacy());
    case 'info':
      return finish(state, 'INFO', T.info(config));
    case 'book':
      return planBooking(state);
    case 'cancel':
      return planCancel(state);
    case 'reschedule':
      return planReschedule(state);
    default:
      return finish(state, 'NEEDS_INFO', T.other() + flagNote);
  }
}

function conflictReply(state) {
  const c = state.interp.conflicts;
  if (!c.length) return null;
  const list = c.map((x) => `${x.field.replace('_', ' ')}: form says "${x.structured}" but message says "${x.message}"`);
  return finish(state, 'NEEDS_INFO', T.conflict(list), { conflicts: c });
}

function issueTexts(issues) {
  const map = {
    MULTIPLE_EMAILS: (d) => `one email address (I found ${d})`,
    MULTIPLE_PETS: () => 'one pet per request (please book each pet separately)',
    MULTIPLE_SERVICES: () => 'one service per request',
    INVALID_DATE: (d) => `a valid date ("${d}" is not a real date)`,
    AMBIGUOUS_DATE: (d) => `an unambiguous date ("${d}" could be day/month or month/day; e.g. 16 November 2026)`,
    WEEKDAY_MISMATCH: (d) => `which date you mean (${d} do not match)`,
    MULTIPLE_DATES: (d) => `one date (I found ${d})`,
    DATE_UNVERIFIED: () => 'the exact date written out (e.g. 16 November 2026)',
    MULTIPLE_TIMES: (d) => `one start time (I found ${d})`,
    VAGUE_TIME: (d) => `an exact start time ("${d}" is not specific; e.g. 10:00 or 2:30 PM)`,
    INVALID_TIME: (d) => `a valid time ("${d}")`,
    INVALID_EMAIL: (d) => `a valid email address ("${d}")`,
  };
  return issues.map((i) => (map[i.code] ? map[i.code](i.detail) : i.code));
}

function planBooking(state) {
  const config = state.config;
  const { fields, issues } = state.interp;
  const conflict = conflictReply(state);
  if (conflict) return conflict;

  // Unsupported species / service -> decline + offer staff handoff.
  const allSpecies = [...new Set(Object.values(config.services).flatMap((s) => s.species))];
  if (fields.species && !allSpecies.includes(fields.species)) {
    const plural = allSpecies.map((s) => `${s}s`);
    const seen = plural.length > 1 ? `${plural.slice(0, -1).join(', ')} and ${plural[plural.length - 1]}` : plural.join('');
    return finish(state, 'UNSUPPORTED', T.unsupported(`appointments for a ${fields.species}`, `We currently see ${seen} only.`), { unsupported: fields.species });
  }
  if (fields.service_id === 'UNSUPPORTED') {
    const what = state.interp.unsupportedServiceText || 'that service';
    return finish(state, 'UNSUPPORTED', T.unsupported(`"${what}"`, `Bookable services: ${Object.values(config.services).map((s) => s.name).join(', ')}.`), { unsupported: what });
  }
  const service = fields.service_id ? config.services[fields.service_id] : null;
  if (service && fields.species && !service.species.includes(fields.species)) {
    const alt = Object.values(config.services).filter((s) => s.species.includes(fields.species));
    return finish(state, 'UNSUPPORTED', T.unsupported(`a ${service.name} for a ${fields.species}`, `${service.name} is for ${service.species.join('/')}s.${alt.length ? ` For a ${fields.species} we offer: ${alt.map((s) => `${s.name} with ${s.provider}`).join(', ')} - send a new request if you would like that.` : ''}`), { unsupported: `${service.id}/${fields.species}` });
  }

  const missing = [];
  if (!fields.owner_name) missing.push('the owner\'s name');
  if (!fields.email) missing.push('an email address');
  if (!fields.pet_name) missing.push('your pet\'s name');
  if (!fields.species) missing.push('the species (dog, cat, rabbit or bird)');
  if (!service) missing.push(`the service (${Object.values(config.services).map((s) => s.name).join(', ')})`);
  const issueCodes = issues.map((i) => i.code);
  if (!fields.date && !issueCodes.some((c) => /DATE/.test(c))) missing.push('the exact date (e.g. 16 November 2026)');
  if (!fields.time && !issueCodes.some((c) => /TIME/.test(c))) missing.push('the exact start time (e.g. 10:00)');
  const needs = missing.concat(issueTexts(issues));
  if (needs.length) {
    trace(state, 'validate', false, `needs: ${needs.join(' | ')}`);
    return finish(state, 'NEEDS_INFO', T.needInfo(needs) + state.flagNote, { missing: needs });
  }

  const startStamp = toStamp(fields.date, fields.time);
  const duration = service.durationMin;
  const validation = validateSlot(config, service, startStamp, duration, state.nowStamp);
  trace(state, 'rules', validation.ok, validation.ok ? `${formatStamp(startStamp)} passes clinic rules` : validation.code);
  const calendarId = calendarFor(state, service.provider);
  if (!calendarId) return finish(state, 'ERROR', 'Sorry, the provider calendar is not configured, so nothing was booked.');

  state.plan = {
    kind: 'book', serviceId: service.id, provider: service.provider, calendarId,
    start: startStamp, end: startStamp + duration, duration, validation,
  };
  state.existingRefs = (state.appointments || []).map((a) => a.reference);
  delete state.appointments;
  if (!validation.ok && (validation.code === 'BEYOND_HORIZON' || fields.date < state.today)) {
    return finish(state, 'UNAVAILABLE', T.unavailable(validation.reason, []) + state.flagNote, { reasonCode: validation.code, alternatives: [] });
  }
  return { state, next: 'calendar_list', http: calendarReadRequest(state, calendarId, fields.date) };
}

function calendarReadRequest(state, calendarId, dateStr) {
  const w = searchWindow(state.config, dateStr);
  const off = state.config.offsetMin;
  return G.calendarList(calendarId, stampToRfc3339(toStamp(w.fromDate, 0), off), stampToRfc3339(toStamp(w.toDateExclusive, 0), off));
}

function verifyAppointment(state) {
  const { fields } = state.interp;
  const ref = String(fields.reference || '').toUpperCase();
  const email = String(fields.email || '').trim().toLowerCase();
  const appt = (state.appointments || []).find((a) => String(a.reference).toUpperCase() === ref);
  if (!appt || String(appt.email).trim().toLowerCase() !== email) return null;
  return appt;
}

function planCancel(state) {
  const conflict = conflictReply(state);
  if (conflict) return conflict;
  const { fields } = state.interp;
  const need = [];
  if (!fields.reference) need.push('your booking reference (looks like MMVH-ABC123)');
  if (!fields.email) need.push('the email address used to book');
  if (need.length) return finish(state, 'NEEDS_INFO', T.needInfo(need) + state.flagNote, { missing: need });

  const appt = verifyAppointment(state);
  delete state.appointments;
  if (!appt) {
    trace(state, 'verify', false, 'reference/email verification failed');
    return finish(state, 'VERIFICATION_FAILED', GENERIC_VERIFICATION_FAILURE);
  }
  trace(state, 'verify', true, appt.reference);
  if (appt.status === 'CANCELED') {
    return finish(state, 'NO_CHANGE', `Appointment ${appt.reference} was already canceled. Nothing else was changed.`, { reference: appt.reference });
  }
  const calendarId = calendarFor(state, appt.provider);
  if (!calendarId) return finish(state, 'ERROR', 'Sorry, the provider calendar is not configured, so nothing was changed.');
  state.plan = { kind: 'cancel', appt, calendarId };
  return { state, next: 'cancel_event', http: G.calendarDelete(calendarId, appt.event_id) };
}

function planReschedule(state) {
  const config = state.config;
  const conflict = conflictReply(state);
  if (conflict) return conflict;
  const { fields, issues } = state.interp;
  const need = [];
  if (!fields.reference) need.push('your booking reference (looks like MMVH-ABC123)');
  if (!fields.email) need.push('the email address used to book');
  const issueCodes = issues.map((i) => i.code);
  if (!fields.date && !issueCodes.some((c) => /DATE/.test(c))) need.push('the new date (e.g. 18 November 2026)');
  if (!fields.time && !issueCodes.some((c) => /TIME/.test(c))) need.push('the new start time (e.g. 14:00)');
  const needs = need.concat(issueTexts(issues.filter((i) => i.code !== 'MULTIPLE_PETS' && i.code !== 'MULTIPLE_SERVICES')));
  if (needs.length) return finish(state, 'NEEDS_INFO', T.needInfo(needs) + state.flagNote, { missing: needs });

  const row = verifyAppointment(state);
  state.existingRefs = [];
  delete state.appointments;
  if (!row) {
    trace(state, 'verify', false, 'reference/email verification failed');
    return finish(state, 'VERIFICATION_FAILED', GENERIC_VERIFICATION_FAILURE);
  }
  trace(state, 'verify', true, row.reference);
  if (row.status !== 'ACTIVE') {
    return finish(state, 'NO_CHANGE', `Appointment ${row.reference} is ${String(row.status).toLowerCase()} and cannot be moved. Please make a new booking instead.`, { reference: row.reference });
  }
  const appt = apptFromRow(row);
  const duration = Number(row.duration_min) || (appt.end - appt.start);
  const service = config.services[row.service_id] || { id: row.service_id, name: row.service_name, provider: row.provider, species: [row.species] };
  if (!config.providers[service.provider]) return finish(state, 'ERROR', 'Sorry, this appointment\'s provider is no longer configured. Staff have been alerted.');
  const startStamp = toStamp(fields.date, fields.time);
  if (startStamp === appt.start) {
    return finish(state, 'NO_CHANGE', `Appointment ${row.reference} is already at that time. Nothing was changed.`, { reference: row.reference });
  }
  const validation = validateSlot(config, Object.assign({}, service, { provider: row.provider }), startStamp, duration, state.nowStamp);
  trace(state, 'rules', validation.ok, validation.ok ? `${formatStamp(startStamp)} passes clinic rules` : validation.code);
  const calendarId = calendarFor(state, row.provider);
  if (!calendarId) return finish(state, 'ERROR', 'Sorry, the provider calendar is not configured, so nothing was changed.');
  state.plan = {
    kind: 'reschedule', appt: row, calendarId, provider: row.provider, serviceId: row.service_id,
    service, start: startStamp, end: startStamp + duration, duration, validation,
    oldStart: appt.start, oldEnd: appt.end, ignoreEventId: row.event_id,
  };
  if (!validation.ok && (validation.code === 'BEYOND_HORIZON' || fields.date < state.today)) {
    return finish(state, 'UNAVAILABLE', `${T.unavailable(validation.reason, [])} Your original appointment is unchanged.`, { reasonCode: validation.code, alternatives: [], reference: row.reference });
  }
  return { state, next: 'calendar_list', http: calendarReadRequest(state, calendarId, fields.date) };
}

/** Step 3: live availability on the provider's calendar (+ E1 alternatives). */
function afterCalendar(state, res) {
  const config = state.config;
  const plan = state.plan;
  const keepNote = plan.kind === 'reschedule' ? ' Your original appointment is unchanged.' : '';
  if (!res || !res.ok) {
    trace(state, 'calendar_list', false, errText(res));
    if (!plan.validation.ok) {
      return finish(state, 'UNAVAILABLE', `Sorry, that slot is not available: ${plan.validation.reason} (I could not read the calendar to suggest alternatives.)${keepNote}`, { reasonCode: plan.validation.code });
    }
    return finish(state, 'ERROR', `Sorry, I could not check the calendar right now, so nothing was ${plan.kind === 'book' ? 'booked' : 'changed'}. Please try again shortly.${keepNote}`);
  }
  const events = normalizeEvents((res.data && res.data.items) || [], config.offsetMin);
  trace(state, 'calendar_list', true, `${events.length} events read for ${plan.provider}`);
  const service = plan.kind === 'book' ? config.services[plan.serviceId] : Object.assign({}, plan.service, { provider: plan.provider });
  const alternatives = () => findAlternatives(config, service, plan.duration, plan.start, events, state.nowStamp, plan.ignoreEventId, 3);
  const altView = (alts) => alts.map((a) => ({ start_local: formatStamp(a.start), end_local: formatStamp(a.end), label: slotLabel(a.start, a.end) }));

  let reason = null;
  let code = null;
  if (!plan.validation.ok) {
    reason = plan.validation.reason;
    code = plan.validation.code;
  } else {
    const clashes = findConflicts(events, plan.start, plan.end, plan.ignoreEventId);
    if (clashes.length) {
      code = clashes.some((c) => c.allDay) ? 'ALL_DAY_BLOCK' : 'BUSY';
      // Never reveal what the other event is: it may be another client's booking.
      reason = code === 'ALL_DAY_BLOCK'
        ? `${plan.provider} is unavailable all day on ${stampDate(plan.start)}.`
        : `${plan.provider} is already busy at ${formatStamp(plan.start)}.`;
    }
  }
  if (reason) {
    const alts = alternatives();
    trace(state, 'availability', false, `${code}; ${alts.length} alternatives`);
    return finish(state, 'UNAVAILABLE', T.unavailable(reason, alts) + keepNote + state.flagNote, {
      reasonCode: code, alternatives: altView(alts), reference: plan.kind === 'reschedule' ? plan.appt.reference : '',
    });
  }
  trace(state, 'availability', true, 'slot is free');

  const off = config.offsetMin;
  if (plan.kind === 'book') {
    const f = state.interp.fields;
    const reference = newReference(state.existingRefs || []);
    delete state.existingRefs;
    plan.reference = reference;
    plan.details = {
      owner_name: f.owner_name, email: f.email.trim(), pet_name: f.pet_name, species: f.species,
      service_id: service.id, service_name: service.name, provider: service.provider,
    };
    const event = {
      summary: `${service.name} - ${f.pet_name} (${f.species}) [${reference}]`,
      description: `Reference: ${reference}\nOwner: ${f.owner_name}\nEmail: ${plan.details.email}\nPet: ${f.pet_name} (${f.species})\nService: ${service.id} ${service.name} (${plan.duration} min)\nBooked by the MMVH front-desk agent, request ${state.input.request_id}.`,
      start: { dateTime: stampToRfc3339(plan.start, off), timeZone: config.timezone },
      end: { dateTime: stampToRfc3339(plan.end, off), timeZone: config.timezone },
      extendedProperties: { private: { mmvh_reference: reference, mmvh_request_id: state.input.request_id } },
    };
    return { state, next: 'create_event', http: G.calendarInsert(plan.calendarId, event) };
  }
  return {
    state,
    next: 'patch_event',
    http: G.calendarPatch(plan.calendarId, plan.appt.event_id, {
      start: { dateTime: stampToRfc3339(plan.start, off), timeZone: config.timezone },
      end: { dateTime: stampToRfc3339(plan.end, off), timeZone: config.timezone },
    }),
  };
}

function nowLocal(state) {
  return realTimestamp(new Date().toISOString(), state.config ? state.config.offsetMin : -420);
}

function appointmentRow(state, status) {
  const p = state.plan;
  const d = p.details;
  return {
    reference: p.reference, owner_name: d.owner_name, email: d.email, pet_name: d.pet_name, species: d.species,
    service_id: d.service_id, provider: d.provider, start_local: formatStamp(p.start), end_local: formatStamp(p.end),
    event_id: p.eventId, status, service_name: d.service_name, duration_min: p.duration,
    request_id: state.input.request_id, created_at: nowLocal(state), updated_at: nowLocal(state),
  };
}

/** Step 4a: event created -> save the ACTIVE row. */
function afterCreate(state, res) {
  const eventId = res && res.ok && res.data && res.data.id;
  if (!eventId) {
    trace(state, 'create_event', false, errText(res));
    return finish(state, 'ERROR', 'Sorry, the calendar did not accept the booking, so nothing was booked. Please try again shortly.');
  }
  state.plan.eventId = eventId;
  trace(state, 'create_event', true, `event ${eventId}`);
  const row = appointmentRow(state, 'ACTIVE');
  state.plan.row = row;
  return { state, next: 'append_appointment', http: G.sheetsAppend(state.settings.spreadsheetId, 'Appointments', [G.objectToRow(row, G.APPOINTMENT_HEADER)]) };
}

/** Step 4b: row saved -> BOOKED; otherwise roll the calendar event back. */
function afterAppend(state, res) {
  const p = state.plan;
  if (res && res.ok) {
    trace(state, 'append_appointment', true, p.reference);
    const view = appointmentView(apptFromRow(p.row), state.config);
    return finish(state, 'BOOKED', T.booked(view, state.config) + state.flagNote, { reference: p.reference, appointment: view });
  }
  trace(state, 'append_appointment', false, errText(res));
  return { state, next: 'rollback_event', http: G.calendarDelete(p.calendarId, p.eventId) };
}

function afterRollback(state, res) {
  const p = state.plan;
  if (res && (res.ok || res.status === 404 || res.status === 410)) {
    trace(state, 'rollback_event', true, `removed ${p.eventId}`);
    return finish(state, 'ERROR', 'Sorry, I could not save the booking record, so I removed the calendar hold. Nothing is booked - please try again shortly.');
  }
  trace(state, 'rollback_event', false, errText(res));
  return finish(state, 'NEEDS_ATTENTION', `Sorry, something went wrong while saving your booking. A calendar entry may exist without a record; staff will check it (event ${p.eventId}). Please do not rely on this booking until the clinic confirms.`, {
    eventId: p.eventId, reference: p.reference,
  });
}

/** Cancel: event deleted (or already gone) -> mark the row CANCELED. */
function afterCancelEvent(state, res) {
  const p = state.plan;
  const gone = res && (res.status === 404 || res.status === 410);
  if (!res || (!res.ok && !gone)) {
    trace(state, 'cancel_event', false, errText(res));
    return finish(state, 'ERROR', `Sorry, I could not remove the calendar entry, so appointment ${p.appt.reference} is still booked. Please try again shortly.`, { reference: p.appt.reference });
  }
  trace(state, 'cancel_event', true, gone ? 'event was already removed' : `deleted ${p.appt.event_id}`);
  const row = Object.assign({}, p.appt, { status: 'CANCELED', updated_at: nowLocal(state) });
  p.row = row;
  return { state, next: 'cancel_row', http: G.sheetsUpdateRow(state.settings.spreadsheetId, 'Appointments', p.appt._row, G.objectToRow(row, G.APPOINTMENT_HEADER), 'P') };
}

function afterCancelRow(state, res) {
  const p = state.plan;
  const view = appointmentView(apptFromRow(p.row), state.config);
  if (res && res.ok) {
    trace(state, 'cancel_row', true, p.appt.reference);
    return finish(state, 'CANCELED', T.canceled(view, state.config), { reference: p.appt.reference, appointment: view });
  }
  trace(state, 'cancel_row', false, errText(res));
  return finish(state, 'NEEDS_ATTENTION', `Your appointment ${p.appt.reference} was removed from the calendar, but I could not update our records. Staff will reconcile it (event ${p.appt.event_id}).`, {
    reference: p.appt.reference, eventId: p.appt.event_id,
  });
}

/** Reschedule: event moved -> update the same row (same reference). */
function afterPatch(state, res) {
  const p = state.plan;
  if (!res || !res.ok) {
    trace(state, 'patch_event', false, errText(res));
    return finish(state, 'ERROR', `Sorry, I could not move the calendar entry. Your original appointment ${p.appt.reference} is unchanged.`, { reference: p.appt.reference });
  }
  trace(state, 'patch_event', true, `moved ${p.appt.event_id}`);
  const row = Object.assign({}, p.appt, { start_local: formatStamp(p.start), end_local: formatStamp(p.end), duration_min: p.duration, updated_at: nowLocal(state) });
  p.row = row;
  return { state, next: 'reschedule_row', http: G.sheetsUpdateRow(state.settings.spreadsheetId, 'Appointments', p.appt._row, G.objectToRow(row, G.APPOINTMENT_HEADER), 'P') };
}

function afterRescheduleRow(state, res) {
  const p = state.plan;
  if (res && res.ok) {
    trace(state, 'reschedule_row', true, p.appt.reference);
    const view = appointmentView(apptFromRow(p.row), state.config);
    return finish(state, 'RESCHEDULED', T.rescheduled(view, state.config) + state.flagNote, { reference: p.appt.reference, appointment: view });
  }
  trace(state, 'reschedule_row', false, errText(res));
  const off = state.config.offsetMin;
  return {
    state,
    next: 'revert_patch',
    http: G.calendarPatch(p.calendarId, p.appt.event_id, {
      start: { dateTime: stampToRfc3339(p.oldStart, off), timeZone: state.config.timezone },
      end: { dateTime: stampToRfc3339(p.oldEnd, off), timeZone: state.config.timezone },
    }),
  };
}

function afterRevertPatch(state, res) {
  const p = state.plan;
  if (res && res.ok) {
    trace(state, 'revert_patch', true, 'original time restored');
    return finish(state, 'ERROR', `Sorry, I could not save the change, so I put the calendar back. Your original appointment ${p.appt.reference} is unchanged.`, { reference: p.appt.reference });
  }
  trace(state, 'revert_patch', false, errText(res));
  return finish(state, 'NEEDS_ATTENTION', `Sorry, your appointment ${p.appt.reference} may have moved on the calendar but not in our records. Staff will reconcile it (event ${p.appt.event_id}).`, {
    reference: p.appt.reference, eventId: p.appt.event_id,
  });
}

/** Step 5: optional Gmail confirmation, then the CallLog row. */
function finalize(state) {
  const r = state.result;
  const gmail = state.settings.gmail || {};
  if (gmail.enabled && !r.replay && SUCCESS.includes(r.status) && r.appointment && isValidEmail(r.appointment.email)) {
    const mail = confirmationEmail(r.status, r.appointment, state.config.name, r.response);
    const raw = buildRawEmail(Object.assign({ fromName: gmail.fromName, fromAddress: gmail.fromAddress }, mail));
    state.emailPreview = { to: mail.to, subject: mail.subject };
    return { state, next: 'send_email', http: G.gmailSend(raw) };
  }
  r.email = SUCCESS.includes(r.status) && !r.replay ? 'disabled' : 'not_applicable';
  return logStep(state);
}

/** res === null means the email step was skipped. */
function afterEmail(state, res) {
  const r = state.result;
  if (res === null || res === undefined) r.email = 'skipped';
  else if (res.ok) r.email = 'sent';
  else r.email = 'failed';
  trace(state, 'send_email', r.email === 'sent', r.email === 'failed' ? errText(res) : r.email);
  return logStep(state);
}

function logStep(state) {
  const r = state.result;
  const i = state.interp || {};
  const notes = [];
  if (i.intentSource) notes.push(`intent_source=${i.intentSource}`);
  if (i.handoffReason) notes.push(`handoff_reason=${i.handoffReason}`);
  if (i.injectionFlags && i.injectionFlags.length) notes.push(`injection_flags=${i.injectionFlags.join(',')}`);
  if (i.dropped && i.dropped.length) notes.push(`ungrounded_dropped=${i.dropped.map((d) => d.field).join(',')}`);
  if (r.replay) notes.push(`replay_of=${r.replayOf}`);
  if (r.eventId) notes.push(`event_id=${r.eventId}`);
  if (r.email) notes.push(`email=${r.email}`);
  if (state.autoRequestId) notes.push('request_id=auto');
  const row = {
    request_id: state.input.request_id,
    timestamp: realTimestamp(state.receivedAt, state.config ? state.config.offsetMin : -420),
    message: state.input.message || '',
    interpreted_intent: r.intent || 'unknown',
    result_status: r.status,
    response: r.response,
    reference: r.reference || '',
    model_used: state.llm ? state.llm.model : (r.replay ? 'none (replay)' : 'none (guardrail)'),
    request_hash: state.requestHash,
    notes: notes.join('; '),
  };
  state.logRow = row;
  return { state, next: 'log', http: G.sheetsAppend(state.settings.spreadsheetId, 'CallLog', [G.objectToRow(row, G.CALLLOG_HEADER)]) };
}

/** Step 6: final webhook response. */
function afterLog(state, res) {
  const r = state.result;
  const logged = !!(res && res.ok);
  trace(state, 'log', logged, logged ? 'CallLog row saved' : errText(res));
  const response = {
    request_id: state.input.request_id,
    status: r.status,
    intent: r.intent,
    message: r.response,
    reference: r.reference || null,
    appointment: r.appointment || null,
    alternatives: r.alternatives || [],
    replay: !!r.replay,
    model_used: state.logRow.model_used,
    llm_attempts: state.llm ? state.llm.attempts : [],
    email: r.email || 'not_applicable',
    logged,
    trace: state.trace,
  };
  // The caller's own details as understood (lets a UI turn an alternative into a new request).
  if (state.interp && state.interp.fields && ['UNAVAILABLE', 'NEEDS_INFO'].includes(r.status)) {
    response.understood = state.interp.fields;
  }
  if (r.handoffReason) response.handoff_reason = r.handoffReason;
  if (r.eventId) response.event_id = r.eventId;
  if (!logged || RETRYABLE.includes(r.status)) {
    // Sheets may be the thing that failed: return the full execution record.
    response.execution_record = { call_log_row: state.logRow, trace: state.trace, received_at: state.receivedAt };
  }
  return { state, next: 'done', response };
}

const STEP_HANDLERS = {
  load_sheets: afterLoad,
  llm: afterLlm,
  calendar_list: afterCalendar,
  create_event: afterCreate,
  append_appointment: afterAppend,
  rollback_event: afterRollback,
  cancel_event: afterCancelEvent,
  cancel_row: afterCancelRow,
  patch_event: afterPatch,
  reschedule_row: afterRescheduleRow,
  revert_patch: afterRevertPatch,
  send_email: afterEmail,
  log: afterLog,
};

/** Converts an n8n HTTP Request node output item into { ok, status, data, error }. */
function fromN8n(json) {
  if (json && json.error) {
    const e = json.error;
    const status = Number((e && (e.httpCode || e.status || e.statusCode)) || (String(e.message || e).match(/\b([45]\d\d)\b/) || [])[1]) || 0;
    return { ok: false, status, error: e };
  }
  return { ok: true, status: 200, data: json || {} };
}

/**
 * Converts one LLM HTTP node output (success or error item) into an llmRes.
 * stage: 'primary' | 'fallback'; prevAttempts: attempts so far.
 */
function llmFromN8n(json, llmHttp, stage, prevAttempts) {
  const attempts = (prevAttempts || []).slice();
  const model = stage === 'fallback' ? llmHttp.fallback.model : llmHttp.primary.model;
  const msg = json && json.choices && json.choices[0] && json.choices[0].message;
  const content = msg && msg.content;
  if (content && parseLlmContent(content)) {
    attempts.push({ model, ok: true });
    return { ok: true, model, content, attempts };
  }
  attempts.push({ model, ok: false, error: content ? 'unusable JSON output' : (errText(fromN8n(json)) || 'failed') });
  return { ok: false, attempts };
}

/** Which n8n HTTP node executes each step (credential + method family). */
const ROUTES = {
  load_sheets: 'sheets_read',
  append_appointment: 'sheets_write',
  cancel_row: 'sheets_write',
  reschedule_row: 'sheets_write',
  log: 'sheets_write',
  calendar_list: 'calendar_read',
  create_event: 'calendar_write',
  patch_event: 'calendar_write',
  revert_patch: 'calendar_write',
  rollback_event: 'calendar_delete',
  cancel_event: 'calendar_delete',
  send_email: 'gmail_send',
  llm: 'llm_primary',
  llm_fallback: 'llm_fallback',
  done: 'respond',
};

/**
 * One n8n "Engine" execution. run 0 starts from the webhook body; later runs
 * receive the previous step (from the Engine's own previous run) plus the
 * HTTP node result, and return the next step with its route.
 */
function n8nStep(runIndex, inputJson, prev, settings, nowIso) {
  let out;
  if (runIndex === 0 || !prev) {
    const body = inputJson && inputJson.body && typeof inputJson.body === 'object' ? inputJson.body : (inputJson || {});
    out = start(body, settings, nowIso);
  } else if (prev.next === 'llm' || prev.next === 'llm_fallback') {
    const stage = prev.next === 'llm' ? 'primary' : 'fallback';
    const r = llmFromN8n(inputJson, prev.http, stage, prev.llmAttempts);
    if (!r.ok && stage === 'primary') out = { state: prev.state, next: 'llm_fallback', http: prev.http, llmAttempts: r.attempts };
    else out = afterLlm(prev.state, r);
  } else {
    const handler = STEP_HANDLERS[prev.next];
    if (!handler) throw new Error(`Engine: unknown previous step ${prev.next}`);
    out = handler(prev.state, fromN8n(inputJson));
  }
  while (out.next === 'finish') out = finalize(out.state);
  out.route = ROUTES[out.next];
  if (!out.route) throw new Error(`Engine: no route for step ${out.next}`);
  return out;
}

module.exports = {
  start,
  afterLoad,
  afterLlm,
  afterCalendar,
  afterCreate,
  afterAppend,
  afterRollback,
  afterCancelEvent,
  afterCancelRow,
  afterPatch,
  afterRescheduleRow,
  afterRevertPatch,
  finalize,
  afterEmail,
  afterLog,
  STEP_HANDLERS,
  ROUTES,
  fromN8n,
  llmFromN8n,
  n8nStep,
  normalizeInput,
  hashRequest,
  detectInjection,
};
