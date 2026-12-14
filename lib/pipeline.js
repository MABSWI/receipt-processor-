import crypto from 'node:crypto';
import {
  CATEGORIES,
  PROMPT_MESSAGES,
  REMINDER_PREFIX,
  FOLLOWUP_AFTER_MS,
  FLAG_REPORT_TO,
  FLAGGED_RECEIPTS_TO,
  PIPELINE_START_DATE,
  BATCH_CATCHUP_HOURS,
  lookupTech,
  missingEnv,
} from './config.js';
import { batchDateFor, cutoffInstant, lastPassedCutoff } from './time.js';
import {
  phoneKey,
  receiptPath,
  readJson,
  readBuffer,
  writeJson,
  writeImage,
  listPaths,
  removePath,
  isPreconditionError,
} from './store.js';
import { downloadMedia, sendSms } from './twilio.js';
import { extractReceipt, extractReply, hasReimbursementKeyword } from './grok.js';
import {
  sendEmail,
  buildAttachments,
  buildBatchEmail,
  buildFlagReport,
  buildFlaggedReceiptsEmail,
  displayReference,
} from './email.js';

const DETAIL_FIELDS = ['work_order_number'];
const DETAIL_LABELS = { work_order_number: 'work order number' };
const NOTES_MAX = 80;

// ---------- receipt state helpers ----------

// Every receipt needs a work order number. Category and the reimbursement flag do not add fields.
export function requiresDetails() {
  return true;
}

export function missingDetailFields(rec) {
  if (!requiresDetails(rec)) return [];
  return DETAIL_FIELDS.filter((f) => !rec[f]);
}

export function isIncomplete(rec) {
  return missingDetailFields(rec).length > 0;
}

function needsIdentity(rec) {
  return !rec.tech && !rec.identityReply;
}

function promptStillNeeded(rec, type) {
  if (type === 'who') return needsIdentity(rec);
  // Category comes from the photo. A null category never prompts or follows up.
  if (type === 'category') return false;
  if (type === 'detail') return missingDetailFields(rec).length > 0;
  return false;
}

function escapeRegExp(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Remove a work-order token when the phrase is labeled, is the whole message, or leads the message.
// A bare number in the middle of the text is left alone.
export function stripWorkOrderToken(text, workOrderNumber) {
  const original = String(text ?? '').trim();
  if (!original) return '';
  const wo = String(workOrderNumber ?? '').trim();
  if (!wo) return original;
  const escaped = escapeRegExp(wo);
  const labeled = new RegExp(
    `\\b(?:work[\\s-]*order(?:\\s*(?:number|no\\.?))?|w\\s*[./]\\s*o|wo|p\\s*[./]\\s*o|po)[\\s#:./-]*${escaped}\\b`,
    'gi',
  );
  let next = original.replace(labeled, ' ');
  if (next === original) {
    if (new RegExp(`^#?\\s*${escaped}\\s*$`, 'i').test(original)) return '';
    const leading = new RegExp(`^#?\\s*${escaped}\\b[\\s,;:.\\/-]*`, 'i');
    if (leading.test(original)) next = original.replace(leading, '');
  }
  return next
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/^[\s,;|:.\/\-–—]+|[\s,;|:.\/\-–—]+$/g, '')
    .trim();
}

export function referenceFromTexts(texts, workOrderNumber) {
  return (texts || [])
    .map((t) => stripWorkOrderToken(t && t.body, workOrderNumber))
    .map((s) => s.trim())
    .filter(Boolean)
    .join(' | ')
    .trim();
}

function formatReceiptDate(value) {
  if (value == null || String(value).trim() === '') return 'n/a';
  const s = String(value).trim();
  let y;
  let m;
  let d;
  const iso = s.match(/^(\d{4})-(\d{2})-(\d{2})(?:[T\s].*)?$/);
  const us = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  if (iso) {
    y = Number(iso[1]);
    m = Number(iso[2]);
    d = Number(iso[3]);
  } else if (us) {
    m = Number(us[1]);
    d = Number(us[2]);
    y = Number(us[3]);
  } else {
    return 'n/a';
  }
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return 'n/a';
  return `${String(m).padStart(2, '0')}/${String(d).padStart(2, '0')}/${y}`;
}

function formatTotal(n) {
  if (typeof n !== 'number' || !Number.isFinite(n)) return 'n/a';
  return `$${n.toFixed(2)}`;
}

