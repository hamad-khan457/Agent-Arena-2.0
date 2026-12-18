'use strict';
// Real Google APIs (Sheets, Calendar, Gmail) using an OAuth2 refresh token.
// Get one with `npm run google:auth`. No SDK needed: plain fetch.

const TOKEN_URL = 'https://oauth2.googleapis.com/token';

class LiveGoogle {
  constructor({ clientId, clientSecret, refreshToken, timeoutMs }) {
    if (!clientId || !clientSecret || !refreshToken) {
      throw new Error('Live Google mode needs GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET and GOOGLE_REFRESH_TOKEN (run npm run google:auth).');
    }
    this.clientId = clientId;
    this.clientSecret = clientSecret;
    this.refreshToken = refreshToken;
    this.timeoutMs = timeoutMs || 20000;
    this.token = null;
    this.tokenExpiry = 0;
  }

  async accessToken() {
    if (this.token && Date.now() < this.tokenExpiry - 60000) return this.token;
    const res = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: this.clientId,
        client_secret: this.clientSecret,
        refresh_token: this.refreshToken,
        grant_type: 'refresh_token',
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const j = await res.json().catch(() => ({}));
    if (!res.ok || !j.access_token) throw new Error(`OAuth token refresh failed: ${res.status} ${j.error || ''} ${j.error_description || ''}`);
    this.token = j.access_token;
    this.tokenExpiry = Date.now() + (j.expires_in || 3600) * 1000;
    return this.token;
  }

  async request(spec) {
    try {
      const token = await this.accessToken();
      const res = await fetch(spec.url, {
        method: spec.method || 'GET',
        headers: Object.assign({ Authorization: `Bearer ${token}` }, spec.body ? { 'Content-Type': 'application/json' } : {}),
        body: spec.body ? JSON.stringify(spec.body) : undefined,
        signal: AbortSignal.timeout(this.timeoutMs),
      });
      const text = await res.text();
      let data = {};
      if (text) {
        try {
          data = JSON.parse(text);
        } catch (e) {
          data = { raw: text };
        }
      }
      if (!res.ok) return { ok: false, status: res.status, error: (data && data.error) || { message: text.slice(0, 300) } };
      return { ok: true, status: res.status, data };
    } catch (e) {
      return { ok: false, status: 0, error: { message: e.message } };
    }
  }
}

module.exports = { LiveGoogle };
