'use strict';
// Builders for the exact Google REST requests the workflow sends. n8n HTTP
// Request nodes and the local runner execute these same specs.

const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const CALENDAR = 'https://www.googleapis.com/calendar/v3/calendars';
const GMAIL_SEND = 'https://gmail.googleapis.com/gmail/v1/users/me/messages/send';

const APPOINTMENT_HEADER = ['reference', 'owner_name', 'email', 'pet_name', 'species', 'service_id', 'provider',
  'start_local', 'end_local', 'event_id', 'status', 'service_name', 'duration_min', 'request_id', 'created_at', 'updated_at'];
const CALLLOG_HEADER = ['request_id', 'timestamp', 'message', 'interpreted_intent', 'result_status', 'response',
  'reference', 'model_used', 'request_hash', 'notes'];

const RANGES = {
  config: 'Config!A:D',
  appointments: 'Appointments!A:P',
  callLog: 'CallLog!A:J',
};

const enc = encodeURIComponent;

function sheetsBatchGet(spreadsheetId) {
  const q = [RANGES.config, RANGES.appointments, RANGES.callLog].map((r) => `ranges=${enc(r)}`).join('&');
  return { service: 'sheets', method: 'GET', url: `${SHEETS}/${enc(spreadsheetId)}/values:batchGet?${q}` };
}

function sheetsAppend(spreadsheetId, sheet, rows) {
  return {
    service: 'sheets',
    method: 'POST',
    url: `${SHEETS}/${enc(spreadsheetId)}/values/${enc(`${sheet}!A1`)}:append?valueInputOption=RAW&insertDataOption=INSERT_ROWS`,
    body: { values: rows },
  };
}

function sheetsUpdateRow(spreadsheetId, sheet, rowNumber, values, lastCol) {
  const range = `${sheet}!A${rowNumber}:${lastCol}${rowNumber}`;
  return {
    service: 'sheets',
    method: 'PUT',
    url: `${SHEETS}/${enc(spreadsheetId)}/values/${enc(range)}?valueInputOption=RAW`,
    body: { range, majorDimension: 'ROWS', values: [values] },
  };
}

function calendarList(calendarId, timeMin, timeMax) {
  const q = `timeMin=${enc(timeMin)}&timeMax=${enc(timeMax)}&singleEvents=true&showDeleted=false&maxResults=2500`;
  return { service: 'calendar', method: 'GET', url: `${CALENDAR}/${enc(calendarId)}/events?${q}` };
}

function calendarInsert(calendarId, event) {
  return { service: 'calendar', method: 'POST', url: `${CALENDAR}/${enc(calendarId)}/events`, body: event };
}

function calendarPatch(calendarId, eventId, patch) {
  return { service: 'calendar', method: 'PATCH', url: `${CALENDAR}/${enc(calendarId)}/events/${enc(eventId)}`, body: patch };
}

function calendarDelete(calendarId, eventId) {
  return { service: 'calendar', method: 'DELETE', url: `${CALENDAR}/${enc(calendarId)}/events/${enc(eventId)}` };
}

function gmailSend(raw) {
  return { service: 'gmail', method: 'POST', url: GMAIL_SEND, body: { raw } };
}

/** Sheet values (first row = header) -> objects with _row = 1-based sheet row. */
function rowsToObjects(values, fallbackHeader) {
  const rows = values || [];
  if (!rows.length) return [];
  const first = rows[0].map((h) => String(h || '').trim().toLowerCase());
  const hasHeader = fallbackHeader.some((h) => first.includes(h));
  const header = hasHeader ? first : fallbackHeader;
  const out = [];
  rows.forEach((r, i) => {
    if (hasHeader && i === 0) return;
    if (!r || !r.some((c) => String(c || '').trim())) return;
    const o = { _row: i + 1 };
    header.forEach((h, j) => {
      o[h] = r[j] === undefined || r[j] === null ? '' : String(r[j]);
    });
    out.push(o);
  });
  return out;
}

function objectToRow(obj, header) {
  return header.map((h) => (obj[h] === undefined || obj[h] === null ? '' : String(obj[h])));
}

module.exports = {
  APPOINTMENT_HEADER,
  CALLLOG_HEADER,
  RANGES,
  sheetsBatchGet,
  sheetsAppend,
  sheetsUpdateRow,
  calendarList,
  calendarInsert,
  calendarPatch,
  calendarDelete,
  gmailSend,
  rowsToObjects,
  objectToRow,
};
