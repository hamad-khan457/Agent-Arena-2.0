'use strict';
// Deterministic booking rules + live-availability checks. The LLM never decides
// whether a slot is valid or free: these functions do, using Config and the
// events actually read from Google Calendar.

const {
  stampDate, stampMinuteOfDay, formatStamp, dayCode, dayNumber, addDays,
  instantToStamp, minutesToHm, prettyTime,
} = require('./time');

function fail(code, reason) {
  return { ok: false, code, reason };
}

const DAY_WORDS = { MON: 'Monday', TUE: 'Tuesday', WED: 'Wednesday', THU: 'Thursday', FRI: 'Friday', SAT: 'Saturday', SUN: 'Sunday' };

function listDays(codes) {
  return codes.map((c) => DAY_WORDS[c] || c).join(', ');
}

/**
 * Checks every static booking rule for one appointment.
 * Returns { ok: true, endStamp } or { ok: false, code, reason }.
 */
function validateSlot(config, service, startStamp, durationMin, nowStamp) {
  const provider = config.providers[service.provider];
  const date = stampDate(startStamp);
  const startMin = stampMinuteOfDay(startStamp);
  const endMin = startMin + durationMin;
  const grid = config.gridMinutes;

  if (startMin % grid !== 0) {
    return fail('OFF_GRID', `Appointments start on a ${grid}-minute grid (for example :00, :15, :30 or :45).`);
  }
  if (startStamp < nowStamp) {
    return fail('IN_PAST', `That time is in the past (clinic time is now ${formatStamp(nowStamp)}).`);
  }
  if (startStamp < nowStamp + config.leadMinutes) {
    return fail('TOO_SOON', `Bookings need at least ${config.leadMinutes} minutes' notice; the earliest possible start is ${formatStamp(nowStamp + config.leadMinutes)}.`);
  }
  if (date > config.lastBookingDate) {
    return fail('BEYOND_HORIZON', `We can only book up to ${config.lastBookingDate} at the moment.`);
  }
  const dc = dayCode(date);
  if (!config.clinicDays.includes(dc)) {
    return fail('CLINIC_CLOSED', `The clinic is closed on ${DAY_WORDS[dc]}s (open ${listDays(config.clinicDays)}).`);
  }
  if (config.holidays.includes(date)) {
    return fail('HOLIDAY', `The clinic is closed on ${date} for a holiday.`);
  }
  if (!provider.days.includes(dc)) {
    return fail('PROVIDER_OFF', `${provider.name} does not see patients on ${DAY_WORDS[dc]}s (works ${listDays(provider.days)}).`);
  }
  const open = Math.max(config.open, provider.open);
  const close = Math.min(config.close, provider.close);
  if (startMin < open || endMin > close) {
    return fail('OUTSIDE_HOURS', `A ${durationMin}-minute ${service.name} must fit between ${minutesToHm(open)} and ${minutesToHm(close)}; the last possible start is ${prettyTime(minutesToHm(close - durationMin))}.`);
  }
  if (provider.lunchStart !== null && startMin < provider.lunchEnd && provider.lunchStart < endMin) {
    return fail('LUNCH', `That would overlap ${provider.name}'s lunch break (${minutesToHm(provider.lunchStart)}-${minutesToHm(provider.lunchEnd)}).`);
  }
  return { ok: true, endStamp: startStamp + durationMin };
}

/** Google Calendar items -> [{ id, start, end, allDay, summary }] in clinic stamps. */
function normalizeEvents(items, offsetMin) {
  const out = [];
  for (const e of items || []) {
    if (!e || e.status === 'cancelled' || !e.start) continue;
    if (e.start.date && !e.start.dateTime) {
      const s = dayNumber(e.start.date) * 1440;
      const endDate = e.end && e.end.date ? e.end.date : addDays(e.start.date, 1);
      out.push({ id: e.id, start: s, end: dayNumber(endDate) * 1440, allDay: true, summary: e.summary || '' });
    } else {
      const s = instantToStamp(e.start.dateTime, offsetMin);
      const en = e.end && e.end.dateTime ? instantToStamp(e.end.dateTime, offsetMin) : s;
      if (s === null || en === null) continue;
      out.push({ id: e.id, start: s, end: en, allDay: false, summary: e.summary || '' });
    }
  }
  return out;
}

/** Overlap test; back-to-back (end == start) is allowed. */
function findConflicts(events, startStamp, endStamp, ignoreEventId) {
  return events.filter((e) => e.id !== ignoreEventId && e.start < endStamp && startStamp < e.end);
}

function isClinicWorkingDay(config, dateStr) {
  return config.clinicDays.includes(dayCode(dateStr)) && !config.holidays.includes(dateStr);
}

function nextWorkingDays(config, dateStr, count) {
  const out = [];
  let d = dateStr;
  for (let i = 0; i < 31 && out.length < count; i += 1) {
    d = addDays(d, 1);
    if (isClinicWorkingDay(config, d)) out.push(d);
  }
  return out;
}

/** Calendar read window: requested day through the next two clinic working days. */
function searchWindow(config, dateStr) {
  const next = nextWorkingDays(config, dateStr, 2);
  const lastDay = next.length ? next[next.length - 1] : dateStr;
  return { fromDate: dateStr, toDateExclusive: addDays(lastDay, 1), days: [dateStr].concat(next) };
}

/**
 * E1: up to `max` valid, free starts in chronological order, from the requested
 * time through the next two clinic working days, inside the booking horizon.
 */
function findAlternatives(config, service, durationMin, requestedStamp, events, nowStamp, ignoreEventId, max) {
  const limit = max || 3;
  const { days } = searchWindow(config, stampDate(requestedStamp));
  const out = [];
  for (const d of days) {
    const base = dayNumber(d) * 1440;
    for (let m = 0; m < 1440; m += config.gridMinutes) {
      const s = base + m;
      if (s < requestedStamp) continue;
      const v = validateSlot(config, service, s, durationMin, nowStamp);
      if (!v.ok) continue;
      if (findConflicts(events, s, v.endStamp, ignoreEventId).length) continue;
      out.push({ start: s, end: v.endStamp });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

module.exports = {
  validateSlot,
  normalizeEvents,
  findConflicts,
  nextWorkingDays,
  searchWindow,
  findAlternatives,
  isClinicWorkingDay,
};
