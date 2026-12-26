const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

export function pad2(n) {
  return String(n).padStart(2, '0');
}

export function formatLocalDay(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function assertDayString(dayStr) {
  if (!DAY_RE.test(String(dayStr || ''))) {
    throw new Error(`Invalid day format "${dayStr}", expected YYYY-MM-DD`);
  }
  return dayStr;
}

export function parseLocalDay(dayStr) {
  assertDayString(dayStr);
  const [y, m, d] = dayStr.split('-').map(Number);
  return new Date(y, m - 1, d, 0, 0, 0, 0);
}

export function addDays(dayStr, deltaDays) {
  const d = parseLocalDay(dayStr);
  d.setDate(d.getDate() + deltaDays);
  return formatLocalDay(d);
}

/**
 * Half-open local calendar day interval [startMs, endMs).
 * Uses calendar day increment rather than fixed +86400000ms to remain DST-safe.
 */
export function dayRangeMs(dayStr) {
  const start = parseLocalDay(dayStr);
  const end = parseLocalDay(addDays(dayStr, 1));
  return { startMs: start.getTime(), endMs: end.getTime() };
}

export function rangeDaysMs(startDay, endDay) {
  const start = parseLocalDay(startDay);
  const end = parseLocalDay(addDays(endDay, 1));
  return { startMs: start.getTime(), endMs: end.getTime() };
}

/**
 * Natural week range [startDay, endDay] inclusive.
 * weekStart: 1 = Monday (default), 0 = Sunday.
 */
export function weekRangeDays(anchorDay = formatLocalDay(), weekStart = 1) {
  const d = parseLocalDay(anchorDay);
  const dow = d.getDay(); // 0..6
  const diff = (dow - weekStart + 7) % 7;
  const startDay = addDays(anchorDay, -diff);
  const endDay = addDays(startDay, 6);
  return { startDay, endDay };
}

export function monthRangeDays(anchorDay = formatLocalDay()) {
  assertDayString(anchorDay);
  const [y, m] = anchorDay.split('-').map(Number);
  const start = new Date(y, m - 1, 1);
  const end = new Date(y, m, 0);
  return { startDay: formatLocalDay(start), endDay: formatLocalDay(end) };
}

export function normalizeTimestampMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' && Number.isFinite(value)) {
    if (value <= 0) return null;
    // Heuristic: < 1e12 is epoch seconds, >= 1e12 is epoch milliseconds, >= 1e15 is microseconds/nanoseconds
    if (value < 1e12) return Math.round(value * 1000);
    if (value < 1e15) return Math.round(value);
    if (value < 1e18) return Math.round(value / 1000);
    return Math.round(value / 1e6);
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
      return normalizeTimestampMs(Number(trimmed));
    }
    // Handle Go/SQLite nanosecond datetime strings like "2026-12-25 21:49:45.7242991+00:00"
    const normalizedIso = trimmed
      .replace(/^(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/, '$1T$2')
      .replace(/(\.\d{3})\d+/, '$1');
    const parsed = Date.parse(normalizedIso);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function isTimestampInRange(ms, startMs, endMs) {
  return typeof ms === 'number' && Number.isFinite(ms) && ms >= startMs && ms < endMs;
}