function formatNotes(rec) {
  const s = displayReference(rec);
  if (!s) return 'n/a';
  if (s.length <= NOTES_MAX) return s;
  return `${s.slice(0, NOTES_MAX - 1).trimEnd()}…`;
}

function na(value) {
  if (value == null) return 'n/a';
  const s = String(value).trim();
  return s ? s : 'n/a';
}

export function buildCompleteMessage(rec) {
  return [
    'Receipt complete:',
    `Vendor: ${na(rec.vendor)}`,
    `Date: ${formatReceiptDate(rec.date)}`,
    `Total: ${formatTotal(rec.total)}`,
    `Category: ${na(rec.category)}`,
    `WO#: ${na(rec.work_order_number)}`,
    `Notes: ${formatNotes(rec)}`,
  ].join('\n');
}

function allTechText(rec) {
  return (rec.texts || []).map((t) => t.body || '').join('\n');
}

function updateCompletion(rec, at) {
  if (isIncomplete(rec)) {
    rec.completedAt = null;
  } else if (!rec.completedAt) {
    rec.completedAt = at;
  }
}

function extFor(contentType) {
  const sub = String(contentType || '').split(';')[0].trim().toLowerCase();
  return (
    { 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/heic': 'heic', 'image/heif': 'heif' }[sub] ||
    'jpg'
  );
}

// ---------- inbound MMS (new receipt) ----------

export async function processNewReceipt({ from, body, media, messageSid, receivedAt, whoSentInline }, ctx = {}) {
  const now = new Date(receivedAt);
  const tech = lookupTech(from);
  const id = (messageSid && /^[A-Za-z0-9]+$/.test(messageSid) ? messageSid : null) || crypto.randomUUID().replace(/-/g, '');
  const rec = {
    id,
    messageSid: messageSid || null,
    from,
    receivedAt: now.toISOString(),
    receivedAtMs: now.getTime(),
    batchDate: batchDateFor(now),
    tech: tech ? { name: tech.name, role: tech.role } : null,
    identityReply: null,
    texts: [{ at: now.toISOString(), body: body || '' }],
    images: [],
    vendor: null,
    date: null,
    total: null,
    items: null,
    photoCategory: null,
    category: null,
    reimbursement: hasReimbursementKeyword(body),
    reference: '',
    work_order_number: null,
    prompts: [],
    carriedOver: [],
    extractionError: null,
    completedAt: null,
  };

  // Download and store every photo; the first one is sent to Grok.
  const loaded = [];
  for (let i = 0; i < media.length; i++) {
    const m = media[i];
    try {
      const dl = m.buffer ? m : await downloadMedia(m.url);
      const contentType = m.contentType || dl.contentType || 'image/jpeg';
      const path = `images/${id}_${i + 1}.${extFor(contentType)}`;
      if (!ctx.dryRun) await writeImage(path, dl.buffer, contentType);
      rec.images.push({ path, contentType, size: dl.buffer.length });
      loaded.push({ buffer: dl.buffer, contentType });
    } catch (err) {
      console.error(`Media ${i} download/store failed:`, err.message);
    }
  }

  if (loaded.length) {
    try {
      const x = await extractReceipt({
        base64Image: loaded[0].buffer.toString('base64'),
        contentType: loaded[0].contentType,
        techText: body,
      });
      Object.assign(rec, {
        vendor: x.vendor,
        date: x.date,
        total: x.total,
        items: x.items,
        photoCategory: x.photo_category,
        category: x.photo_category,
        work_order_number: x.work_order_number,
      });
      if (!rec.tech && x.sender_name) {
        rec.identityReply = { text: body || '', name: x.sender_name, at: rec.receivedAt, inOriginal: true };
      }
    } catch (err) {
      console.error('Grok extraction failed:', err.message);
      rec.extractionError = String(err.message).slice(0, 200);
    }
  } else {
    rec.extractionError = 'No photo could be downloaded';
  }
  rec.reference = referenceFromTexts(rec.texts, rec.work_order_number);

  const wasComplete = Boolean(rec.completedAt);
  updateCompletion(rec, rec.receivedAt);

  // Decide which texts go back. "Who is this?" was already sent inline as TwiML.
  const toSend = [];
  if (!rec.tech && whoSentInline) {
    rec.prompts.push({ type: 'who', message: PROMPT_MESSAGES.who, sentAt: rec.receivedAt, followupSentAt: null, answeredAt: null });
  }
  if (missingDetailFields(rec).length) toSend.push('detail');

  const sentAt = new Date().toISOString();
  for (const type of toSend) {
    rec.prompts.push({ type, message: PROMPT_MESSAGES[type], sentAt, followupSentAt: null, answeredAt: null });
  }

  if (!ctx.dryRun) {
    try {
      await writeJson(receiptPath(rec), rec, { createOnly: true });
    } catch (err) {
      if (isPreconditionError(err)) {
        console.log('Duplicate webhook for message, already stored:', id);
        return rec;
      }
      throw err;
    }
  }
  for (const type of toSend) await sendSms(from, PROMPT_MESSAGES[type], ctx);
  if (!wasComplete && rec.completedAt) {
    try {
      await sendSms(from, buildCompleteMessage(rec), ctx);
    } catch (err) {
      console.error('Complete SMS failed:', err.message);
    }
  }

  console.log('Stored receipt', id, JSON.stringify({
    techMatched: Boolean(rec.tech),
    category: rec.category,
    photoCategory: rec.photoCategory,
    reimbursement: rec.reimbursement,
    missing: missingDetailFields(rec),
    batchDate: rec.batchDate,
    prompts: toSend,
  }));
  return rec;
}

// ---------- inbound text with no photo (reply to a prompt) ----------

async function findOpenReceiptFor(from) {
  const paths = await listPaths(`receipts/${phoneKey(from)}/`);
  for (let i = paths.length - 1; i >= 0; i--) {
    const r = await readJson(paths[i]);
    if (!r) continue;
    if (needsIdentity(r.data) || isIncomplete(r.data)) return { path: paths[i], ...r };
  }
  return null;
}

export async function processReply({ from, body, receivedAt }, ctx = {}) {
  const now = new Date(receivedAt).toISOString();
  const found = await findOpenReceiptFor(from);
  if (!found) {
    console.log('Text with no photo and no open receipt for this number; ignoring');
    return null;
  }
  const rec = found.data;
  for (const p of rec.prompts || []) if (!p.answeredAt) p.answeredAt = now;
  rec.texts.push({ at: now, body: body || '' });

  const needs = [];
  if (needsIdentity(rec)) needs.push("the sender's name");
  if (!rec.work_order_number) needs.push('work order number');

  let x = null;
  try {
    x = await extractReply({ replyText: body, needs });
  } catch (err) {
    console.error('Grok reply extraction failed:', err.message);
    x = { sender_name: null, work_order_number: null };
  }

  if (needsIdentity(rec)) {
    rec.identityReply = { text: body || '', name: x.sender_name || null, at: now };
  }
  // Photo fields stay as extracted. A reply can only supply the work order number.
  if (!rec.work_order_number && x.work_order_number) rec.work_order_number = x.work_order_number;
  rec.reimbursement = hasReimbursementKeyword(allTechText(rec));
  rec.reference = referenceFromTexts(rec.texts, rec.work_order_number);
  rec.batchDate = rec.batchDate || batchDateFor(new Date(now));
  const wasComplete = Boolean(rec.completedAt);
  updateCompletion(rec, now);

  const toSend = [];
  if (missingDetailFields(rec).length) toSend.push('detail');
  const sentAt = new Date().toISOString();
  for (const type of toSend) {
    rec.prompts.push({ type, message: PROMPT_MESSAGES[type], sentAt, followupSentAt: null, answeredAt: null });
  }

  if (!ctx.dryRun) await writeJson(found.path, rec, { ifMatch: found.etag });
  for (const type of toSend) await sendSms(from, PROMPT_MESSAGES[type], ctx);
  if (!wasComplete && rec.completedAt) {
    try {
      await sendSms(from, buildCompleteMessage(rec), ctx);
    } catch (err) {
      console.error('Complete SMS failed:', err.message);
    }
  }
  console.log('Updated receipt from reply', rec.id, JSON.stringify({ category: rec.category, missing: missingDetailFields(rec), identity: Boolean(rec.identityReply), prompts: toSend }));
  return rec;
}

// ---------- 30-minute follow-ups ----------

export async function runFollowups(ctx = {}) {
  const now = Date.now();
  const paths = await listPaths('receipts/');
  let sent = 0;
  for (const path of paths) {
    let r;
    try {
      r = await readJson(path);
    } catch (err) {
      console.error('Follow-up read failed:', err.message);
      continue;
    }
    if (!r) continue;
    const rec = r.data;
    const due = (rec.prompts || []).filter(
      (p) => !p.answeredAt && !p.followupSentAt && now - Date.parse(p.sentAt) >= FOLLOWUP_AFTER_MS && promptStillNeeded(rec, p.type),
    );
    if (!due.length) continue;
    const at = new Date().toISOString();
    for (const p of due) p.followupSentAt = at;
    // Claim with a conditional write so two overlapping runs never double-send.
    if (!ctx.dryRun) {
      try {
        await writeJson(path, rec, { ifMatch: r.etag });
      } catch (err) {
        if (isPreconditionError(err)) continue;
        console.error('Follow-up claim failed:', err.message);
        continue;
      }
    }
    for (const p of due) {
      await sendSms(rec.from, REMINDER_PREFIX + p.message, ctx);
      sent++;
    }
  }
  if (sent) console.log('Follow-up texts sent:', sent);
  return { checked: paths.length, sent };
}

// ---------- daily batch at 6:00 PM Central ----------

function slug(s) {
  return String(s || 'Unknown').replace(/[^A-Za-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 30) || 'Unknown';
}

function decorate(rec, cutoffMs) {
  const flags = [];
  const issues = [];
  if (rec.reimbursement) flags.push('Reimbursement');
  if (!rec.tech) {
    flags.push('Unidentified', 'Mismatch');
    issues.push(`Number mismatch: ${rec.from} does not exactly match any number in the tech list`);
  }
  const identityCounted = Boolean(rec.identityReply && Date.parse(rec.identityReply.at) < cutoffMs);
  if (!rec.tech) {
    if (identityCounted) issues.push(`Unidentified sender — replied: "${rec.identityReply.name || rec.identityReply.text}"`);
    else issues.push('Unidentified sender — no reply to "Who is this?" by the 6:00 PM cutoff');
  }
  if (rec.category && rec.photoCategory && rec.category !== rec.photoCategory) {
    flags.push('Category mismatch');
    issues.push(`Category mismatch: tech said ${rec.category}, photo looks like ${rec.photoCategory}`);
  }
  const completeAtCutoff = rec.completedAt && Date.parse(rec.completedAt) < cutoffMs;
  if (!rec.category) {
    flags.push('Uncategorized');
    issues.push('Uncategorized: category could not be read from the photo');
  }
  const missing = missingDetailFields(rec);
  if (missing.length) issues.push(`Missing details: ${missing.map((f) => DETAIL_LABELS[f]).join(', ')}`);
  if (!completeAtCutoff) {
    issues.push(`Incomplete receipt — carried over to the next batch${rec.carriedOver?.length ? ` (open since ${rec.carriedOver[0]})` : ''}`);
  }
  if (rec.extractionError) issues.push(`Could not read receipt automatically: ${rec.extractionError}`);
  return { ...rec, flags, issues, identityReplyCounted: identityCounted, readyAtCutoff: Boolean(completeAtCutoff) };
}

async function loadImages(row) {
  row.loadedImages = [];
  const ext = (p) => p.split('.').pop();
  for (let i = 0; i < (row.images || []).length; i++) {
    const img = row.images[i];
    try {
      const b = await readBuffer(img.path);
      if (!b) continue;
      const suffix = row.images.length > 1 ? String.fromCharCode(97 + i) : '';
      const filename = `${String(row.rowNo).padStart(2, '0')}${suffix}_${slug(row.vendor)}_${row.date || row.batchDate}.${ext(img.path)}`;
      row.loadedImages.push({ filename, buffer: b.buffer });
    } catch (err) {
      console.error('Image load failed:', err.message);
    }
  }
}

export async function buildBatch(date) {
  const cutoffMs = cutoffInstant(date).getTime();
  const paths = await listPaths('receipts/');
  const recs = [];
  for (const path of paths) {
    const r = await readJson(path);
    if (r && r.data.batchDate <= date) recs.push({ path, etag: r.etag, rec: r.data });
  }
  const rows = recs.map((x) => ({ ...decorate(x.rec, cutoffMs), _path: x.path }));
  const order = (r) => {
    const i = CATEGORIES.indexOf(r.category);
    return i === -1 ? CATEGORIES.length : i;
  };
  const ready = rows.filter((r) => r.readyAtCutoff).sort((a, b) => order(a) - order(b) || a.receivedAtMs - b.receivedAtMs);
  const pending = rows.filter((r) => !r.readyAtCutoff).sort((a, b) => a.receivedAtMs - b.receivedAtMs);
  let n = 0;
  for (const r of [...ready, ...pending]) r.rowNo = ++n;
  for (const r of [...ready, ...pending]) await loadImages(r);
  const issueRows = [...ready, ...pending].filter((r) => r.issues.length > 0);
  return { date, ready, pending, issueRows };
}

export async function runBatch(date, ctx = {}) {
  const markerPath = `batches/${date}.json`;
  if (!ctx.dryRun) {
    try {
      await writeJson(markerPath, { date, status: 'sending', startedAt: new Date().toISOString() }, { createOnly: true });
    } catch (err) {
      if (isPreconditionError(err)) return { date, skipped: 'already sent' };
      throw err;
    }
  }
  const { ready, pending, issueRows } = await buildBatch(date);
  const results = {};

  const batchAtt = buildAttachments([...ready, ...pending]);
  const batchEmail = buildBatchEmail({ date, ready, pending, skipped: batchAtt.skipped });
  if (missingEnv(['ACCOUNTING_EMAIL']).length) {
    console.error('ACCOUNTING_EMAIL missing; batch email not sent');
    results.batch = { ok: false };
  } else {
    results.batch = await sendEmail({ to: [process.env.ACCOUNTING_EMAIL], ...batchEmail, attachments: batchAtt.attachments }, ctx);
  }

  if (issueRows.length) {
    const report = buildFlagReport({ date, issueRows });
    results.flagReport = await sendEmail({ to: FLAG_REPORT_TO, ...report }, ctx);
    const flaggedAtt = buildAttachments(issueRows);
    const flagged = buildFlaggedReceiptsEmail({ date, issueRows, skipped: flaggedAtt.skipped });
    // One send per recipient so a rejection for one address does not block the other.
    results.flagged = [];
    for (const to of FLAGGED_RECEIPTS_TO) {
      results.flagged.push(await sendEmail({ to: [to], ...flagged, attachments: flaggedAtt.attachments }, ctx));
    }
  }

  if (!ctx.dryRun) {
    // Archive what went out in this batch; incomplete receipts stay active and carry over.
    for (const r of ready) {
      const { flags, issues, identityReplyCounted, readyAtCutoff, loadedImages, _path, rowNo, ...rec } = r;
      await writeJson(`archive/${date}/${rec.id}.json`, { ...rec, batchedOn: date, rowNo });
      await removePath(_path);
    }
    for (const r of pending) {
      const cur = await readJson(r._path);
      if (!cur) continue;
      const rec = cur.data;
      rec.carriedOver = [...new Set([...(rec.carriedOver || []), date])];
      try {
        await writeJson(r._path, rec, { ifMatch: cur.etag });
      } catch (err) {
        console.error('Carryover update skipped:', err.message);
      }
    }
    const summarize = (x) => (Array.isArray(x) ? x.map(summarize) : x ? { ok: x.ok, status: x.status, error: x.error || null } : null);
    await writeJson(markerPath, {
      date,
      status: 'sent',
      finishedAt: new Date().toISOString(),
      counts: { ready: ready.length, pending: pending.length, issues: issueRows.length },
      results: { batch: summarize(results.batch), flagReport: summarize(results.flagReport), flagged: summarize(results.flagged) },
    });
  }
  console.log('Batch', date, JSON.stringify({ ready: ready.length, pending: pending.length, issues: issueRows.length }));
  return { date, ready: ready.length, pending: pending.length, issues: issueRows.length, results, outbox: ctx.outbox };
}

// Run the batch for the most recent cutoff if it is due and not yet sent.
export async function maybeRunBatch(now = new Date(), ctx = {}) {
  const { date, instant } = lastPassedCutoff(now);
  if (date < PIPELINE_START_DATE) return { date, skipped: 'before pipeline start' };
  if (now.getTime() - instant.getTime() > BATCH_CATCHUP_HOURS * 3600 * 1000) return { date, skipped: 'outside catch-up window' };
  const marker = await readJson(`batches/${date}.json`).catch(() => null);
  if (marker) return { date, skipped: 'already sent' };
  return runBatch(date, ctx);
}
