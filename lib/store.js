// Persistent storage on a private Vercel Blob store (BLOB_READ_WRITE_TOKEN).
// Layout:
//   receipts/<phoneDigits>/<receivedMs>_<id>.json   active receipts (current or carried over)
//   archive/<batchDate>/<id>.json                   receipts already sent in a batch
//   images/<id>_<n>.<ext>                           original receipt photos
//   batches/<date>.json                             one marker per daily batch (also the send lock)
//   state/<name>.json                               small bookkeeping files
import { put, get, list, del } from '@vercel/blob';

const ACCESS = 'private';

export function phoneKey(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  return digits || 'unknown';
}

export function receiptPath(rec) {
  return `receipts/${phoneKey(rec.from)}/${String(rec.receivedAtMs).padStart(14, '0')}_${rec.id}.json`;
}

async function streamToBuffer(stream) {
  const chunks = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

export async function readBuffer(pathname) {
  const res = await get(pathname, { access: ACCESS, useCache: false });
  if (!res || res.statusCode !== 200) return null;
  const buf = await streamToBuffer(res.stream);
  return { buffer: buf, etag: res.blob.etag, contentType: res.blob.contentType };
}

export async function readJson(pathname) {
  const r = await readBuffer(pathname);
  if (!r) return null;
  return { data: JSON.parse(r.buffer.toString('utf8')), etag: r.etag };
}

// opts.ifMatch -> conditional overwrite; opts.createOnly -> fail if it already exists.
export async function writeJson(pathname, data, opts = {}) {
  const res = await put(pathname, JSON.stringify(data, null, 2), {
    access: ACCESS,
    contentType: 'application/json',
    addRandomSuffix: false,
    allowOverwrite: !opts.createOnly,
    ...(opts.ifMatch ? { ifMatch: opts.ifMatch } : {}),
    cacheControlMaxAge: 60,
  });
  return res;
}

export async function writeImage(pathname, buffer, contentType) {
  return put(pathname, buffer, {
    access: ACCESS,
    contentType: contentType || 'image/jpeg',
    addRandomSuffix: false,
    allowOverwrite: true,
  });
}

export async function listPaths(prefix) {
  const out = [];
  let cursor;
  do {
    const page = await list({ prefix, cursor, limit: 1000 });
    for (const b of page.blobs) out.push(b.pathname);
    cursor = page.hasMore ? page.cursor : undefined;
  } while (cursor);
  return out.sort();
}

export async function removePath(pathname) {
  await del(pathname);
}

export async function exists(pathname) {
  try {
    const r = await get(pathname, { access: ACCESS, useCache: false });
    return Boolean(r && r.statusCode === 200);
  } catch {
    return false;
  }
}

export function isPreconditionError(err) {
  const name = err?.name || err?.constructor?.name || '';
  const msg = String(err?.message || '');
  return /Precondition/i.test(name) || /precondition|already exists|412|409/i.test(msg);
}
