// Scheduled endpoint (GET/POST /api/tick), protected by CRON_SECRET.
// Called by Vercel Cron (daily, near 6 PM Central) and by the GitHub Actions
// workflow every 5-10 minutes. Sends due 30-minute follow-ups and the daily batch.
//   ?dry=1             build everything but send nothing and change nothing
//   ?dry=1&date=YYYY-MM-DD   preview the batch for a given date
import { isAuthorized } from '../lib/auth.js';
import { runFollowups, maybeRunBatch, runBatch } from '../lib/pipeline.js';
import { lastPassedCutoff } from '../lib/time.js';

export default async function handler(req, res) {
  if (!isAuthorized(req)) return res.status(401).json({ error: 'unauthorized' });
  const dryRun = String(req.query?.dry || '') === '1';
  const ctx = dryRun ? { dryRun: true, outbox: [] } : {};
  const out = { now: new Date().toISOString(), dryRun };
  try {
    out.followups = await runFollowups(ctx);
  } catch (err) {
    console.error('Follow-up sweep failed:', err.message);
    out.followups = { error: err.message };
  }
  try {
    if (dryRun) {
      const date = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query?.date || '')) ? req.query.date : lastPassedCutoff().date;
      const r = await runBatch(date, ctx);
      out.batch = { date: r.date, ready: r.ready, pending: r.pending, issues: r.issues };
    } else {
      const r = await maybeRunBatch(new Date(), ctx);
      out.batch = { date: r.date, skipped: r.skipped, ready: r.ready, pending: r.pending, issues: r.issues };
    }
  } catch (err) {
    console.error('Batch failed:', err.message);
    out.batch = { error: err.message };
  }
  if (dryRun) out.outbox = ctx.outbox;
  return res.status(200).json(out);
}
