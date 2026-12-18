'use strict';
// Clinic rules live in the Google Sheet "Config" tab as readable rows:
//   section | key | value | notes
// The workflow reads that tab on every request (runtime config loading, E4),
// so changing e.g. S1.duration_minutes takes effect without editing logic.

const { hmToMinutes, isValidDate, parseStamp, parseOffset, DAY_CODES } = require('./time');

const CONFIG_HEADER = ['section', 'key', 'value', 'notes'];

const DEFAULT_CONFIG_ROWS = [
  ['clinic', 'name', 'Meow Meow Veterinary Hospital', ''],
  ['clinic', 'timezone', 'America/Phoenix', 'All inputs and outputs use clinic-local time'],
  ['clinic', 'utc_offset', '-07:00', 'Phoenix observes no DST'],
  ['clinic', 'arena_now', '2026-11-11 09:00', 'ARENA_NOW used for business rules'],
  ['clinic', 'open_days', 'MON TUE WED THU FRI', 'Closed Saturday and Sunday'],
  ['clinic', 'hours', '09:00-17:00', 'Clinic opening hours'],
  ['clinic', 'holidays', '2026-11-19', 'Closure dates, space separated'],
  ['booking', 'slot_grid_minutes', '15', 'Starts must sit on this grid'],
  ['booking', 'min_lead_minutes', '60', 'Earliest start = arena_now + lead'],
  ['booking', 'last_booking_date', '2026-11-25', 'Booking horizon, inclusive'],
  ['provider', 'Mr Saanp.days', 'MON TUE WED THU FRI', ''],
  ['provider', 'Mr Saanp.hours', '09:00-17:00', ''],
  ['provider', 'Mr Saanp.lunch', '12:00-13:00', 'No appointment may overlap lunch'],
  ['provider', 'Miss Loomri.days', 'MON WED FRI', ''],
  ['provider', 'Miss Loomri.hours', '09:00-17:00', ''],
  ['provider', 'Miss Loomri.lunch', '12:00-13:00', 'No appointment may overlap lunch'],
  ['service', 'S1.name', 'Wellness Exam', ''],
  ['service', 'S1.species', 'dog cat', ''],
  ['service', 'S1.provider', 'Mr Saanp', ''],
  ['service', 'S1.duration_minutes', '30', ''],
  ['service', 'S2.name', 'Routine Follow-up', ''],
  ['service', 'S2.species', 'dog cat', ''],
  ['service', 'S2.provider', 'Mr Saanp', ''],
  ['service', 'S2.duration_minutes', '30', ''],
  ['service', 'S3.name', 'Exotic Exam', ''],
  ['service', 'S3.species', 'rabbit bird', ''],
  ['service', 'S3.provider', 'Miss Loomri', ''],
  ['service', 'S3.duration_minutes', '45', ''],
];

