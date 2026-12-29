import fs from 'node:fs';
import path from 'node:path';
import { AGENT_ADAPTERS, GIT_ADAPTER } from '../adapters/index.mjs';
import { Ledger, readBookConfig, readSettings } from './ledger.mjs';
import { canonicalPathKey, getDataRoot, getLedgerPath, normalizeFsPath } from './paths.mjs';
import { isPathExcluded, sanitizeText } from './privacy.mjs';
import { normalizeAudience, normalizeReader } from './reporter.mjs';
import {
  addDays,
  dayRangeMs,
  detectSleepGapBoundary,
  formatLocalDay,
  isTimestampInRange,
  monthRangeDays,
  normalizeTimestampMs,
  rangeDaysMs,
  weekRangeDays,
} from './time.mjs';

const MAX_CHECKPOINT_AGE_MS = 48 * 3600 * 1000;
const SLEEP_LOOKBACK_MS = 36 * 3600 * 1000;
const DEFAULT_MAX_BYTES = 8192;

const EVIDENCE_PRIORITY = {
  'orca.item': 1,
  'git.commit': 2,
  'orca.session': 3,
  'agent.session': 4,
  'external.event': 3,
  'git.dirty': 5,
};

function cleanSafe(text, privacy, maxLength = 240) {
  return sanitizeText(text || '', {
    maxLength,
    redactPatterns: privacy?.redactPatterns || [],
    redactPrivateIps: privacy?.redactPrivateIps !== false,
    stripPaths: true,
  }).text;
}

function isBotOrGenericProject(name) {
  const n = String(name || '').trim().toLowerCase();
  return !n || n === 'general' || n === '通用' || n === 'orca' || n.startsWith('orca:');
}

function loadGenericEventsFile(eventsFilePath, { startMs, endMs, privacy = {} }) {
  const resolved = normalizeFsPath(eventsFilePath);
  if (!resolved || !fs.existsSync(resolved)) {
    return {
      sourceId: 'events-file',
      adapter: 'events-file',
      label: 'Events File',
      status: 'partial',
      gapCode: 'NOT_FOUND',
      observations: [],
    };
  }

  let raw;
  try {
    raw = fs.readFileSync(resolved, 'utf8');
  } catch {
    return {
      sourceId: 'events-file',
      adapter: 'events-file',
      label: 'Events File',
      status: 'partial',
      gapCode: 'DENIED',
      observations: [],
    };
  }

  const observations = [];
  let badLines = 0;

  for (const [idx, line] of raw.split(/\r?\n/).entries()) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      badLines++;
      continue;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      badLines++;
      continue;
    }

    // External event feeds MUST explicitly opt in as shareable/reportable or neutral; private events are always dropped
    const vis = String(obj.visibility || obj.scope || 'reportable').trim().toLowerCase();
    if (vis === 'private' || vis === 'secret' || vis === 'personal') continue;

    const eventAt = normalizeTimestampMs(obj.time ?? obj.eventAt ?? obj.timestamp);
    if (!isTimestampInRange(eventAt, startMs, endMs)) continue;

    if (obj.projectRoot && isPathExcluded(obj.projectRoot, privacy.excludePaths)) continue;

    const label = cleanSafe(obj.label || obj.summary || obj.title || '', privacy, 180);
    if (!label) continue;

    const detail = obj.detail ? cleanSafe(obj.detail, privacy, 180) : null;
    const rawActor = String(obj.actor || 'unknown').trim().toLowerCase();
    const actor = rawActor === 'self' || rawActor === 'other' ? rawActor : 'unknown';
    const rawKind = String(obj.kind || 'external.event')
      .replace(/[^a-zA-Z0-9._-]/g, '')
      .slice(0, 40);

    const rawStatus = String(obj.status || obj.stage || '').trim().toLowerCase();
    const allowedStatuses = new Set(['rolled_back', 'blocked', 'accepted', 'verified', 'decided', 'committed']);
    const status = allowedStatuses.has(rawStatus) ? rawStatus : null;

    observations.push({
      sourceId: 'events-file',
      adapter: 'events-file',
      objectKey: String(obj.id || obj.objectKey || `line:${idx + 1}`).slice(0, 120),
      kind: rawKind || 'external.event',
      status,
      eventAt,
      eventDay: formatLocalDay(eventAt),
      actor,
      projectName: obj.project ? cleanSafe(obj.project, privacy, 80) : 'general',
      // Kept strictly for internal root-level scope matching; never emitted in brief output
      projectRoot: obj.projectRoot ? normalizeFsPath(obj.projectRoot) : null,
      projectAlias: obj.projectAlias ? cleanSafe(obj.projectAlias, privacy, 80) : null,
      label,
      detail,
    });
  }

  return {
    sourceId: 'events-file',
    adapter: 'events-file',
    label: 'Events File',
    status: badLines > 0 ? 'partial' : 'ok',
    gapCode: badLines > 0 ? 'CORRUPT' : null,
    observations,
  };
}

