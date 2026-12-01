import { waitUntil } from '@vercel/functions';
import nodemailer from 'nodemailer';

const REQUIRED_TWILIO_ENV = ['TWILIO_ACCOUNT_SID', 'TWILIO_AUTH_TOKEN'];
const REQUIRED_VISION_ENV = ['XAI_API_KEY'];
const REQUIRED_EMAIL_ENV = ['OUTLOOK_EMAIL', 'OUTLOOK_APP_PASSWORD', 'ACCOUNTING_EMAIL'];

const VISION_PROMPT = `Extract these fields from this receipt image and return only strict JSON (no markdown, no extra text) with exactly these keys:
- "vendor": vendor or merchant name (string)
- "date": receipt date in YYYY-MM-DD format (string)
- "total": total amount as a number
- "category": a short expense category (string)`;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).send('Method Not Allowed');
  }

  try {
    // Twilio sends form-encoded data
    const body = req.body || {};
    console.log('Incoming Twilio webhook:', JSON.stringify(body, null, 2));

    const from = body.From || 'unknown';
    const mediaUrl = body.MediaUrl0;
    const numMedia = parseInt(body.NumMedia || '0', 10);
    const messageSid = body.MessageSid || 'unknown';
    const mediaContentType = body.MediaContentType0;

    if (numMedia === 0 || !mediaUrl) {
      console.log('No media attached');
      return res.status(200).send('<Response></Response>');
    }

    const missingTwilio = missingEnv(REQUIRED_TWILIO_ENV);
    if (missingTwilio.length > 0) {
      console.error('Missing required env vars:', missingTwilio.join(', '));
      return res.status(200).send('<Response></Response>');
    }

    // Download the image from Twilio (requires auth)
    const accountSid = process.env.TWILIO_ACCOUNT_SID;
    const authToken = process.env.TWILIO_AUTH_TOKEN;

    const imageResponse = await fetch(mediaUrl, {
      headers: {
        Authorization: 'Basic ' + Buffer.from(`${accountSid}:${authToken}`).toString('base64'),
      },
    });

    if (!imageResponse.ok) {
      throw new Error(`Failed to download image: ${imageResponse.status}`);
    }

    const imageBuffer = Buffer.from(await imageResponse.arrayBuffer());
    const base64Image = imageBuffer.toString('base64');
    const contentType =
      mediaContentType || imageResponse.headers.get('content-type') || 'image/jpeg';

    console.log(`Downloaded image from ${from}, size: ${imageBuffer.byteLength} bytes`);

    // Vision + email can be slow; return 200 to Twilio immediately.
    waitUntil(
      processVisionAndEmail({
        base64Image,
        imageBuffer,
        contentType,
        from,
        messageSid,
      }),
    );

    res.status(200).send('<Response></Response>');
  } catch (error) {
    console.error('Error processing webhook:', error);
    // Still 200 so Twilio does not retry
    res.status(200).send('<Response></Response>');
  }
}

async function processVisionAndEmail({
  base64Image,
  imageBuffer,
  contentType,
  from,
  messageSid,
}) {
  try {
    const extractedData = await extractReceipt(base64Image, contentType);
    console.log('Extracted data:', extractedData);
    await emailAccounting({ extractedData, imageBuffer, contentType, from, messageSid });
  } catch (error) {
    console.error('Error in vision/email processing:', error);
  }
}

async function extractReceipt(base64Image, contentType) {
  const missing = missingEnv(REQUIRED_VISION_ENV);
  if (missing.length > 0) {
    throw new Error(`Missing required env vars: ${missing.join(', ')}`);
  }

  const response = await fetch('https://api.x.ai/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.XAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: 'grok-4.3',
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'user',
          content: [
            { type: 'text', text: VISION_PROMPT },
            {
              type: 'image_url',
              image_url: {
                url: `data:${contentType};base64,${base64Image}`,
              },
            },
          ],
        },
      ],
    }),
  });

  if (!response.ok) {
    const detail = await response.text().catch(() => '');
    throw new Error(
      `Vision API request failed: ${response.status}${detail ? ` ${detail.slice(0, 500)}` : ''}`,
    );
  }

  const payload = await response.json();
  const text = payload?.choices?.[0]?.message?.content;
  return parseExtraction(text);
}

function parseExtraction(text) {
  if (!text || typeof text !== 'string') {
    throw new Error('Empty vision response');
  }

  let raw = text.trim();
  raw = raw.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  const start = raw.indexOf('{');
  const end = raw.lastIndexOf('}');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error('Vision response did not contain JSON');
  }

  const parsed = JSON.parse(raw.slice(start, end + 1));
  return {
    vendor: parsed.vendor ?? null,
    date: parsed.date ?? null,
    total: parsed.total ?? null,
    category: parsed.category ?? null,
  };
}

async function emailAccounting({ extractedData, imageBuffer, contentType, from, messageSid }) {
  const missing = missingEnv(REQUIRED_EMAIL_ENV);
  if (missing.length > 0) {
    throw new Error(`Missing required env vars: ${missing.join(', ')}`);
  }

  const vendor = extractedData.vendor || 'Unknown';
  const total = extractedData.total ?? '';
  const date = extractedData.date || '';
  const category = extractedData.category || '';
  const subject = `Receipt: ${vendor} ${total} ${date}`.trim();
  const jsonBlock = JSON.stringify(extractedData, null, 2);

  const text = [
    `Vendor: ${vendor}`,
    `Date: ${date}`,
    `Total: ${total}`,
    `Category: ${category}`,
    '',
    `Sender: ${from}`,
    `MessageSid: ${messageSid}`,
    '',
    'JSON:',
    jsonBlock,
  ].join('\n');

  const transporter = nodemailer.createTransport({
    host: 'smtp.office365.com',
    port: 587,
    secure: false,
    requireTLS: true,
    auth: {
      user: process.env.OUTLOOK_EMAIL,
      pass: process.env.OUTLOOK_APP_PASSWORD,
    },
  });

  await transporter.sendMail({
    from: process.env.OUTLOOK_EMAIL,
    to: process.env.ACCOUNTING_EMAIL,
    subject,
    text,
    attachments: [
      {
        filename: filenameForContentType(contentType),
        content: imageBuffer,
        contentType,
      },
    ],
  });

  console.log('Accounting email sent');
}

function filenameForContentType(contentType) {
  const subtype = String(contentType || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const extensions = {
    'image/jpeg': 'jpg',
    'image/jpg': 'jpg',
    'image/png': 'png',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/heic': 'heic',
    'image/heif': 'heif',
  };
  return `receipt.${extensions[subtype] || 'jpg'}`;
}

function missingEnv(names) {
  return names.filter((name) => !process.env[name]);
}
