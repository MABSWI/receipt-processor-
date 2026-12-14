import { RESEND_FROM, CATEGORIES, missingEnv } from './config.js';
import { formatChicago, formatDateLabel } from './time.js';

const MAX_ATTACH_BYTES = 30 * 1024 * 1024; // keep well under Resend's 40 MB message limit

export function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

export function money(n) {
  return typeof n === 'number' && Number.isFinite(n) ? `$${n.toFixed(2)}` : '';
}

// Send one email through Resend. Logs only the HTTP status, Resend id, and Resend's error message.
export async function sendEmail({ to, subject, html, text, attachments = [] }, ctx = {}) {
  const recipients = Array.isArray(to) ? to : [to];
  if (ctx.dryRun) {
    (ctx.outbox ||= []).push({
      channel: 'email',
      to: recipients,
      subject,
      attachments: attachments.map((a) => a.filename),
      htmlLength: html.length,
    });
    return { dryRun: true };
  }
  if (missingEnv(['RESEND_API_KEY']).length) {
    console.error('Cannot send email: RESEND_API_KEY missing');
    return { ok: false, status: 0 };
  }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ from: RESEND_FROM, to: recipients, subject, html, text, attachments }),
  });
  let payload = null;
  try {
    payload = await res.json();
  } catch {
    payload = null;
  }
  if (!res.ok) {
    console.error(`Resend error for "${subject}":`, res.status, payload?.name, payload?.message);
    return { ok: false, status: res.status, error: payload?.message || null };
  }
  console.log(`Resend ok for "${subject}":`, res.status, 'id:', payload?.id);
  return { ok: true, status: res.status, id: payload?.id };
}

// Build Resend attachments from loaded images, keeping the total under the size cap.
export function buildAttachments(rows) {
  const attachments = [];
  const skipped = [];
  let total = 0;
  for (const row of rows) {
    for (const img of row.loadedImages || []) {
      const size = img.buffer.length * 1.37;
      if (total + size > MAX_ATTACH_BYTES) {
        skipped.push(img.filename);
        continue;
      }
      total += size;
      attachments.push({ filename: img.filename, content: img.buffer.toString('base64') });
    }
  }
  return { attachments, skipped };
}

const TH = 'style="border:1px solid #ccc;padding:4px 6px;background:#f2f2f2;text-align:left;font-size:12px"';
const TD = 'style="border:1px solid #ccc;padding:4px 6px;font-size:12px;vertical-align:top"';
const TDR = 'style="border:1px solid #ccc;padding:4px 6px;font-size:12px;text-align:right;vertical-align:top"';
const COLS = ['#', 'Submitted By', 'Reference', 'Work Order #', 'Vendor', 'Date', 'Total', 'Category', 'Flags'];

// New receipts store freeform notes in reference. Older stored receipts still have job_name and location.
export function displayReference(r) {
  if (!r) return '';
  const ref = r.reference != null ? String(r.reference).trim() : '';
  if (ref) return ref;
  return [r.job_name, r.location]
    .filter((v) => v != null && String(v).trim() !== '')
    .map((v) => String(v).trim())
    .join(' | ');
}

function submittedByHtml(r) {
  if (r.tech) return escapeHtml(r.tech.name);
  let s = `${escapeHtml(r.from)} <b>(Unidentified)</b>`;
  if (r.identityReplyCounted) s += `<br><i>Says: ${escapeHtml(r.identityReply.name || r.identityReply.text)}</i>`;
  return s;
}

function rowHtml(r) {
  const photos = (r.loadedImages || []).map((i) => i.filename).join(', ');
  return `<tr>
<td ${TD}>${r.rowNo}</td>
<td ${TD}>${submittedByHtml(r)}</td>
<td ${TD}>${escapeHtml(displayReference(r))}</td>
<td ${TD}>${escapeHtml(r.work_order_number || '')}</td>
<td ${TD}>${escapeHtml(r.vendor || '')}</td>
<td ${TD}>${escapeHtml(r.date || '')}</td>
<td ${TDR}>${money(r.total)}</td>
<td ${TD}>${escapeHtml(r.category || 'Uncategorized')}</td>
<td ${TD}>${escapeHtml(r.flags.join(', '))}${photos ? `<br><span style="color:#777">Photo: ${escapeHtml(photos)}</span>` : ''}</td>
</tr>`;
}

function tableHtml(rows, { subtotal } = {}) {
  const head = `<tr>${COLS.map((c) => `<th ${TH}>${c}</th>`).join('')}</tr>`;
  let body = rows.map(rowHtml).join('\n');
  if (subtotal) {
    const sum = rows.reduce((a, r) => a + (typeof r.total === 'number' ? r.total : 0), 0);
    body += `<tr><td ${TD} colspan="6"><b>Subtotal</b></td><td ${TDR}><b>${money(sum)}</b></td><td ${TD} colspan="2"></td></tr>`;
  }
  return `<table style="border-collapse:collapse;width:100%;font-family:Arial,sans-serif">${head}${body}</table>`;
}

function rowText(r) {
  const who = r.tech ? r.tech.name : `${r.from} (Unidentified)`;
  return `#${r.rowNo} | ${who} | ${displayReference(r)} | ${r.work_order_number || ''} | ${r.vendor || ''} | ${r.date || ''} | ${money(r.total)} | ${r.category || 'Uncategorized'} | ${(r.flags || []).join(', ')}`;
}

