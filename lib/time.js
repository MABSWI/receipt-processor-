import { TIME_ZONE, CUTOFF_HOUR } from './config.js';

const partsFmt = new Intl.DateTimeFormat('en-US', {
  timeZone: TIME_ZONE,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit',
  hourCycle: 'h23',
});

export function chicagoParts(date) {
  const out = {};
  for (const p of partsFmt.formatToParts(new Date(date))) {
    if (p.type !== 'literal') out[p.type] = Number(p.value);
  }
  return out; // {year, month, day, hour, minute, second}
}

export function ymd({ year, month, day }) {
  return `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

export function addDays(dateStr, n) {
  const [y, m, d] = dateStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d + n));
  return dt.toISOString().slice(0, 10);
}

// UTC instant of <dateStr> 18:00 America/Chicago (handles CST/CDT).
export function cutoffInstant(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  for (const offsetHours of [5, 6]) {
    const candidate = new Date(Date.UTC(y, m - 1, d, CUTOFF_HOUR + offsetHours, 0, 0));
    const p = chicagoParts(candidate);
    if (p.hour === CUTOFF_HOUR && ymd(p) === dateStr) return candidate;
  }
  throw new Error(`Could not compute cutoff for ${dateStr}`);
}

// Which daily batch an instant belongs to: before 6 PM Central -> that day, otherwise the next day.
export function batchDateFor(date) {
  const p = chicagoParts(date);
  const today = ymd(p);
  return p.hour >= CUTOFF_HOUR ? addDays(today, 1) : today;
}

// The most recent cutoff that has already passed at <now>: {date, instant}.
export function lastPassedCutoff(now = new Date()) {
  const p = chicagoParts(now);
  const today = ymd(p);
  const date = p.hour >= CUTOFF_HOUR ? today : addDays(today, -1);
  return { date, instant: cutoffInstant(date) };
}

export function formatChicago(date) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: TIME_ZONE,
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  }).format(new Date(date));
}

export function formatDateLabel(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'UTC',
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  }).format(new Date(Date.UTC(y, m - 1, d)));
}