export function collectReadOnlySources({
  cfg,
  startMs,
  endMs,
  nowMs,
  sourceFilter = null,
  eventsFile = null,
  extraRepos = [],
}) {
  const validAdapterIds = new Set(AGENT_ADAPTERS.map((a) => a.id));
  let allowedSources = null;
  if (sourceFilter !== null && sourceFilter !== undefined) {
    const normalized = sourceFilter.map((s) => String(s).trim().toLowerCase()).filter(Boolean);
    if (normalized.length === 0 || (normalized.length === 1 && normalized[0] === 'none')) {
      allowedSources = new Set();
    } else if (normalized.includes('all')) {
      allowedSources = new Set(['git', ...validAdapterIds]);
    } else {
      for (const id of normalized) {
        if (id !== 'git' && !validAdapterIds.has(id)) {
          throw new Error(`Unknown source "${id}". Available: none, all, git, ${[...validAdapterIds].join(', ')}`);
        }
      }
      allowedSources = new Set(normalized);
    }
  }
  const discoveredCwds = new Set();
  const observations = [];
  const gaps = [];

  for (const adapter of AGENT_ADAPTERS) {
    const adapterCfg = cfg.adapters?.[adapter.id] || { enabled: false };
    const shouldRun = allowedSources ? allowedSources.has(adapter.id) : adapterCfg.enabled === true;
    if (!shouldRun) continue;

    let rawResult;
    try {
      rawResult = adapter.scan({
        startMs,
        endMs,
        config: adapterCfg,
        privacy: cfg.privacy || {},
        projectAliases: cfg.projectAliases || {},
        nowMs,
      });
    } catch (err) {
      rawResult = {
        sourceId: adapter.sourceId || `${adapter.id}-local`,
        adapter: adapter.id,
        label: adapter.label || adapter.id,
        status: 'partial',
        gapCode: 'ERROR',
        error: err?.message || String(err),
        observations: [],
        discoveredCwds: [],
      };
    }

    const list = Array.isArray(rawResult) ? rawResult : [rawResult];
    for (const res of list) {
      for (const cwd of res.discoveredCwds || []) discoveredCwds.add(cwd);
      if (res.status === 'partial' || (res.gapCode && res.gapCode !== 'NOT_FOUND' && res.gapCode !== 'NO_REPOS')) {
        gaps.push({
          source: res.label || res.adapter,
          code: res.gapCode || 'PARTIAL',
        });
      }
      for (const obs of res.observations || []) {
        observations.push({
          ...obs,
          sourceId: res.sourceId,
          adapter: res.adapter,
        });
      }
    }
  }

  const runGit = allowedSources ? allowedSources.has('git') : cfg.git?.enabled !== false;
  if (runGit) {
    const gitCfg = {
      ...(cfg.git || {}),
      repos: [...new Set([...(cfg.git?.repos || []), ...extraRepos.map(normalizeFsPath).filter(Boolean)])],
    };
    let gitRes;
    try {
      gitRes = GIT_ADAPTER.scan({
        startMs,
        endMs,
        config: gitCfg,
        privacy: cfg.privacy || {},
        projectAliases: cfg.projectAliases || {},
        discoveredCwds: [...discoveredCwds],
        nowMs,
      });
    } catch (err) {
      gitRes = {
        sourceId: 'git-local',
        adapter: 'git',
        label: GIT_ADAPTER.label,
        status: 'partial',
        gapCode: 'ERROR',
        error: err?.message || String(err),
        observations: [],
      };
    }

    if (gitRes.status === 'partial' || (gitRes.gapCode && gitRes.gapCode !== 'NO_REPOS')) {
      gaps.push({
        source: gitRes.label || 'Git',
        code: gitRes.gapCode || 'PARTIAL',
      });
    }
    for (const obs of gitRes.observations || []) {
      observations.push({
        ...obs,
        sourceId: gitRes.sourceId,
        adapter: gitRes.adapter,
      });
    }
  }

  if (eventsFile) {
    const evRes = loadGenericEventsFile(eventsFile, {
      startMs,
      endMs,
      privacy: cfg.privacy || {},
    });
    if (evRes.gapCode) {
      gaps.push({ source: evRes.label, code: evRes.gapCode });
    }
    observations.push(...evRes.observations);
  }

  return { observations, gaps };
}