function splitList(v) {
  return String(v || '')
    .split(/[\s,;|]+/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseRange(v, label, errors) {
  const m = /^\s*(\d{1,2}:\d{2})\s*-\s*(\d{1,2}:\d{2})\s*$/.exec(String(v || ''));
  const a = m && hmToMinutes(m[1]);
  const b = m && hmToMinutes(m[2]);
  if (!m || a === null || b === null || b <= a) {
    errors.push(`${label} must look like 09:00-17:00 (got "${v}")`);
    return null;
  }
  return { start: a, end: b };
}

function rowsToMap(rows) {
  const map = new Map();
  for (const row of rows || []) {
    if (!row || row.length < 3) continue;
    const section = String(row[0] || '').trim().toLowerCase();
    const key = String(row[1] || '').trim();
    if (!section || !key || section === 'section') continue;
    map.set(`${section}|${key}`, String(row[2] == null ? '' : row[2]).trim());
  }
  return map;
}

/**
 * Builds the typed config. Values found in the sheet win; any missing key falls
 * back to the documented default and is reported as a warning.
 * Returns { config, warnings, errors }.
 */
function parseConfig(sheetRows) {
  const defaults = rowsToMap(DEFAULT_CONFIG_ROWS);
  const sheet = rowsToMap(sheetRows || []);
  const warnings = [];
  const errors = [];
  const merged = new Map(defaults);
  for (const [k, v] of sheet) merged.set(k, v);
  if (sheetRows && sheetRows.length) {
    for (const k of defaults.keys()) {
      if (!sheet.has(k)) warnings.push(`Config row ${k.replace('|', ' / ')} missing; default used`);
    }
  }
  const get = (section, key) => merged.get(`${section}|${key}`);

  const offset = parseOffset(get('clinic', 'utc_offset'));
  if (offset === null) errors.push('clinic utc_offset must look like -07:00');
  const arenaNow = parseStamp(get('clinic', 'arena_now'));
  if (arenaNow === null) errors.push('clinic arena_now must look like 2026-11-11 09:00');

  const days = (v, label) => {
    const list = splitList(v).map((d) => d.slice(0, 3).toUpperCase());
    if (!list.length || list.some((d) => !DAY_CODES.includes(d))) {
      errors.push(`${label} must list day codes like MON TUE`);
    }
    return list;
  };

  const clinicHours = parseRange(get('clinic', 'hours'), 'clinic hours', errors);
  const holidays = splitList(get('clinic', 'holidays'));
  if (holidays.some((d) => !isValidDate(d))) errors.push('clinic holidays must be YYYY-MM-DD dates');
  const grid = Number(get('booking', 'slot_grid_minutes'));
  const lead = Number(get('booking', 'min_lead_minutes'));
  const last = get('booking', 'last_booking_date');
  if (!(grid > 0 && grid <= 60)) errors.push('slot_grid_minutes must be 1-60');
  if (!(lead >= 0)) errors.push('min_lead_minutes must be >= 0');
  if (!isValidDate(last)) errors.push('last_booking_date must be YYYY-MM-DD');

  const providers = {};
  const services = {};
  for (const [k, v] of merged) {
    const [section, rest] = k.split('|');
    const dot = rest.lastIndexOf('.');
    if (dot < 0) continue;
    const name = rest.slice(0, dot).trim();
    const field = rest.slice(dot + 1).trim().toLowerCase();
    if (section === 'provider') {
      providers[name] = providers[name] || { name };
      providers[name][field] = v;
    } else if (section === 'service') {
      const id = name.toUpperCase();
      services[id] = services[id] || { id };
      services[id][field] = v;
    }
  }

  for (const p of Object.values(providers)) {
    p.days = days(p.days, `provider ${p.name} days`);
    const hours = parseRange(p.hours || get('clinic', 'hours'), `provider ${p.name} hours`, errors);
    const lunch = p.lunch ? parseRange(p.lunch, `provider ${p.name} lunch`, errors) : null;
    p.open = hours ? hours.start : 0;
    p.close = hours ? hours.end : 0;
    p.lunchStart = lunch ? lunch.start : null;
    p.lunchEnd = lunch ? lunch.end : null;
    if (p.calendar_id) p.calendarId = p.calendar_id;
    delete p.hours;
    delete p.lunch;
    delete p.calendar_id;
  }

  for (const s of Object.values(services)) {
    s.species = splitList(s.species).map((x) => x.toLowerCase());
    s.durationMin = Number(s.duration_minutes);
    delete s.duration_minutes;
    if (!s.name) errors.push(`service ${s.id} needs a name`);
    if (!s.species.length) errors.push(`service ${s.id} needs species`);
    if (!providers[s.provider]) errors.push(`service ${s.id} provider "${s.provider}" is not configured`);
    if (!(Number.isInteger(s.durationMin) && s.durationMin > 0 && s.durationMin <= 480)) {
      errors.push(`service ${s.id} duration_minutes must be a whole number of minutes`);
    }
  }

  const config = {
    name: get('clinic', 'name'),
    timezone: get('clinic', 'timezone'),
    utcOffset: get('clinic', 'utc_offset'),
    offsetMin: offset,
    arenaNow: get('clinic', 'arena_now'),
    arenaNowStamp: arenaNow,
    clinicDays: days(get('clinic', 'open_days'), 'clinic open_days'),
    open: clinicHours ? clinicHours.start : 0,
    close: clinicHours ? clinicHours.end : 0,
    holidays,
    gridMinutes: grid,
    leadMinutes: lead,
    lastBookingDate: last,
    providers,
    services,
  };
  return { config, warnings, errors };
}

module.exports = { CONFIG_HEADER, DEFAULT_CONFIG_ROWS, parseConfig, splitList };