function pendingSection(pending) {
  if (!pending.length) return { html: '', text: '' };
  return {
    html: `<h3 style="font-family:Arial,sans-serif">Incomplete — carried over to the next batch (${pending.length})</h3>
<p style="font-family:Arial,sans-serif;font-size:12px;color:#555">Not counted in the totals until the tech sends the missing details.</p>
${tableHtml(pending)}`,
    text: `\nIncomplete — carried over to the next batch:\n${pending.map(rowText).join('\n')}\n`,
  };
}

export function buildBatchEmail({ date, ready, pending, skipped }) {
  const label = formatDateLabel(date);
  const p = pendingSection(pending);
  if (!ready.length) {
    const subject = `No receipts today — ${label}`;
    const html = `<div style="font-family:Arial,sans-serif"><h2>No receipts today</h2>
<p>No receipts were received for the batch ending ${escapeHtml(label)} at 6:00 PM Central.</p></div>${p.html}`;
    const text = `No receipts today (${label}).\n${p.text}`;
    return { subject, html, text };
  }
  let html = `<div style="font-family:Arial,sans-serif"><h2>Daily receipt batch — ${escapeHtml(label)}</h2>
<p>Receipts received before 6:00 PM Central. Each receipt's original photo is attached, named to match its row number.</p></div>`;
  let text = `Daily receipt batch — ${label}\n`;
  let grand = 0;
  const groups = [
    ...CATEGORIES.map((cat) => ({ label: cat, rows: ready.filter((r) => r.category === cat) })),
    { label: 'Uncategorized', rows: ready.filter((r) => !r.category || !CATEGORIES.includes(r.category)) },
  ];
  for (const { label: cat, rows } of groups) {
    if (!rows.length) continue;
    const sub = rows.reduce((a, r) => a + (typeof r.total === 'number' ? r.total : 0), 0);
    grand += sub;
    html += `<h3 style="font-family:Arial,sans-serif">${escapeHtml(cat)} (${rows.length})</h3>${tableHtml(rows, { subtotal: true })}`;
    text += `\n${cat}\n${rows.map(rowText).join('\n')}\nSubtotal: ${money(sub)}\n`;
  }
  html += `<h3 style="font-family:Arial,sans-serif">Grand total: ${money(grand)} (${ready.length} receipts)</h3>`;
  text += `\nGrand total: ${money(grand)} (${ready.length} receipts)\n`;
  html += p.html;
  text += p.text;
  if (skipped.length) {
    html += `<p style="font-family:Arial,sans-serif;color:#a00">Not attached because of the email size limit (saved in storage): ${escapeHtml(skipped.join(', '))}</p>`;
  }
  const subject = `Receipt batch — ${label} — ${ready.length} receipt${ready.length === 1 ? '' : 's'}, ${money(grand)}`;
  return { subject, html, text };
}

export function buildFlagReport({ date, issueRows }) {
  const label = formatDateLabel(date);
  const subject = `Receipt flag report — ${label} — ${issueRows.length} receipt${issueRows.length === 1 ? '' : 's'} with issues`;
  const items = issueRows
    .map(
      (r) => `<tr><td ${TD}>${r.rowNo}</td><td ${TD}>${submittedByHtml(r)}</td><td ${TD}>${escapeHtml(r.from)}</td>
<td ${TD}>${escapeHtml(r.vendor || '')} ${money(r.total)} ${escapeHtml(r.date || '')}</td>
<td ${TD}>${escapeHtml(formatChicago(r.receivedAt))}</td>
<td ${TD}><ul style="margin:0;padding-left:16px">${r.issues.map((i) => `<li>${escapeHtml(i)}</li>`).join('')}</ul></td></tr>`,
    )
    .join('\n');
  const html = `<div style="font-family:Arial,sans-serif"><h2>Receipt flag report — ${escapeHtml(label)}</h2>
<p>Every flagged issue as of the 6:00 PM Central cutoff: unidentified senders, missing work order numbers, number mismatches, category mismatches, uncategorized receipts, and incomplete receipts.</p></div>
<table style="border-collapse:collapse;width:100%;font-family:Arial,sans-serif"><tr>
<th ${TH}>#</th><th ${TH}>Submitted By</th><th ${TH}>Phone</th><th ${TH}>Receipt</th><th ${TH}>Received</th><th ${TH}>Issues</th></tr>${items}</table>`;
  const text = `Receipt flag report — ${label}\n\n${issueRows
    .map((r) => `#${r.rowNo} ${r.tech ? r.tech.name : 'Unidentified'} (${r.from}) ${r.vendor || ''} ${money(r.total)}\n  - ${r.issues.join('\n  - ')}`)
    .join('\n')}`;
  return { subject, html, text };
}

export function buildFlaggedReceiptsEmail({ date, issueRows, skipped }) {
  const label = formatDateLabel(date);
  const subject = `Flagged receipts — ${label} — ${issueRows.length} need attention`;
  let html = `<div style="font-family:Arial,sans-serif"><h2>Flagged receipts — ${escapeHtml(label)}</h2>
<p>Only the receipts with problems. Each original photo is attached, named to match its row number.</p></div>
${tableHtml(issueRows)}
<h3 style="font-family:Arial,sans-serif">Issues</h3><ul style="font-family:Arial,sans-serif;font-size:13px">
${issueRows.map((r) => `<li>#${r.rowNo}: ${escapeHtml(r.issues.join('; '))}</li>`).join('')}</ul>`;
  if (skipped.length) {
    html += `<p style="font-family:Arial,sans-serif;color:#a00">Not attached because of the email size limit: ${escapeHtml(skipped.join(', '))}</p>`;
  }
  const text = `Flagged receipts — ${label}\n${issueRows.map((r) => `${rowText(r)}\n  Issues: ${r.issues.join('; ')}`).join('\n')}`;
  return { subject, html, text };
}
