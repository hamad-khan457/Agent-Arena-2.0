'use strict';
// One-time OAuth consent to get a GOOGLE_REFRESH_TOKEN for live mode.
// 1. Google Cloud Console -> APIs & Services: enable Google Sheets, Google Calendar,
//    Gmail and Google Drive APIs.
// 2. Credentials -> Create OAuth client ID -> "Desktop app". Put the ID/secret in .env.
// 3. npm run google:auth  -> open the printed URL, approve, copy the refresh token into .env.

const http = require('http');
const { loadEnv } = require('../src/runtime/settings');

loadEnv();
const CLIENT_ID = process.env.GOOGLE_CLIENT_ID;
const CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET;
const PORT = Number(process.env.OAUTH_PORT) || 53682;
const REDIRECT = `http://127.0.0.1:${PORT}/oauth2callback`;
const SCOPES = [
  'https://www.googleapis.com/auth/calendar', // create the two calendars + manage events
  'https://www.googleapis.com/auth/spreadsheets',
  'https://www.googleapis.com/auth/gmail.send',
  'https://www.googleapis.com/auth/drive.file', // share the sheet this app creates
];

if (!CLIENT_ID || !CLIENT_SECRET) {
  console.error('Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET in .env first (OAuth client type: Desktop app).');
  process.exit(1);
}

const authUrl = `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
  client_id: CLIENT_ID,
  redirect_uri: REDIRECT,
  response_type: 'code',
  scope: SCOPES.join(' '),
  access_type: 'offline',
  prompt: 'consent',
})}`;

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, REDIRECT);
  if (url.pathname !== '/oauth2callback') {
    res.writeHead(404).end();
    return;
  }
  const code = url.searchParams.get('code');
  if (!code) {
    res.writeHead(400, { 'Content-Type': 'text/plain' }).end(`Authorization failed: ${url.searchParams.get('error') || 'no code'}`);
    server.close();
    return;
  }
  try {
    const tr = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ code, client_id: CLIENT_ID, client_secret: CLIENT_SECRET, redirect_uri: REDIRECT, grant_type: 'authorization_code' }),
    });
    const j = await tr.json();
    if (!j.refresh_token) throw new Error(JSON.stringify(j));
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('Done - you can close this tab and return to the terminal.');
    console.log('\nAdd this line to your .env (keep it secret, never commit it):\n');
    console.log(`GOOGLE_REFRESH_TOKEN=${j.refresh_token}\n`);
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'text/plain' }).end('Token exchange failed - see terminal.');
    console.error('Token exchange failed:', e.message);
  }
  server.close();
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('Open this URL in your browser and approve access:\n');
  console.log(authUrl);
  console.log(`\nWaiting for the redirect on ${REDIRECT} ...`);
});
