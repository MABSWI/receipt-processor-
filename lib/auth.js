import crypto from 'node:crypto';

// True when the request carries "Authorization: Bearer <CRON_SECRET>".
// Vercel Cron sends this header automatically when CRON_SECRET is set.
export function isAuthorized(req) {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;
  const header = String(req.headers?.authorization || '');
  const expected = `Bearer ${secret}`;
  const a = Buffer.from(header);
  const b = Buffer.from(expected);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