function matchesProjectScope(item, scopeProject) {
  if (!scopeProject) return true;
  // Strict identity checks first: if both sides carry project_id or canonical root, never fall back to basename matching!
  if (item.project_id && scopeProject.id) {
    return item.project_id === scopeProject.id;
  }
  const itemRoot = item.projectRoot || item.project_root || null;
  const itemCanonical = item.project_canonical_key || (itemRoot ? canonicalPathKey(itemRoot) : '');
  if (itemCanonical && scopeProject.canonical_key) {
    return itemCanonical === scopeProject.canonical_key;
  }
  const names = [item.projectName, item.projectAlias, item.project_name, item.project_alias, item.project_slug]
    .filter(Boolean)
    .map((x) => String(x).trim().toLowerCase());
  const targets = [scopeProject.slug, scopeProject.name, scopeProject.public_alias]
    .filter(Boolean)
    .map((x) => String(x).trim().toLowerCase());
  return names.some((n) => targets.includes(n));
}

/**
 * Zero-confirmation, read-only, privacy-enforced drafting brief for LLMs/Agents.
 * Never persists unreviewed observations to SQLite, never exposes private facts/books/paths,
 * and enforces a strict byte budget without ever truncating qualifiers or dropping rollbacks.
 */
export function buildDraftBrief({
  bookId = 'work',
  dataRoot = getDataRoot(),
  period = 'day',
  anchorDay = null,
  startDay = null,
  endDay = null,
  audience = 'wechat',
  reader = 'general',
  project = null,
  sources = null,
  eventsFile = null,
  repos = [],
  runScan = true,
  maxBytes = DEFAULT_MAX_BYTES,
  nowMs = Date.now(),
} = {}) {
  const settings = readSettings(dataRoot);
  if (settings.safeMode) {
    const err = new Error(
      'Safe mode is active (mode safe). External model briefs are paused; run "mode normal" to re-enable.'
    );
    err.code = 'SAFE_MODE_ACTIVE';
    err.exitCode = 3;
    throw err;
  }

  const safeAudience = normalizeAudience(audience);
  const safeReader = normalizeReader(reader);
  if (safeAudience === 'personal') {
    throw new Error(
      'Refusing to build an external drafting brief for "personal" audience (privacy guard). Use offline "export" or "report --audience personal --format text" instead.'
    );
  }

  const cfg = readBookConfig(bookId, dataRoot);
  if (cfg.allowExternalExport === false || cfg.bookId === 'personal') {
    throw new Error(
      `Refusing to export book "${cfg.bookId}" to an external model brief (book-level privacy guard).`
    );
  }

  const todayDay = formatLocalDay(nowMs);
  if ((startDay && !endDay) || (!startDay && endDay)) {
    throw new Error('Both --from and --to must be provided together.');
  }
  if (startDay && endDay && String(startDay) > String(endDay)) {
    throw new Error(`Invalid date range: --from (${startDay}) must be <= --to (${endDay}).`);
  }
  const parsedBudget = maxBytes === undefined || maxBytes === null ? DEFAULT_MAX_BYTES : Number(maxBytes);
  if (!Number.isFinite(parsedBudget) || parsedBudget < 512) {
    throw new Error(`Invalid --max-bytes "${maxBytes}". Must be a number >= 512.`);
  }
  const budget = Math.floor(parsedBudget);

  const effStartDay = startDay ? String(startDay) : null;
  const effEndDay = endDay ? String(endDay) : null;
  const hasExplicitRange = Boolean(effStartDay && effEndDay);
  const hasExplicitDay = Boolean(anchorDay);
  const resolvedAnchor = anchorDay || todayDay;
  const ledgerExists = fs.existsSync(getLedgerPath(cfg.bookId, dataRoot));

  // Step 1: Read existing ledger state strictly read-only if it exists (zero writes to SQLite)
  let latestCheckpoint = null;
  let scopedProject = null;
  let scopedFromLiveOnly = false;
  let suppressedKeys = new Set();
  let ledgerProjects = [];
  let confirmedFacts = [];
  let storedPendingObs = [];
  let windowInfo;

  let scanStartMs;
  let scanEndMs;
  let factStartDay;
  let factEndDay;

  const openExistingLedger = () => (ledgerExists ? new Ledger(cfg.bookId, dataRoot, { readOnly: true }) : null);

  let ledger = null;
  let ledgerUsable = true;
  let ledgerGap = null;
  try {
    ledger = openExistingLedger();
  } catch {
    ledger = null;
    ledgerGap = { source: 'Local Ledger', code: 'LEDGER_UNREADABLE' };
  }

  try {
    if (ledger) {
      try {
        suppressedKeys = ledger.getSuppressedKeys({ includeConfirmed: true });
        ledgerProjects = ledger.listProjects(resolvedAnchor);
        if (project) {
          try {
            scopedProject = ledger.resolveProject(project);
          } catch (err) {
            if (/Ambiguous project/i.test(err.message)) throw err;
            // Project may exist only in live sources (not yet persisted to SQLite)
            scopedProject = {
              id: null,
              slug: String(project).trim().toLowerCase(),
              name: String(project).trim(),
              public_alias: null,
              canonical_key: null,
            };
            scopedFromLiveOnly = true;
          }
        }
        if (period === 'day' && !hasExplicitDay && !hasExplicitRange) {
          const chk = ledger.getLatestCheckpoint('daily', nowMs);
          if (chk && nowMs - chk.cutoff_ms <= MAX_CHECKPOINT_AGE_MS) {
            latestCheckpoint = chk;
          }
        }
      } catch (err) {
        if (/Ambiguous project/i.test(err.message)) throw err;
        // Local ledger became unreadable mid-read: degrade to a data gap instead of failing the whole brief.
        ledgerUsable = false;
        ledgerGap = { source: 'Local Ledger', code: 'LEDGER_UNREADABLE' };
        suppressedKeys = new Set();
        ledgerProjects = [];
      }
    }
    if ((!ledger || !ledgerUsable) && project) {
      scopedProject = {
        id: null,
        slug: String(project).trim().toLowerCase(),
        name: String(project).trim(),
        public_alias: null,
        canonical_key: null,
      };
      scopedFromLiveOnly = true;
    }

    if (period === 'week') {
      const r = hasExplicitRange
        ? { startDay: effStartDay, endDay: effEndDay }
        : weekRangeDays(resolvedAnchor, cfg.weekStart ?? 1);
      const ms = rangeDaysMs(r.startDay, r.endDay);
      scanStartMs = ms.startMs;
      scanEndMs = ms.endMs;
      factStartDay = r.startDay;
      factEndDay = r.endDay;
      windowInfo = { mode: 'week', startDay: r.startDay, endDay: r.endDay };
    } else if (period === 'month') {
      const r = hasExplicitRange
        ? { startDay: effStartDay, endDay: effEndDay }
        : monthRangeDays(resolvedAnchor);
      const ms = rangeDaysMs(r.startDay, r.endDay);
      scanStartMs = ms.startMs;
      scanEndMs = ms.endMs;
      factStartDay = r.startDay;
      factEndDay = r.endDay;
      windowInfo = { mode: 'month', startDay: r.startDay, endDay: r.endDay };
    } else if (hasExplicitRange) {
      const ms = rangeDaysMs(effStartDay, effEndDay);
      scanStartMs = ms.startMs;
      scanEndMs = ms.endMs;
      factStartDay = effStartDay;
      factEndDay = effEndDay;
      windowInfo = { mode: 'custom_range', startDay: effStartDay, endDay: effEndDay };
    } else if (hasExplicitDay) {
      const ms = dayRangeMs(anchorDay);
      scanStartMs = ms.startMs;
      scanEndMs = ms.endMs;
      factStartDay = anchorDay;
      factEndDay = anchorDay;
      windowInfo = { mode: 'explicit_day', startDay: anchorDay, endDay: anchorDay };
    } else if (latestCheckpoint) {
      scanStartMs = latestCheckpoint.cutoff_ms;
      scanEndMs = nowMs + 1;
      factStartDay = addDays(formatLocalDay(latestCheckpoint.cutoff_ms), -1);
      factEndDay = todayDay;
      windowInfo = {
        mode: 'since_checkpoint',
        checkpointId: latestCheckpoint.id,
        startIso: new Date(latestCheckpoint.cutoff_ms).toISOString(),
        endIso: new Date(nowMs).toISOString(),
      };
    } else {
      scanStartMs = nowMs - SLEEP_LOOKBACK_MS;
      scanEndMs = nowMs + 1;
      factStartDay = addDays(todayDay, -1);
      factEndDay = todayDay;
      windowInfo = {
        mode: 'rolling',
        startDay: todayDay,
        endDay: todayDay,
      };
    }

    if (ledger && ledgerUsable && !scopedFromLiveOnly) {
      try {
        let rawFacts = ledger.queryFactsByRange(factStartDay, factEndDay, {
          onlyReportable: true,
          includeRetracted: false,
          projectId: scopedProject?.id || null,
        });
        if (latestCheckpoint) {
          rawFacts = rawFacts.filter((f) => f.recorded_at >= latestCheckpoint.cutoff_ms);
        }
        confirmedFacts = rawFacts;

        storedPendingObs = ledger
          .listObservationsByTimeRange(scanStartMs, scanEndMs, { status: 'pending' })
          .map((o) => ({
            sourceId: o.source_id,
            adapter: o.adapter,
            objectKey: o.object_key,
            kind: o.kind,
            eventAt: o.event_at,
            eventDay: o.event_day,
            actor: o.actor || 'unknown',
            project_id: o.project_id,
            project_canonical_key: o.project_canonical_key || null,
            projectRoot: o.project_root || null,
            projectName: o.project_name || 'general',
            projectAlias: o.project_alias || null,
            label: o.label,
            detail: o.detail,
          }));
      } catch {
        ledgerUsable = false;
        ledgerGap = { source: 'Local Ledger', code: 'LEDGER_UNREADABLE' };
        confirmedFacts = [];
        storedPendingObs = [];
      }
    }
  } finally {
    ledger?.close();
  }

  // Step 2: Live read-only scan (zero writes to SQLite)
  const live = runScan
    ? collectReadOnlySources({
        cfg,
        startMs: scanStartMs,
        endMs: scanEndMs,
        nowMs,
        sourceFilter: sources,
        eventsFile,
        extraRepos: repos,
      })
    : { observations: [], gaps: [] };

  // Merge live observations + stored pending, deduplicating by sourceId::objectKey and honoring tombstones/ignores
  const mergedObsMap = new Map();
  let matchedLiveScopedProject = false;
  for (const obs of [...live.observations, ...storedPendingObs]) {
    const k = `${obs.sourceId}::${obs.objectKey}`;
    if (suppressedKeys.has(k)) continue;
    if (!matchesProjectScope(obs, scopedProject)) continue;
    if (scopedFromLiveOnly) matchedLiveScopedProject = true;
    const prev = mergedObsMap.get(k);
    if (!prev || (obs.eventAt || 0) >= (prev.eventAt || 0)) {
      mergedObsMap.set(k, obs);
    }
  }
  if (scopedFromLiveOnly && !matchedLiveScopedProject) {
    throw new Error(`Project not found: ${project}`);
  }
  const allObs = [...mergedObsMap.values()].sort((a, b) => a.eventAt - b.eventAt);

  // Step 3: Optional sleep-gap hint in rolling mode (separates overnight tail cleanly without discarding it)
  let activeObs = allObs;
  let previousSessionObs = [];
  if (windowInfo.mode === 'rolling') {
    const todayMs = dayRangeMs(todayDay);
    const activityTs = allObs.filter((o) => o.kind !== 'git.dirty').map((o) => o.eventAt);
    const gap = detectSleepGapBoundary(activityTs, nowMs);
    if (gap) {
      activeObs = allObs.filter((o) => o.eventAt >= gap.gapEndMs);
      const earlierGap = detectSleepGapBoundary(
        activityTs.filter((t) => t <= gap.gapStartMs),
        gap.gapStartMs
      );
      const prevStart = earlierGap ? earlierGap.gapEndMs : scanStartMs;
      previousSessionObs = allObs.filter((o) => o.eventAt >= prevStart && o.eventAt < gap.gapEndMs);
      const sessionStartDay = formatLocalDay(Math.min(gap.gapEndMs, todayMs.startMs));
      confirmedFacts = confirmedFacts.filter((f) => f.effective_day >= sessionStartDay);
      windowInfo = {
        mode: 'sleep_gap',
        startIso: new Date(gap.gapEndMs).toISOString(),
        endIso: new Date(nowMs).toISOString(),
        gapHours: gap.gapHours,
      };
    } else {
      activeObs = allObs.filter((o) => o.eventAt >= todayMs.startMs && o.eventAt < todayMs.endMs);
      confirmedFacts = confirmedFacts.filter((f) => f.effective_day === todayDay);
      windowInfo = { mode: 'calendar_day', startDay: todayDay, endDay: todayDay };
    }
  }

  // Step 4: Resolve safe public project subjects (preferring approved project_context > publicAlias > sanitized project name)
  const ledgerProjById = new Map();
  const ledgerProjByName = new Map();
  const ledgerProjByCanonical = new Map();
  for (const p of ledgerProjects) {
    ledgerProjById.set(p.id, p);
    if (p.canonical_key) ledgerProjByCanonical.set(p.canonical_key, p);
    if (p.name) ledgerProjByName.set(p.name.toLowerCase(), p);
  }

  const projectsOut = [];
  const projKeyToRef = new Map();
  let projSeq = 1;

  const getProjectRef = (item) => {
    const itemRoot = item.projectRoot || item.project_root || null;
    const itemCanonical = item.project_canonical_key || (itemRoot ? canonicalPathKey(itemRoot) : '');

    let matched = null;
    if (item.project_id && ledgerProjById.has(item.project_id)) {
      matched = ledgerProjById.get(item.project_id);
    } else if (itemCanonical && ledgerProjByCanonical.has(itemCanonical)) {
      matched = ledgerProjByCanonical.get(itemCanonical);
    } else if (!itemCanonical && item.projectName && ledgerProjByName.has(String(item.projectName).toLowerCase())) {
      matched = ledgerProjByName.get(String(item.projectName).toLowerCase());
    }

    const rawSubject =
      item.project_context_phrase ||
      matched?.active_context_phrase ||
      item.project_alias ||
      item.projectAlias ||
      matched?.public_alias ||
      (!isBotOrGenericProject(item.project_name || item.projectName)
        ? item.project_name || item.projectName
        : null);

    if (!rawSubject) return null;
    const safeSubject = cleanSafe(rawSubject, cfg.privacy, 100);
    if (!safeSubject) return null;

    const key = matched?.id || (itemCanonical ? `root:${itemCanonical}` : `name:${safeSubject.toLowerCase()}`);
    if (!projKeyToRef.has(key)) {
      const ref = `p${projSeq++}`;
      projKeyToRef.set(key, ref);
      projectsOut.push({
        id: ref,
        subject: safeSubject,
        approvedContext: Boolean(item.project_context_phrase || matched?.active_context_phrase),
      });
    }
    return projKeyToRef.get(key);
  };

  // Safe public projectScope label (never leaks internal codename slug when alias/context is defined)
  let safeProjectScope = null;
  if (scopedProject) {
    const ledgerMatch =
      (scopedProject.id && ledgerProjById.get(scopedProject.id)) ||
      (scopedProject.canonical_key && ledgerProjByCanonical.get(scopedProject.canonical_key)) ||
      null;
    const rawScopeSubject =
      ledgerMatch?.active_context_phrase ||
      scopedProject.public_alias ||
      ledgerMatch?.public_alias ||
      cleanSafe(scopedProject.name || scopedProject.slug || '', cfg.privacy, 100);
    safeProjectScope = cleanSafe(rawScopeSubject, cfg.privacy, 100) || null;
  }

  // Prioritize confirmed facts: rollbacks first, then newest effective day, then newest recorded_at
  const prioritizedFacts = [...confirmedFacts].sort((a, b) => {
    const rbA = a.stage === 'rolled_back' ? 0 : 1;
    const rbB = b.stage === 'rolled_back' ? 0 : 1;
    if (rbA !== rbB) return rbA - rbB;
    const dayCmp = String(b.effective_day || '').localeCompare(String(a.effective_day || ''));
    if (dayCmp !== 0) return dayCmp;
    return (b.recorded_at || 0) - (a.recorded_at || 0);
  });

  // Sort live observations by signal priority (deliverables & self commits first, newest within same tier)
  const prioritizedObs = [...activeObs].sort((a, b) => {
    const actorScoreA = a.actor === 'self' ? 0 : 1;
    const actorScoreB = b.actor === 'self' ? 0 : 1;
    if (actorScoreA !== actorScoreB) return actorScoreA - actorScoreB;
    const prioA = EVIDENCE_PRIORITY[a.kind] ?? 9;
    const prioB = EVIDENCE_PRIORITY[b.kind] ?? 9;
    if (prioA !== prioB) return prioA - prioB;
    return (b.eventAt || 0) - (a.eventAt || 0);
  });

  // Pack confirmed facts first, then live evidence under strict byte budget (never truncating qualifiers mid-sentence)
  const basePack = {
    v: 3,
    kind: 'draft_brief',
    period,
    window: windowInfo,
    audience: safeAudience,
    reader: safeReader,
    projectScope: safeProjectScope,
    projects: projectsOut,
    confirmedFacts: [],
    evidence: [],
    previousSessionCount: previousSessionObs.length,
    truncatedFactCount: 0,
    truncatedEvidenceCount: 0,
    gaps: [...live.gaps, ...(ledgerGap ? [ledgerGap] : [])],
  };

  // Ensure fixed envelope (including gaps) fits inside budget before packing entries
  if (Buffer.byteLength(JSON.stringify(basePack), 'utf8') + 1 > budget) {
    let droppedGaps = 0;
    while (basePack.gaps.length > 0 && Buffer.byteLength(JSON.stringify(basePack), 'utf8') + 1 > budget) {
      basePack.gaps.pop();
      droppedGaps++;
    }
    if (droppedGaps > 0) {
      const summaryGap = { source: `+${droppedGaps} sources`, code: 'TRUNCATED' };
      basePack.gaps.push(summaryGap);
      if (Buffer.byteLength(JSON.stringify(basePack), 'utf8') + 1 > budget) {
        basePack.gaps.pop();
      }
    }
    const fixedBytes = Buffer.byteLength(JSON.stringify(basePack), 'utf8') + 1;
    if (fixedBytes > budget) {
      throw new Error(`Brief envelope (${fixedBytes} bytes) exceeds --max-bytes (${budget}). Increase --max-bytes.`);
    }
  }

  // Never emit an older positive fact if a newer or rolled_back fact for the same work_item_id was dropped
  const droppedWorkItemIds = new Set();
  const keptFactWorkItemIds = [];

  let fSeq = 1;
  for (const f of prioritizedFacts) {
    if (f.work_item_id && droppedWorkItemIds.has(f.work_item_id)) {
      basePack.truncatedFactCount++;
      continue;
    }

    const prevProjectsLen = projectsOut.length;
    const prevProjSeq = projSeq;
    const prevKeys = new Set(projKeyToRef.keys());

    const entry = {
      id: `f${fSeq}`,
      projectRef: getProjectRef(f),
      day: f.effective_day,
      stage: f.stage,
      summary: cleanSafe(f.summary, cfg.privacy, 320),
      qualifier: f.qualifier ? cleanSafe(f.qualifier, cfg.privacy, 0) : null,
      nextStep: f.next_step ? cleanSafe(f.next_step, cfg.privacy, 200) : null,
      priorStage: f.prior_baseline ? f.prior_baseline.stage : null,
    };

    basePack.confirmedFacts.push(entry);
    if (Buffer.byteLength(JSON.stringify(basePack), 'utf8') + 1 > budget) {
      basePack.confirmedFacts.pop();
      if (projectsOut.length > prevProjectsLen) {
        projectsOut.length = prevProjectsLen;
        projSeq = prevProjSeq;
        for (const k of [...projKeyToRef.keys()]) {
          if (!prevKeys.has(k)) projKeyToRef.delete(k);
        }
      }
      if (f.work_item_id) droppedWorkItemIds.add(f.work_item_id);
      basePack.truncatedFactCount++;
      continue;
    }
    keptFactWorkItemIds.push(f.work_item_id || null);
    fSeq++;
  }

  let eSeq = 1;
  for (const obs of prioritizedObs) {
    const label = cleanSafe(obs.label, cfg.privacy, 180);
    if (!label) continue;

    const prevProjectsLen = projectsOut.length;
    const prevProjSeq = projSeq;
    const prevKeys = new Set(projKeyToRef.keys());

    const projectRef = getProjectRef(obs);
    const entry = {
      id: `e${eSeq}`,
      projectRef,
      source: obs.adapter,
      kind: obs.kind,
      actor: obs.actor || 'unknown',
      at: new Date(obs.eventAt).toISOString(),
      label,
      detail: obs.detail ? cleanSafe(obs.detail, cfg.privacy, 160) : null,
    };

    basePack.evidence.push(entry);
    // Reserve 1 byte for CLI trailing newline so compact stdout strictly fits within budget
    const serializedBytes = Buffer.byteLength(JSON.stringify(basePack), 'utf8') + 1;
    if (serializedBytes > budget) {
      basePack.evidence.pop();
      // Roll back any newly added project reference so orphaned projects never bloat output
      if (projectsOut.length > prevProjectsLen) {
        projectsOut.length = prevProjectsLen;
        projSeq = prevProjSeq;
        for (const k of [...projKeyToRef.keys()]) {
          if (!prevKeys.has(k)) projKeyToRef.delete(k);
        }
      }
      basePack.truncatedEvidenceCount++;
      continue;
    }
    eSeq++;
  }

  const pruneOrphanProjects = () => {
    const usedRefs = new Set();
    for (const f of basePack.confirmedFacts) {
      if (f.projectRef) usedRefs.add(f.projectRef);
    }
    for (const e of basePack.evidence) {
      if (e.projectRef) usedRefs.add(e.projectRef);
    }
    basePack.projects = basePack.projects.filter((p) => usedRefs.has(p.id));
  };

  // Re-verify final byte length in case truncated counts gained a digit (e.g. 9 -> 10)
  while (basePack.evidence.length > 0 && Buffer.byteLength(JSON.stringify(basePack), 'utf8') + 1 > budget) {
    basePack.evidence.pop();
    basePack.truncatedEvidenceCount++;
    pruneOrphanProjects();
  }
  while (basePack.confirmedFacts.length > 0 && Buffer.byteLength(JSON.stringify(basePack), 'utf8') + 1 > budget) {
    basePack.confirmedFacts.pop();
    const poppedWorkId = keptFactWorkItemIds.pop();
    basePack.truncatedFactCount++;
    // If popping a fact drops a work item's rollback/newer record, also drop older facts of that same work item
    if (poppedWorkId) {
      for (let idx = basePack.confirmedFacts.length - 1; idx >= 0; idx--) {
        if (keptFactWorkItemIds[idx] === poppedWorkId) {
          basePack.confirmedFacts.splice(idx, 1);
          keptFactWorkItemIds.splice(idx, 1);
          basePack.truncatedFactCount++;
        }
      }
    }
    pruneOrphanProjects();
  }
  pruneOrphanProjects();

  return basePack;
}
