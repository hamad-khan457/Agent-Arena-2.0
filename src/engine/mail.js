'use strict';
// Gmail confirmation emails (RFC 2822 MIME, base64url) in pure JS so it also
// runs inside an n8n Code node, where Buffer/require may be unavailable.

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

function utf8Bytes(str) {
  const bytes = [];
  for (const ch of String(str)) {
    let c = ch.codePointAt(0);
    if (c < 0x80) bytes.push(c);
    else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63));
    else if (c < 0x10000) bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    else {
      bytes.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      c = 0;
    }
  }
  return bytes;
}

function base64(str) {
  const b = utf8Bytes(str);
  let out = '';
  for (let i = 0; i < b.length; i += 3) {
    const n = (b[i] << 16) | ((b[i + 1] || 0) << 8) | (b[i + 2] || 0);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
    out += i + 1 < b.length ? B64[(n >> 6) & 63] : '=';
    out += i + 2 < b.length ? B64[n & 63] : '=';
  }
  return out;
}

function base64Url(str) {
  return base64(str).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function escapeHtml(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function headerSafe(s) {
  return String(s || '').replace(/[\r\n]+/g, ' ').trim();
}

function encodeHeader(s) {
  const v = headerSafe(s);
  return /^[\x20-\x7e]*$/.test(v) ? v : `=?UTF-8?B?${base64(v)}?=`;
}

function buildRawEmail({ to, fromName, fromAddress, subject, text, html }) {
  const boundary = `mmvh_${Math.random().toString(36).slice(2)}`;
  // Without a From header Gmail uses the authenticated account automatically.
  const lines = [
    `To: ${headerSafe(to)}`,
    fromAddress ? `From: ${encodeHeader(fromName || '')} <${headerSafe(fromAddress)}>` : null,
    `Subject: ${encodeHeader(subject)}`,
    'MIME-Version: 1.0',
    `Content-Type: multipart/alternative; boundary="${boundary}"`,
    '',
    `--${boundary}`,
    'Content-Type: text/plain; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    base64(text).replace(/(.{76})/g, '$1\r\n'),
    `--${boundary}`,
    'Content-Type: text/html; charset="UTF-8"',
    'Content-Transfer-Encoding: base64',
    '',
    base64(html).replace(/(.{76})/g, '$1\r\n'),
    `--${boundary}--`,
    '',
  ].filter((l) => l !== null);
  return base64Url(lines.join('\r\n'));
}

const SUBJECTS = {
  BOOKED: 'Appointment confirmed',
  CANCELED: 'Appointment canceled',
  RESCHEDULED: 'Appointment rescheduled',
};

/** Returns { to, subject, text, html } for a successful outcome. */
function confirmationEmail(status, appt, clinicName, responseText) {
  const title = SUBJECTS[status] || 'Appointment update';
  const rows = [
    ['Reference', appt.reference],
    ['Pet', `${appt.pet_name} (${appt.species})`],
    ['Service', appt.service],
    ['Provider', appt.provider],
    ['Date', appt.date_pretty],
    ['Time', `${appt.time_pretty} (${appt.timezone})`],
  ];
  const text = `${title} - ${clinicName}\n\n${responseText}\n\n${rows.map(([k, v]) => `${k}: ${v}`).join('\n')}\n\nThis is an automated message from the clinic front desk. Please do not reply with medical questions; call the clinic instead.`;
  const color = status === 'CANCELED' ? '#b42318' : '#1d7a4f';
  const html = `<!doctype html><html><body style="margin:0;background:#f4f1ec;font-family:Segoe UI,Helvetica,Arial,sans-serif;color:#1f2328">
<div style="max-width:560px;margin:24px auto;background:#fff;border-radius:14px;overflow:hidden;border:1px solid #e6e0d6">
<div style="background:#2b2d42;color:#fff;padding:20px 24px"><div style="font-size:13px;opacity:.8">${escapeHtml(clinicName)}</div><div style="font-size:20px;font-weight:600;margin-top:4px">${escapeHtml(title)}</div></div>
<div style="padding:20px 24px"><p style="margin:0 0 16px;line-height:1.5">Hi ${escapeHtml(appt.owner_name || 'there')},</p>
<p style="margin:0 0 16px;line-height:1.5">${escapeHtml(responseText)}</p>
<table style="width:100%;border-collapse:collapse;font-size:14px">${rows.map(([k, v]) => `<tr><td style="padding:8px 0;color:#6b6f76;width:110px;border-top:1px solid #eee">${escapeHtml(k)}</td><td style="padding:8px 0;border-top:1px solid #eee;font-weight:500">${escapeHtml(v)}</td></tr>`).join('')}</table>
<div style="margin-top:18px;padding:10px 14px;border-left:4px solid ${color};background:#faf8f5;font-size:13px">Keep your reference <b>${escapeHtml(appt.reference)}</b> and this email address to cancel or reschedule.</div>
</div><div style="padding:14px 24px;font-size:12px;color:#8a8f98;border-top:1px solid #eee">Automated message. For symptoms or urgent concerns, please call the clinic - this inbox cannot give medical advice.</div></div></body></html>`;
  return { to: appt.email, subject: `${title}: ${appt.pet_name} - ${appt.reference}`, text, html };
}

module.exports = { base64, base64Url, buildRawEmail, confirmationEmail, escapeHtml };
