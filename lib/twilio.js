import { PIPELINE_TWILIO_NUMBER, missingEnv } from './config.js';

function authHeader() {
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const token = process.env.TWILIO_AUTH_TOKEN;
  return 'Basic ' + Buffer.from(`${sid}:${token}`).toString('base64');
}

function isTwilioHost(url) {
  try {
    const h = new URL(url).hostname.toLowerCase();
    return h === 'twilio.com' || h.endsWith('.twilio.com');
  } catch {
    return false;
  }
}

// Download an MMS media item. Twilio credentials are only ever sent to twilio.com hosts.
export async function downloadMedia(url) {
  const headers = {};
  if (isTwilioHost(url)) {
    if (missingEnv(['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN']).length) {
      throw new Error('Missing Twilio env vars for media download');
    }
    headers.Authorization = authHeader();
  }
  const res = await fetch(url, { headers, redirect: 'follow' });
  if (!res.ok) throw new Error(`Failed to download media: ${res.status}`);
  const buffer = Buffer.from(await res.arrayBuffer());
  return { buffer, contentType: res.headers.get('content-type') || 'image/jpeg' };
}

// Send an outbound SMS through the Twilio REST API from the pipeline number.
// ctx.dryRun -> record the text instead of sending it.
export async function sendSms(to, body, ctx = {}) {
  if (ctx.dryRun) {
    (ctx.outbox ||= []).push({ channel: 'sms', to, body });
    return { dryRun: true };
  }
  if (missingEnv(['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN']).length) {
    console.error('Cannot send SMS: Twilio env vars missing');
    return { ok: false };
  }
  const sid = process.env.TWILIO_ACCOUNT_SID;
  const res = await fetch(`https://api.twilio.com/2010-04-01/Accounts/${sid}/Messages.json`, {
    method: 'POST',
    headers: {
      Authorization: authHeader(),
      'Content-Type': 'application/x-www-form-urlencoded',
    },
    body: new URLSearchParams({ To: to, From: PIPELINE_TWILIO_NUMBER, Body: body }).toString(),
  });
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok) {
    console.error('Twilio send failed:', res.status, payload?.code, payload?.message);
    return { ok: false, status: res.status };
  }
  console.log('Twilio send ok:', res.status, payload?.sid);
  return { ok: true, sid: payload?.sid };
}

export function twiml(messages = []) {
  const esc = (s) =>
    String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return `<?xml version="1.0" encoding="UTF-8"?><Response>${messages
    .map((m) => `<Message>${esc(m)}</Message>`)
    .join('')}</Response>`;
}
