// Twilio MMS/SMS webhook for the receipt pipeline (POST /api).
// Spec: exact tech phone lookup, freeform job info via Grok, stated category required,
// keyword-only reimbursement flag, prompts + one 30-minute follow-up, 6 PM Central batch.
import { waitUntil } from '@vercel/functions';
import { lookupTech, missingEnv, MSG_WHO } from '../lib/config.js';
import { twiml } from '../lib/twilio.js';
import { isAuthorized } from '../lib/auth.js';
import { processNewReceipt, processReply, runFollowups, maybeRunBatch } from '../lib/pipeline.js';

const NEEDED_ENV = [
  'TWILIO_ACCOUNT_SID',
  'TWILIO_AUTH_TOKEN',
  'XAI_API_KEY',
  'RESEND_API_KEY',
  'ACCOUNTING_EMAIL',
  'BLOB_READ_WRITE_TOKEN',
  'TECHS_JSON',
  'CRON_SECRET',
];

function collectMedia(body) {
  const n = parseInt(body.NumMedia || '0', 10) || 0;
  const media = [];
  for (let i = 0; i < n; i++) {
    const url = body[`MediaUrl${i}`];
    const contentType = body[`MediaContentType${i}`] || '';
    if (url && (!contentType || contentType.startsWith('image/'))) media.push({ url, contentType });
  }
  return media;
}

// Opportunistic housekeeping on every webhook: due follow-ups and a missed batch.
async function housekeeping() {
  try {
    await runFollowups();
  } catch (err) {
    console.error('Follow-up sweep failed:', err.message);
  }
  try {
    await maybeRunBatch(new Date());
  } catch (err) {
    console.error('Batch check failed:', err.message);
  }
}

export default async function handler(req, res) {
  if (req.method === 'GET') {
    return res.status(200).json({ ok: true, service: 'receipt-pipeline', missingEnv: missingEnv(NEEDED_ENV) });
  }
  if (req.method !== 'POST') return res.status(405).send('Method Not Allowed');

  const body = req.body || {};
  const dryRun = String(req.query?.dry || '') === '1';
  if (dryRun && !isAuthorized(req)) return res.status(401).json({ error: 'unauthorized' });

  const from = String(body.From || '').trim();
  const text = String(body.Body || '');
  const messageSid = String(body.MessageSid || '');
  const receivedAt = new Date().toISOString();
  let media = collectMedia(body);
  if (dryRun && body.TestImageBase64) {
    media = [{ buffer: Buffer.from(String(body.TestImageBase64), 'base64'), contentType: body.TestImageContentType || 'image/jpeg' }];
  }

  console.log('Inbound message', JSON.stringify({ from, numMedia: media.length, textLength: text.length, messageSid, dryRun }));

  if (!from) return res.status(200).setHeader('Content-Type', 'text/xml').send(twiml());

  const tech = lookupTech(from);

  try {
    if (media.length) {
      // Unknown number: answer "Who is this?" right away in the TwiML response.
      const inline = tech ? [] : [MSG_WHO];
      const args = { from, body: text, media, messageSid, receivedAt, whoSentInline: !tech };
      if (dryRun) {
        const ctx = { dryRun: true, outbox: [] };
        const rec = await processNewReceipt(args, ctx);
        return res.status(200).json({ twiml: twiml(inline), receipt: rec, outbox: ctx.outbox });
      }
      waitUntil(processNewReceipt(args).catch((err) => console.error('Receipt processing failed:', err.message)).then(housekeeping));
      return res.status(200).setHeader('Content-Type', 'text/xml').send(twiml(inline));
    }

    if (dryRun) {
      const ctx = { dryRun: true, outbox: [] };
      const rec = await processReply({ from, body: text, receivedAt }, ctx);
      return res.status(200).json({ receipt: rec, outbox: ctx.outbox });
    }
    waitUntil(
      processReply({ from, body: text, receivedAt })
        .catch((err) => console.error('Reply processing failed:', err.message))
        .then(housekeeping),
    );
    return res.status(200).setHeader('Content-Type', 'text/xml').send(twiml());
  } catch (err) {
    console.error('Webhook error:', err.message);
    // Still 200 so Twilio does not retry.
    return res.status(200).setHeader('Content-Type', 'text/xml').send(twiml());
  }
}
