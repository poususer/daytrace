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

const HOUR_MS = 3600 * 1000;

/**
 * Compute how many milliseconds [gapStartMs, gapEndMs] overlaps the local overnight band
 * (22:00 through 09:30 next morning) across the calendar days spanned by the gap.
 */
function overnightOverlapMs(gapStartMs, gapEndMs) {
  if (gapEndMs <= gapStartMs) return 0;
  let total = 0;
  const firstDay = addDays(formatLocalDay(gapStartMs), -1);
  const lastDay = formatLocalDay(gapEndMs);

  let cur = firstDay;
  for (let guard = 0; guard < 5; guard++) {
    const startDate = parseLocalDay(cur);
    startDate.setHours(22, 0, 0, 0);
    const nextDay = addDays(cur, 1);
    const endDate = parseLocalDay(nextDay);
    endDate.setHours(9, 30, 0, 0);

    const lo = Math.max(gapStartMs, startDate.getTime());
    const hi = Math.min(gapEndMs, endDate.getTime());
    if (hi > lo) total += hi - lo;

    if (cur === lastDay) break;
    cur = nextDay;
  }
  return total;
}

/**
 * Zero-config workday boundary detector based on real human inactivity (sleep) gaps.
 *
 * Tier 1: Longest gap >= 4h with >= 2h overlap inside local overnight hours (22:00-09:30).
 *         Ignores daytime 4h+ meetings/lunches while accurately splitting night-owl schedules
 *         (e.g. 01:06 -> 09:49 or 03:30 -> 11:30).
 * Tier 2: If no overnight-overlapping gap exists (e.g. strict night-shift schedule),
 *         longest continuous gap >= 6h anywhere inside the lookback window.
 *
 * Only considers gaps that ended within the last 24h (so stale multi-day gaps never split today's work).
 */
export function detectSleepGapBoundary(timestampsMs = [], nowMs = Date.now(), options = {}) {
  const minOvernightGapMs = (options.minOvernightGapHours ?? 4) * HOUR_MS;
  const minOvernightOverlapMs = (options.minOvernightOverlapHours ?? 2) * HOUR_MS;
  const minAnyGapMs = (options.minAnyGapHours ?? 8) * HOUR_MS;
  const maxSessionSpanMs = (options.maxSessionSpanHours ?? 24) * HOUR_MS;

  const sorted = [...new Set(
    (timestampsMs || []).filter((t) => typeof t === 'number' && Number.isFinite(t) && t <= nowMs + 60000)
  )].sort((a, b) => a - b);

  if (sorted.length < 2) return null;

  let bestOvernight = null;
  let bestAny = null;

  for (let i = 1; i < sorted.length; i++) {
    const gapStartMs = sorted[i - 1];
    const gapEndMs = sorted[i];
    const durationMs = gapEndMs - gapStartMs;

    // Ignore gaps that ended more than 24h before now
    if (nowMs - gapEndMs > maxSessionSpanMs) continue;

    if (durationMs >= minOvernightGapMs) {
      const overlap = overnightOverlapMs(gapStartMs, gapEndMs);
      if (overlap >= minOvernightOverlapMs) {
        if (
          !bestOvernight ||
          durationMs > bestOvernight.durationMs ||
          (durationMs === bestOvernight.durationMs && gapEndMs > bestOvernight.gapEndMs)
        ) {
          bestOvernight = { gapStartMs, gapEndMs, durationMs, tier: 'overnight' };
        }
      }
    }

    if (durationMs >= minAnyGapMs) {
      if (
        !bestAny ||
        durationMs > bestAny.durationMs ||
        (durationMs === bestAny.durationMs && gapEndMs > bestAny.gapEndMs)
      ) {
        bestAny = { gapStartMs, gapEndMs, durationMs, tier: 'long_idle' };
      }
    }
  }

  const chosen = bestOvernight || bestAny;
  if (!chosen) return null;

  return {
    gapStartMs: chosen.gapStartMs,
    gapEndMs: chosen.gapEndMs,
    gapHours: Number((chosen.durationMs / HOUR_MS).toFixed(1)),
    tier: chosen.tier,
  };
}
