'use strict';
// Creates the live environment the brief asks for:
//   - Google Sheet "MMVH Front Desk" with Config / Appointments / CallLog tabs (+ headers and Config rows)
//   - Calendars "MMVH - Mr Saanp" and "MMVH - Miss Loomri" (America/Phoenix)
//   - optional sharing with the judge: calendars = edit access, sheet = view access
//
//   npm run google:setup
//   npm run google:setup -- --share judge@example.com
//
// Resources whose IDs are already in .env are left alone (never overwritten).

const { loadEnv } = require('../src/runtime/settings');
const { LiveGoogle } = require('../src/adapters/liveGoogle');
const { CONFIG_HEADER, DEFAULT_CONFIG_ROWS } = require('../src/engine/config');
const { APPOINTMENT_HEADER, CALLLOG_HEADER } = require('../src/engine/google');

async function call(google, method, url, body) {
  const res = await google.request({ method, url, body });
  if (!res.ok) throw new Error(`${method} ${url} -> ${res.status} ${JSON.stringify(res.error)}`);
  return res.data;
}

async function main() {
  loadEnv();
  const env = process.env;
  const shareIdx = process.argv.indexOf('--share');
  const judge = shareIdx > 0 ? process.argv[shareIdx + 1] : null;
  const google = new LiveGoogle({ clientId: env.GOOGLE_CLIENT_ID, clientSecret: env.GOOGLE_CLIENT_SECRET, refreshToken: env.GOOGLE_REFRESH_TOKEN });
  const out = {};

  let sheetId = env.SPREADSHEET_ID;
  if (!sheetId) {
    const ss = await call(google, 'POST', 'https://sheets.googleapis.com/v4/spreadsheets', {
      properties: { title: 'MMVH Front Desk', timeZone: 'America/Phoenix' },
      sheets: ['Config', 'Appointments', 'CallLog'].map((title) => ({ properties: { title, gridProperties: { frozenRowCount: 1 } } })),
    });
    sheetId = ss.spreadsheetId;
    await call(google, 'POST', `https://sheets.googleapis.com/v4/spreadsheets/${sheetId}/values:batchUpdate`, {
      valueInputOption: 'RAW',
      data: [
        { range: 'Config!A1', values: [CONFIG_HEADER].concat(DEFAULT_CONFIG_ROWS) },
        { range: 'Appointments!A1', values: [APPOINTMENT_HEADER] },
        { range: 'CallLog!A1', values: [CALLLOG_HEADER] },
      ],
    });
    console.log(`Created sheet: https://docs.google.com/spreadsheets/d/${sheetId}`);
    out.SPREADSHEET_ID = sheetId;
  } else {
    console.log(`Sheet already configured (${sheetId}) - not modified.`);
  }

  const calendars = { CALENDAR_MR_SAANP: 'MMVH - Mr Saanp', CALENDAR_MISS_LOOMRI: 'MMVH - Miss Loomri' };
  const calIds = {};
  for (const [key, summary] of Object.entries(calendars)) {
    if (env[key]) {
      calIds[key] = env[key];
      console.log(`${summary} already configured - not modified.`);
      continue;
    }
    const cal = await call(google, 'POST', 'https://www.googleapis.com/calendar/v3/calendars', { summary, timeZone: 'America/Phoenix' });
    calIds[key] = cal.id;
    out[key] = cal.id;
    console.log(`Created calendar ${summary}: ${cal.id}`);
  }

  if (judge) {
    for (const id of Object.values(calIds)) {
      await call(google, 'POST', `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(id)}/acl?sendNotifications=true`, { role: 'writer', scope: { type: 'user', value: judge } });
    }
    await call(google, 'POST', `https://www.googleapis.com/drive/v3/files/${sheetId}/permissions?sendNotificationEmail=true`, { role: 'reader', type: 'user', emailAddress: judge });
    console.log(`Shared both calendars (edit) and the sheet (view) with ${judge}.`);
  }

  if (Object.keys(out).length) {
    console.log('\nAdd these lines to your .env:\n');
    for (const [k, v] of Object.entries(out)) console.log(`${k}=${v}`);
  }
  console.log('\nThen set GOOGLE_MODE=live and run: npm start');
}

main().catch((e) => {
  console.error(`Setup failed: ${e.message}`);
  process.exitCode = 1;
});
