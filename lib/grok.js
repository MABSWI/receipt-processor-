import { CATEGORIES, missingEnv } from './config.js';

const MODEL = 'grok-4.3';
const ENDPOINT = 'https://api.x.ai/v1/chat/completions';

const CATEGORY_LIST = CATEGORIES.map((c) => `"${c}"`).join(', ');

const RECEIPT_PROMPT = (techText) => `You are processing a receipt photo that a field tech texted in, plus the text message they wrote.

Tech's text message (freeform, may be empty):
"""${techText || ''}"""

Return only strict JSON (no markdown) with exactly these keys:
- "vendor": vendor or merchant name from the receipt (string or null)
- "date": receipt date as YYYY-MM-DD (string or null)
- "total": receipt total as a number (or null)
- "photo_category": your best guess from the PHOTO ONLY, one of ${CATEGORY_LIST}, or null
- "text_category": the category the tech STATED IN THE TEXT, matched loosely to one of ${CATEGORY_LIST} (for example "gas" or "diesel" = "Fuel", "for the shop" or "tool" = "Shop Tool/One-Off Item", "WO" or "for the job" = "Work Order Purchase", "reimburse me" = "Personal Reimbursement"). Use null if the text does not state or clearly imply a category. Never infer it from the photo.
- "job_name": job or customer/property name from the text (or from the photo if printed there), else null
- "location": job location/address/city from the text (or photo if clearly the job site, not the store), else null
- "work_order_number": work order number from the text (or photo if printed as a work order/PO), else null
- "sender_name": the person's name if the text says who is sending (e.g. "this is Joe"), else null`;

const REPLY_PROMPT = (replyText, needs) => `A field tech replied by text to a question about a receipt they submitted.
We still need: ${needs.join(', ')}.

Their reply:
"""${replyText || ''}"""

Return only strict JSON (no markdown) with exactly these keys (null when the reply does not give it):
- "sender_name": the person's name if they say who they are (e.g. "this is Joe Smith", or just a name), else null
- "text_category": the category they state, matched loosely to one of ${CATEGORY_LIST}, else null
- "job_name": job or customer/property name, else null
- "location": job location/address/city, else null
- "work_order_number": work order number, else null`;

async function callGrok(content) {
  if (missingEnv(['XAI_API_KEY']).length) throw new Error('Missing XAI_API_KEY');
  const res = await fetch(ENDPOINT, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.XAI_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: MODEL,
      response_format: { type: 'json_object' },
      messages: [{ role: 'user', content }],
    }),
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => '');
    throw new Error(`Grok request failed: ${res.status} ${detail.slice(0, 300)}`);
  }
  const payload = await res.json();
  return parseJson(payload?.choices?.[0]?.message?.content);
}

export function parseJson(text) {
  if (!text || typeof text !== 'string') throw new Error('Empty Grok response');
  let raw = text.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '');
  const s = raw.indexOf('{');
  const e = raw.lastIndexOf('}');
  if (s === -1 || e <= s) throw new Error('Grok response did not contain JSON');
  return JSON.parse(raw.slice(s, e + 1));
}

export function normalizeCategory(value) {
  if (!value) return null;
  const v = String(value).toLowerCase();
  const exact = CATEGORIES.find((c) => c.toLowerCase() === v);
  if (exact) return exact;
  if (/work\s*order|\bwo\b|job/.test(v)) return 'Work Order Purchase';
  if (/fuel|gas|diesel/.test(v)) return 'Fuel';
  if (/shop|tool|one[-\s]?off/.test(v)) return 'Shop Tool/One-Off Item';
  if (/reimb|personal/.test(v)) return 'Personal Reimbursement';
  return null;
}

function clean(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  if (!s || /^(null|none|n\/a|unknown)$/i.test(s)) return null;
  return s;
}

function cleanTotal(v) {
  if (v === null || v === undefined || v === '') return null;
  const n = typeof v === 'number' ? v : Number(String(v).replace(/[^0-9.-]/g, ''));
  return Number.isFinite(n) ? n : null;
}

export async function extractReceipt({ base64Image, contentType, techText }) {
  const parsed = await callGrok([
    { type: 'text', text: RECEIPT_PROMPT(techText) },
    { type: 'image_url', image_url: { url: `data:${contentType};base64,${base64Image}` } },
  ]);
  return {
    vendor: clean(parsed.vendor),
    date: clean(parsed.date),
    total: cleanTotal(parsed.total),
    photo_category: normalizeCategory(parsed.photo_category),
    text_category: normalizeCategory(parsed.text_category),
    job_name: clean(parsed.job_name),
    location: clean(parsed.location),
    work_order_number: clean(parsed.work_order_number),
    sender_name: clean(parsed.sender_name),
  };
}

export async function extractReply({ replyText, needs }) {
  const parsed = await callGrok([{ type: 'text', text: REPLY_PROMPT(replyText, needs) }]);
  return {
    sender_name: clean(parsed.sender_name),
    text_category: normalizeCategory(parsed.text_category),
    job_name: clean(parsed.job_name),
    location: clean(parsed.location),
    work_order_number: clean(parsed.work_order_number),
  };
}

// Reimbursement flag: ONLY from a fuzzy, case-insensitive keyword in the tech's own text.
export function hasReimbursementKeyword(text) {
  const lower = String(text || '').toLowerCase();
  if (!lower.trim()) return false;
  const squashed = lower.replace(/[\s\-.]/g, '');
  if (squashed.includes('reimburs') || squashed.includes('reimbers') || squashed.includes('reembur')) return true;
  const words = lower.match(/[a-z]+/g) || [];
  return words.some(
    (w) =>
      w.startsWith('reimb') ||
      (w.length >= 7 && levenshtein(w, 'reimburse') <= 2) ||
      (w.length >= 10 && levenshtein(w, 'reimbursement') <= 2),
  );
}

function levenshtein(a, b) {
  const dp = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + (a[i - 1] === b[j - 1] ? 0 : 1));
      prev = tmp;
    }
  }
  return dp[b.length];
}
