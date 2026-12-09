// Shared constants and configuration for the receipt pipeline.
// Never log env var values from this module.

export const PIPELINE_TWILIO_NUMBER = '+14144044702';

// Resend's test sender; switch to 'Receipts <receipts@mabldgservice.com>' (or the
// mabldgservices.com domain) after a sending domain is verified on Resend.
export const RESEND_FROM = 'onboarding@resend.dev';

export const FLAG_REPORT_TO = ['wiaccounting@mabldgservices.com'];
export const FLAGGED_RECEIPTS_TO = ['kdenicola@mabldgservices.com', 'BIwaskiewicz@mabldgservices.com'];

export const TIME_ZONE = 'America/Chicago';
export const CUTOFF_HOUR = 18; // 6:00 PM Central, follows daylight saving time
// Batches before this date are never sent (the pipeline went live on this date).
export const PIPELINE_START_DATE = '2026-12-09';
// A missed batch is still sent if a tick arrives within this many hours after the cutoff.
export const BATCH_CATCHUP_HOURS = 20;

export const FOLLOWUP_AFTER_MS = 30 * 60 * 1000;

export const CATEGORIES = [
  'Work Order Purchase',
  'Fuel',
  'Shop Tool/One-Off Item',
  'Personal Reimbursement',
];

export const MSG_WHO = 'Who is this?';
export const MSG_CATEGORY =
  'What is this receipt for? Reply with: work order purchase, fuel, shop tool/one-off item, or personal reimbursement.';
export const MSG_DETAIL =
  'Please provide detail for text receipt to be accepted. Detail is job name, location, and work order number.';
export const REMINDER_PREFIX = 'Reminder: ';

export const PROMPT_MESSAGES = {
  who: MSG_WHO,
  category: MSG_CATEGORY,
  detail: MSG_DETAIL,
};

let techCache = null;

// Tech list comes from the TECHS_JSON env var (array of {phone, name, role}).
export function getTechs() {
  if (techCache) return techCache;
  const raw = process.env.TECHS_JSON;
  if (!raw) {
    console.error('TECHS_JSON env var is not set; every sender will be treated as unidentified');
    techCache = [];
    return techCache;
  }
  try {
    const parsed = JSON.parse(raw);
    techCache = Array.isArray(parsed) ? parsed : [];
  } catch {
    console.error('TECHS_JSON env var is not valid JSON; every sender will be treated as unidentified');
    techCache = [];
  }
  return techCache;
}

// Exact E.164 match only. A close or partial match is NOT a match.
export function lookupTech(phone) {
  const p = String(phone || '').trim();
  if (!p) return null;
  return getTechs().find((t) => String(t.phone || '').trim() === p) || null;
}

export function missingEnv(names) {
  return names.filter((name) => !process.env[name]);
}
