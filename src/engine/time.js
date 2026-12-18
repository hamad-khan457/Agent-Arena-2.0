'use strict';
// Clinic-local time helpers. A "stamp" is minutes since 1970-01-01 00:00 in
// clinic wall-clock time (no timezone maths needed: Phoenix has no DST).
// Pure JS so the same file runs in Node and inside n8n Code nodes.

const DAY_CODES = ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'];
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];

function pad2(n) {
  return String(n).padStart(2, '0');
}

function isValidDate(dateStr) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateStr || ''));
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d;
}

function makeDate(y, mo, d) {
  const s = `${y}-${pad2(mo)}-${pad2(d)}`;
  return isValidDate(s) ? s : null;
}

function dayNumber(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return Date.UTC(y, m - 1, d) / 86400000;
}

function dateFromDayNumber(n) {
  const dt = new Date(n * 86400000);
  return `${dt.getUTCFullYear()}-${pad2(dt.getUTCMonth() + 1)}-${pad2(dt.getUTCDate())}`;
}

function addDays(dateStr, n) {
  return dateFromDayNumber(dayNumber(dateStr) + n);
}

function dayIndex(dateStr) {
  return new Date(dayNumber(dateStr) * 86400000).getUTCDay();
}

function dayCode(dateStr) {
  return DAY_CODES[dayIndex(dateStr)];
}

function hmToMinutes(hm) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(hm || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 24 || mi > 59 || (h === 24 && mi > 0)) return null;
  return h * 60 + mi;
}

function minutesToHm(min) {
  const m = ((min % 1440) + 1440) % 1440;
  return `${pad2(Math.floor(m / 60))}:${pad2(m % 60)}`;
}

function toStamp(dateStr, hm) {
  const mins = typeof hm === 'number' ? hm : hmToMinutes(hm);
  if (!isValidDate(dateStr) || mins === null) return null;
  return dayNumber(dateStr) * 1440 + mins;
}

/** Parses "YYYY-MM-DD HH:mm" or "YYYY-MM-DDTHH:mm". */
function parseStamp(str) {
  const m = /^(\d{4}-\d{2}-\d{2})[T ](\d{1,2}:\d{2})/.exec(String(str || '').trim());
  if (!m) return null;
  return toStamp(m[1], m[2]);
}

function stampDate(stamp) {
  return dateFromDayNumber(Math.floor(stamp / 1440));
}

function stampTime(stamp) {
  return minutesToHm(stamp);
}

function stampMinuteOfDay(stamp) {
  return ((stamp % 1440) + 1440) % 1440;
}

function formatStamp(stamp) {
  return `${stampDate(stamp)} ${stampTime(stamp)}`;
}

function parseOffset(str) {
  const m = /^([+-])(\d{2}):?(\d{2})$/.exec(String(str || '').trim());
  if (!m) return null;
  const v = Number(m[2]) * 60 + Number(m[3]);
  return m[1] === '-' ? -v : v;
}

function offsetString(offsetMin) {
  const sign = offsetMin < 0 ? '-' : '+';
  const a = Math.abs(offsetMin);
  return `${sign}${pad2(Math.floor(a / 60))}:${pad2(a % 60)}`;
}

function stampToRfc3339(stamp, offsetMin) {
  return `${stampDate(stamp)}T${stampTime(stamp)}:00${offsetString(offsetMin)}`;
}

/** Real instant (any ISO string with offset) -> clinic-local stamp. */
function instantToStamp(iso, offsetMin) {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) return null;
  return Math.floor(ms / 60000) + offsetMin;
}

function prettyDate(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return `${DAY_NAMES[dayIndex(dateStr)]}, ${d} ${MONTH_NAMES[m - 1]} ${y}`;
}

function prettyTime(hm) {
  const mins = hmToMinutes(hm);
  let h = Math.floor(mins / 60);
  const m = mins % 60;
  const suffix = h >= 12 ? 'PM' : 'AM';
  h = h % 12 === 0 ? 12 : h % 12;
  return `${h}:${pad2(m)} ${suffix}`;
}

/** Real execution timestamp rendered in clinic offset, for logs. */
function realTimestamp(isoNow, offsetMin) {
  const ms = Date.parse(isoNow);
  const local = new Date(ms + offsetMin * 60000);
  const date = `${local.getUTCFullYear()}-${pad2(local.getUTCMonth() + 1)}-${pad2(local.getUTCDate())}`;
  const time = `${pad2(local.getUTCHours())}:${pad2(local.getUTCMinutes())}:${pad2(local.getUTCSeconds())}`;
  return `${date} ${time} ${offsetString(offsetMin)}`;
}

module.exports = {
  DAY_CODES,
  DAY_NAMES,
  MONTH_NAMES,
  pad2,
  isValidDate,
  makeDate,
  dayNumber,
  dateFromDayNumber,
  addDays,
  dayIndex,
  dayCode,
  hmToMinutes,
  minutesToHm,
  toStamp,
  parseStamp,
  stampDate,
  stampTime,
  stampMinuteOfDay,
  formatStamp,
  parseOffset,
  offsetString,
  stampToRfc3339,
  instantToStamp,
  prettyDate,
  prettyTime,
  realTimestamp,
};
