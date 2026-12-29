import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AGENT_ADAPTERS, GIT_ADAPTER } from '../adapters/index.mjs';
import {
  listArchives as listArchivesCore,
  previewArchive as previewArchiveCore,
  setArchiveRoot as setArchiveRootCore,
  writeArchive as writeArchiveCore,
} from './archive.mjs';
import { buildDraftBrief as buildDraftBriefCore } from './brief.mjs';
import {
  buildCompanyBrief as buildCompanyBriefCore,
  checkTemplateFile,
  composeCompanyReport as composeCompanyReportCore,
  DaytraceError,
  importTemplateFile,
  listTemplates,
  previewCompanyCoverage as previewCompanyCoverageCore,
  setDefaultCompanyTemplate as setDefaultCompanyTemplateCore,
  updateCompanyRepoAllowlist as updateCompanyRepoAllowlistCore,
} from './company.mjs';
import {
  defaultBookConfig,
  Ledger,
  readBookConfig,
  readSettings,
  writeBookConfig,
  writeSettings,
} from './ledger.mjs';
import { getBookDir, getDataRoot, normalizeFsPath, sanitizeBookId } from './paths.mjs';
import { sanitizeText } from './privacy.mjs';
import {
  buildSanitizedModelPack,
  normalizeAudience,
  normalizeReader,
  prepareReportPlan,
  renderOfflineReport,
} from './reporter.mjs';
import {
  addDays,
  dayRangeMs,
  detectSleepGapBoundary,
  formatLocalDay,
  monthRangeDays,
  normalizeTimestampMs,
  rangeDaysMs,
  weekRangeDays,
} from './time.mjs';

export function resolveBookId(requestedBook, dataRoot = getDataRoot()) {
  if (requestedBook) return sanitizeBookId(requestedBook);
  const settings = readSettings(dataRoot);
  return sanitizeBookId(settings.defaultBook || 'work');
}

export function initBook({
  bookId = 'work',
  dataRoot = getDataRoot(),
  repos = [],
  excludePaths = [],
  authors = [],
  enableAdapters = [],
  setDefault = true,
} = {}) {
  const safeBook = sanitizeBookId(bookId);
  const settings = readSettings(dataRoot);
  if (!settings.books.includes(safeBook)) {
    settings.books.push(safeBook);
  }
  if (setDefault || !settings.defaultBook) {
    settings.defaultBook = safeBook;
  }
  writeSettings(settings, dataRoot);

  const cfg = readBookConfig(safeBook, dataRoot);
  if (repos.length > 0) {
    cfg.git.repos = [...new Set([...(cfg.git.repos || []), ...repos.map(normalizeFsPath)])];
  }
  if (excludePaths.length > 0) {
    cfg.privacy.excludePaths = [
      ...new Set([...(cfg.privacy.excludePaths || []), ...excludePaths.map(normalizeFsPath)]),
    ];
  }
  if (authors.length > 0) {
    cfg.git.authors = [...new Set([...(cfg.git.authors || []), ...authors])];
  }
  if (enableAdapters.length > 0) {
    const validIds = new Set(AGENT_ADAPTERS.map((a) => a.id));
    const normalized = enableAdapters.map((a) => String(a).trim().toLowerCase()).filter(Boolean);
    const targets = normalized.includes('all') ? ['git', ...validIds] : normalized;
    for (const id of targets) {
      if (id === 'git') {
        cfg.git.enabled = true;
        continue;
      }
      if (!validIds.has(id)) {
        throw new Error(`Unknown adapter "${id}". Available: git, ${[...validIds].join(', ')}`);
      }
      cfg.adapters[id] = { ...(cfg.adapters[id] || {}), enabled: true };
    }
  }
  writeBookConfig(cfg, safeBook, dataRoot);

  const ledger = new Ledger(safeBook, dataRoot);
  ledger.close();

  return {
    bookId: safeBook,
    bookDir: getBookDir(safeBook, dataRoot),
    config: cfg,
  };
}

function detectAdapterPresence(adapterId, adapterCfg = {}) {
  const home = os.homedir();
  const appData =
    process.platform === 'win32'
      ? process.env.APPDATA || path.join(home, 'AppData', 'Roaming')
      : process.platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support')
        : process.env.XDG_CONFIG_HOME || path.join(home, '.config');

  const checkAny = (candidates) => candidates.some((p) => p && fs.existsSync(normalizeFsPath(p)));

  switch (adapterId) {
    case 'orca': {
      const base = adapterCfg.dataDir || path.join(appData, 'orca');
      return checkAny([
        adapterCfg.dbPath,
        adapterCfg.sessionDbPath,
        adapterCfg.orchestrationDbPath,
        path.join(base, 'bot-items.sqlite'),
        path.join(base, 'agent-session-domain.db'),
      ]);
    }
    case 'codex':
      return checkAny([adapterCfg.dbPath, path.join(home, '.codex', 'state_5.sqlite')]);
    case 'workbuddy':
      return checkAny([
        ...(adapterCfg.dbPaths || []),
        ...((adapterCfg.installs || []).map((i) => i?.dbPath)),
        path.join(home, '.workbuddy', 'workbuddy.db'),
        path.join(home, '.workbuddy-ai', 'workbuddy.db'),
      ]);
    case 'antigravity':
      return checkAny([
        ...(adapterCfg.dbPaths || []),
        path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'),
        path.join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db'),
      ]);
    case 'dsh':
      return checkAny([
        adapterCfg.sessionsDir,
        adapterCfg.dshDir ? path.join(adapterCfg.dshDir, 'sessions') : null,
        path.join(home, '.dsh', 'sessions'),
      ]);
    case 'claude-code':
      return checkAny([adapterCfg.historyPath, path.join(home, '.claude', 'history.jsonl')]);
    default:
      return false;
  }
}

export function listAvailableSources({ bookId, dataRoot = getDataRoot() } = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  const cfg = readBookConfig(resolvedBook, dataRoot);
  const sources = [
    {
      id: 'git',
      label: GIT_ADAPTER.label,
      kind: 'core',
      enabled: cfg.git?.enabled !== false,
      detected: true,
      configuredRepos: (cfg.git?.repos || []).length,
    },
    ...AGENT_ADAPTERS.map((adapter) => {
      const adapterCfg = cfg.adapters?.[adapter.id] || { enabled: false };
      return {
        id: adapter.id,
        label: adapter.label,
        kind: 'optional-local',
        enabled: adapterCfg.enabled === true,
        detected: detectAdapterPresence(adapter.id, adapterCfg),
      };
    }),
  ];
  return {
    bookId: resolvedBook,
    sources,
  };
}

export function setSourceEnabled({ bookId, dataRoot = getDataRoot(), adapterId, enabled } = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  const cfg = readBookConfig(resolvedBook, dataRoot);
  const target = String(adapterId || '').trim().toLowerCase();
  const validIds = new Set(AGENT_ADAPTERS.map((a) => a.id));

  if (target === 'all') {
    cfg.git = { ...(cfg.git || {}), enabled: Boolean(enabled) };
    for (const id of validIds) {
      cfg.adapters[id] = { ...(cfg.adapters[id] || {}), enabled: Boolean(enabled) };
    }
  } else if (target === 'git') {
    cfg.git = { ...(cfg.git || {}), enabled: Boolean(enabled) };
  } else if (validIds.has(target)) {
    cfg.adapters[target] = { ...(cfg.adapters[target] || {}), enabled: Boolean(enabled) };
  } else {
    throw new Error(`Unknown source "${adapterId}". Available: git, ${[...validIds].join(', ')}, all`);
  }

  writeBookConfig(cfg, resolvedBook, dataRoot);
  return {
    bookId: resolvedBook,
    source: target,
    enabled: Boolean(enabled),
  };
}

export function buildDraftBrief(options = {}) {
  const dataRoot = options.dataRoot || getDataRoot();
  const resolvedBook = resolveBookId(options.bookId, dataRoot);
  return buildDraftBriefCore({
    ...options,
    bookId: resolvedBook,
    dataRoot,
  });
}

export function buildCompanyBrief(options = {}) {
  const dataRoot = options.dataRoot || getDataRoot();
  const resolvedBook = resolveBookId(options.bookId, dataRoot);
  return buildCompanyBriefCore({
    ...options,
    bookId: resolvedBook,
    dataRoot,
  }).brief;
}

export function composeCompanyReport(options = {}) {
  const dataRoot = options.dataRoot || getDataRoot();
  const resolvedBook = resolveBookId(options.bookId, dataRoot);
  return composeCompanyReportCore({
    ...options,
    bookId: resolvedBook,
    dataRoot,
  });
}

export function previewCompanyCoverage(options = {}) {
  const dataRoot = options.dataRoot || getDataRoot();
  const resolvedBook = resolveBookId(options.bookId, dataRoot);
  return previewCompanyCoverageCore({
    ...options,
    bookId: resolvedBook,
    dataRoot,
  });
}

export function allowCompanyRepo({ bookId, dataRoot = getDataRoot(), repoPath } = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  return updateCompanyRepoAllowlistCore({ bookId: resolvedBook, dataRoot, repoPath, action: 'allow' });
}

export function revokeCompanyRepo({ bookId, dataRoot = getDataRoot(), repoPath } = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  return updateCompanyRepoAllowlistCore({ bookId: resolvedBook, dataRoot, repoPath, action: 'revoke' });
}

export function setDefaultCompanyTemplate({ bookId, dataRoot = getDataRoot(), templateId } = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  return setDefaultCompanyTemplateCore({ bookId: resolvedBook, dataRoot, templateId });
}

export { checkTemplateFile, DaytraceError, importTemplateFile, listTemplates };

export function previewArchive(options = {}) {
  const dataRoot = options.dataRoot || getDataRoot();
  const resolvedBook = resolveBookId(options.bookId, dataRoot);
  return previewArchiveCore({
    ...options,
    bookId: resolvedBook,
    dataRoot,
  });
}

export function writeArchive(options = {}) {
  const dataRoot = options.dataRoot || getDataRoot();
  const resolvedBook = resolveBookId(options.bookId, dataRoot);
  return writeArchiveCore({
    ...options,
    bookId: resolvedBook,
    dataRoot,
  });
}

export function listArchives(options = {}) {
  const dataRoot = options.dataRoot || getDataRoot();
  const resolvedBook = resolveBookId(options.bookId, dataRoot);
  return listArchivesCore({
    ...options,
    bookId: resolvedBook,
    dataRoot,
  });
}

export function setArchiveRoot(options = {}) {
  const dataRoot = options.dataRoot || getDataRoot();
  const resolvedBook = resolveBookId(options.bookId, dataRoot);
  return setArchiveRootCore({
    ...options,
    bookId: resolvedBook,
    dataRoot,
  });
}

export function getSystemMode(dataRoot = getDataRoot()) {
  const settings = readSettings(dataRoot);
  return {
    mode: settings.safeMode ? 'safe' : 'normal',
    safeMode: Boolean(settings.safeMode),
  };
}

export function setSystemMode({ mode, dataRoot = getDataRoot() } = {}) {
  const safe = String(mode || '').trim().toLowerCase();
  if (safe !== 'safe' && safe !== 'normal') {
    throw new DaytraceError('INVALID_MODE', `Invalid mode "${mode}". Expected "safe" or "normal".`, 2);
  }
  const settings = readSettings(dataRoot);
  settings.safeMode = safe === 'safe';
  writeSettings(settings, dataRoot);
  return {
    mode: safe,
    safeMode: settings.safeMode,
  };
}

export function scanRange({
  bookId,
  dataRoot = getDataRoot(),
  startDay,
  endDay,
  startMs: explicitStartMs = null,
  endMs: explicitEndMs = null,
  nowMs = Date.now(),
} = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  const cfg = readBookConfig(resolvedBook, dataRoot);
  let startMs;
  let endMs;
  let sDay;
  let eDay;

  if (typeof explicitStartMs === 'number' && typeof explicitEndMs === 'number') {
    startMs = explicitStartMs;
    endMs = explicitEndMs;
    sDay = formatLocalDay(startMs);
    eDay = formatLocalDay(Math.max(startMs, endMs - 1));
  } else {
    sDay = startDay || formatLocalDay(nowMs);
    eDay = endDay || sDay;
    const r = sDay === eDay ? dayRangeMs(sDay) : rangeDaysMs(sDay, eDay);
    startMs = r.startMs;
    endMs = r.endMs;
  }

  const ledger = new Ledger(resolvedBook, dataRoot);
  try {
    const discoveredCwds = new Set();
    const sourceReports = [];

    // 1. Run agent adapters first so active CWDs can auto-discover Git repositories
    for (const adapter of AGENT_ADAPTERS) {
      const adapterCfg = cfg.adapters?.[adapter.id] || { enabled: false };
      if (adapterCfg.enabled !== true) continue;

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
        const ingest = ledger.ingestBatch({
          sourceId: res.sourceId,
          adapter: res.adapter,
          label: res.label,
          observations: res.observations,
          cursor: { lastStartMs: startMs, lastEndMs: endMs },
          status: res.status,
          gapCode: res.gapCode,
          retentionDays: cfg.retentionDays || 30,
        });
        sourceReports.push({
          sourceId: res.sourceId,
          adapter: res.adapter,
          label: res.label,
          status: res.status,
          gapCode: res.gapCode,
          fetched: (res.observations || []).length,
          filteredWorkers: res.filteredWorkers || 0,
          ...ingest,
        });
      }
    }

    // 2. Run Git adapter with configured repos + auto-discovered CWDs
    if (cfg.git?.enabled !== false) {
      let gitRes;
      try {
        gitRes = GIT_ADAPTER.scan({
          startMs,
          endMs,
          config: cfg.git || {},
          privacy: cfg.privacy || {},
          projectAliases: cfg.projectAliases || {},
          discoveredCwds: [...discoveredCwds],
          nowMs,
        });
      } catch (err) {
        gitRes = {
          sourceId: 'git-local',
          adapter: GIT_ADAPTER.id,
          label: GIT_ADAPTER.label,
          status: 'partial',
          gapCode: 'ERROR',
          error: err?.message || String(err),
          observations: [],
          discoveredCwds: [],
        };
      }
      const ingest = ledger.ingestBatch({
        sourceId: gitRes.sourceId,
        adapter: gitRes.adapter,
        label: gitRes.label,
        observations: gitRes.observations,
        cursor: { lastStartMs: startMs, lastEndMs: endMs },
        status: gitRes.status,
        gapCode: gitRes.gapCode,
        retentionDays: cfg.retentionDays || 30,
      });
      sourceReports.push({
        sourceId: gitRes.sourceId,
        adapter: gitRes.adapter,
        label: gitRes.label,
        status: gitRes.status,
        gapCode: gitRes.gapCode,
        fetched: (gitRes.observations || []).length,
        ...ingest,
      });
    }

    const pruned = ledger.pruneExpired(nowMs);
    return {
      bookId: resolvedBook,
      range: { startDay: sDay, endDay: eDay },
      sources: sourceReports,
      prunedObservations: pruned.prunedObservations,
    };
  } finally {
    ledger.close();
  }
}

function groupPendingCandidates(pendingList) {
  const candidatesByProject = {};
  for (const obs of pendingList) {
    const pName = obs.project_alias || obs.project_name || 'general';
    if (!candidatesByProject[pName]) candidatesByProject[pName] = [];
    candidatesByProject[pName].push({
      id: obs.id,
      projectId: obs.project_id,
      adapter: obs.adapter,
      kind: obs.kind,
      actor: obs.actor || 'unknown',
      label: obs.label,
      detail: obs.detail,
      eventAt: new Date(obs.event_at).toISOString(),
    });
  }
  return candidatesByProject;
}

const MAX_CHECKPOINT_AGE_MS = 48 * 3600 * 1000;
const SLEEP_LOOKBACK_MS = 36 * 3600 * 1000;

export function getDayView({
  bookId,
  dataRoot = getDataRoot(),
  day = null,
  runScan = true,
  view = 'local',
  nowMs = Date.now(),
} = {}) {
  const safeView = String(view || 'local').trim().toLowerCase();
  if (safeView !== 'local' && safeView !== 'shareable') {
    throw new Error(`Invalid view "${view}". Expected "local" or "shareable".`);
  }

  const resolvedBook = resolveBookId(bookId, dataRoot);
  if (safeView === 'shareable' && readSettings(dataRoot).safeMode) {
    throw new DaytraceError(
      'SAFE_MODE_ACTIVE',
      'Safe mode is active (mode safe). Shareable model views are paused; run "mode normal" to re-enable.',
      3
    );
  }
  const cfg = readBookConfig(resolvedBook, dataRoot);
  if (safeView === 'shareable' && (cfg.allowExternalExport === false || cfg.bookId === 'personal')) {
    throw new Error(
      `Refusing to export book "${cfg.bookId}" via "--view shareable" (book-level privacy guard).`
    );
  }
  const explicitDay = day ? String(day) : null;
  const resolvedDay = explicitDay || formatLocalDay(nowMs);

  // Peek latest valid daily checkpoint (<= nowMs) before scanning when in zero-config rolling mode
  let latestCheckpoint = null;
  if (!explicitDay) {
    const probeLedger = new Ledger(resolvedBook, dataRoot);
    try {
      const chk = probeLedger.getLatestCheckpoint('daily', nowMs);
      if (chk && nowMs - chk.cutoff_ms <= MAX_CHECKPOINT_AGE_MS) {
        latestCheckpoint = chk;
      }
    } finally {
      probeLedger.close();
    }
  }

  let scanSummary = null;
  if (runScan && safeView === 'local') {
    if (explicitDay) {
      scanSummary = scanRange({
        bookId: resolvedBook,
        dataRoot,
        startDay: explicitDay,
        endDay: explicitDay,
        nowMs,
      });
    } else if (latestCheckpoint) {
      scanSummary = scanRange({
        bookId: resolvedBook,
        dataRoot,
        startMs: latestCheckpoint.cutoff_ms,
        endMs: nowMs + 1,
        nowMs,
      });
    } else {
      scanSummary = scanRange({
        bookId: resolvedBook,
        dataRoot,
        startMs: nowMs - SLEEP_LOOKBACK_MS,
        endMs: nowMs + 1,
        nowMs,
      });
    }
  }

  const ledger = new Ledger(resolvedBook, dataRoot);
  try {
    if (safeView === 'shareable') {
      const reportableFacts = ledger.queryFactsByRange(resolvedDay, resolvedDay, {
        onlyReportable: true,
        includeRetracted: false,
      });
      const plan = prepareReportPlan({
        period: 'day',
        rangeStart: resolvedDay,
        rangeEnd: resolvedDay,
        audience: 'wechat',
        reader: 'general',
        facts: reportableFacts,
        privacy: cfg.privacy || {},
      });
      return {
        bookId: resolvedBook,
        day: resolvedDay,
        view: 'shareable',
        pack: buildSanitizedModelPack({
          period: 'day',
          rangeStart: resolvedDay,
          rangeEnd: resolvedDay,
          audience: 'wechat',
          reader: 'general',
          packVersion: 2,
          facts: reportableFacts,
          privacy: cfg.privacy || {},
          plan,
        }),
      };
    }

    let pending = [];
    let previousSessionPending = [];
    let factStartDay = resolvedDay;
    let factEndDay = resolvedDay;
    let windowInfo;

    const todayRange = dayRangeMs(resolvedDay);

    if (explicitDay) {
      const observations = ledger.listObservationsByDay(explicitDay);
      pending = observations.filter((o) => o.status === 'pending');
      windowInfo = {
        mode: 'explicit_day',
        startMs: todayRange.startMs,
        endMs: todayRange.endMs,
        startIso: new Date(todayRange.startMs).toISOString(),
        endIso: new Date(todayRange.endMs).toISOString(),
        label: `指定日期 ${explicitDay}`,
      };
    } else if (latestCheckpoint) {
      // Consistent half-open window [cutoff_ms, nowMs + 1) across scanRange, pending query, and window metadata
      pending = ledger.listObservationsByTimeRange(latestCheckpoint.cutoff_ms, nowMs + 1, { status: 'pending' });
      // Widen fact query by 1 day before cutoff day so back-confirmed facts recorded after cutoff are captured
      factStartDay = addDays(formatLocalDay(latestCheckpoint.cutoff_ms), -1);
      factEndDay = resolvedDay;
      windowInfo = {
        mode: 'since_checkpoint',
        checkpointId: latestCheckpoint.id,
        startMs: latestCheckpoint.cutoff_ms,
        endMs: nowMs,
        startIso: new Date(latestCheckpoint.cutoff_ms).toISOString(),
        endIso: new Date(nowMs).toISOString(),
        label: '自上次交稿以来',
      };
    } else {
      const lookbackStartMs = nowMs - SLEEP_LOOKBACK_MS;
      const recentObs = ledger.listObservationsByTimeRange(lookbackStartMs, nowMs + 1);
      // Exclude synthetic git.dirty scan timestamps when detecting natural sleep gaps
      const activityTimestamps = recentObs
        .filter((o) => o.kind !== 'git.dirty')
        .map((o) => o.event_at);
      const sleepGap = detectSleepGapBoundary(activityTimestamps, nowMs);

      if (sleepGap) {
        pending = recentObs.filter((o) => o.status === 'pending' && o.event_at >= sleepGap.gapEndMs);
        // Find the continuous previous session before the sleep gap (no artificial 00:00 or 12h truncation)
        const earlierTimestamps = activityTimestamps.filter((t) => t <= sleepGap.gapStartMs);
        const earlierGap = detectSleepGapBoundary(earlierTimestamps, sleepGap.gapStartMs);
        const prevSessionStartMs = earlierGap ? earlierGap.gapEndMs : lookbackStartMs;
        previousSessionPending = recentObs.filter(
          (o) => o.status === 'pending' && o.event_at >= prevSessionStartMs && o.event_at < sleepGap.gapEndMs
        );
        factStartDay = formatLocalDay(Math.min(sleepGap.gapEndMs, todayRange.startMs));
        factEndDay = resolvedDay;
        windowInfo = {
          mode: 'sleep_gap',
          startMs: sleepGap.gapEndMs,
          endMs: nowMs,
          startIso: new Date(sleepGap.gapEndMs).toISOString(),
          endIso: new Date(nowMs).toISOString(),
          gapStartIso: new Date(sleepGap.gapStartMs).toISOString(),
          previousSessionStartIso: new Date(prevSessionStartMs).toISOString(),
          gapHours: sleepGap.gapHours,
          tier: sleepGap.tier,
          label: `自动识别本轮开工（已隔开 ${sleepGap.gapHours} 小时静默空白）`,
        };
      } else {
        const observations = ledger.listObservationsByDay(resolvedDay);
        pending = observations.filter((o) => o.status === 'pending');
        windowInfo = {
          mode: 'calendar_day',
          startMs: todayRange.startMs,
          endMs: todayRange.endMs,
          startIso: new Date(todayRange.startMs).toISOString(),
          endIso: new Date(todayRange.endMs).toISOString(),
          label: `自然日 ${resolvedDay}`,
        };
      }
    }

    let facts = ledger.queryFactsByRange(factStartDay, factEndDay, {
      onlyReportable: false,
      includeRetracted: false,
    });
    if (latestCheckpoint && !explicitDay) {
      facts = facts.filter((f) => f.recorded_at >= latestCheckpoint.cutoff_ms);
    }

    const waitingWork = ledger.listWorkItems({ status: 'waiting' });
    const staleReports = ledger.listReports({ staleOnly: true, limit: 10 });
    const candidatesByProject = groupPendingCandidates(pending);
    const previousSessionCandidates = groupPendingCandidates(previousSessionPending);

    const externalCheck = prepareReportPlan({
      period: 'day',
      rangeStart: factStartDay,
      rangeEnd: factEndDay,
      audience: 'wechat',
      reader: 'general',
      facts: facts.filter((f) => f.visibility === 'reportable'),
      privacy: cfg.privacy || {},
    }).authorCheckItems;

    return {
      bookId: resolvedBook,
      day: resolvedDay,
      view: 'local',
      window: windowInfo,
      scan: scanSummary,
      pendingCount: pending.length,
      candidatesByProject,
      previousSessionCount: previousSessionPending.length,
      previousSessionCandidates,
      confirmedFacts: facts.map((f) => ({
        factId: f.fact_id,
        workItemId: f.work_item_id,
        projectId: f.project_id,
        project: f.project_context_phrase || f.project_alias || f.project_name || 'general',
        stage: f.stage,
        visibility: f.visibility,
        summary: f.summary,
        qualifier: f.qualifier,
        nextStep: f.next_step,
      })),
      authorCheckItems: externalCheck,
      waitingItems: waitingWork.map((w) => ({
        workId: w.id,
        projectId: w.project_id,
        project: w.project_alias || w.project_name || 'general',
        title: w.title,
      })),
      staleReports: staleReports.map((r) => ({
        reportId: r.id,
        period: r.period,
        rangeStart: r.range_start,
        rangeEnd: r.range_end,
        reason: r.stale_reason,
      })),
    };
  } finally {
    ledger.close();
  }
}

function formatAcceptanceQualifier({ scope, version, environment, extraQualifier = null }) {
  const s = String(scope || '').trim();
  const v = String(version || '').trim();
  const e = String(environment || '').trim();
  if (!s || !v || !e) {
    throw new DaytraceError(
      'INVALID_ACCEPTANCE',
      '--accept requires --scope, --version, and --environment to be non-empty.',
      2
    );
  }
  const base = `验收范围：${s}；版本：${v}；环境：${e}`;
  return extraQualifier ? `${base}；${String(extraQualifier).trim()}` : base;
}

export function addNote({
  bookId,
  dataRoot = getDataRoot(),
  day = formatLocalDay(),
  project = 'general',
  workItemId = null,
  workTitle,
  workStatus = 'active',
  stage = 'note',
  summary,
  qualifier = null,
  nextStep = null,
  personalNote = null,
  visibility = 'private',
  accept = false,
  acceptVersion = null,
  acceptEnvironment = null,
  acceptScope = null,
} = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  const cfg = readBookConfig(resolvedBook, dataRoot);
  if (accept && visibility !== 'reportable') {
    throw new DaytraceError('INVALID_ACCEPTANCE', '--accept requires --reportable visibility.', 2);
  }
  const cleanSummary = sanitizeText(summary, {
    maxLength: 400,
    redactPatterns: cfg.privacy?.redactPatterns,
    redactPrivateIps: false,
  }).text;
  if (!cleanSummary) throw new Error('Note summary cannot be empty.');

  const finalQualifier = accept
    ? formatAcceptanceQualifier({
        scope: acceptScope,
        version: acceptVersion,
        environment: acceptEnvironment,
        extraQualifier: qualifier,
      })
    : qualifier;
  const finalStage = accept ? 'verified' : stage;
  const finalSourceType = accept ? 'manual_accept_v1' : 'manual';

  const ledger = new Ledger(resolvedBook, dataRoot);
  try {
    let resolvedProjectId = null;
    if (project && project !== 'general') {
      try {
        resolvedProjectId = ledger.resolveProject(project).id;
      } catch (err) {
        // Allow creating a new named project when --work-id is not explicitly pinning an existing one;
        // if ambiguous, always rethrow.
        if (/Ambiguous project/i.test(err.message) || workItemId) throw err;
      }
    }

    const res = ledger.createFact({
      effectiveDay: day,
      projectId: resolvedProjectId,
      projectName: project,
      projectAlias: cfg.projectAliases?.[project] || null,
      workItemId: workItemId || null,
      strictWorkItemId: Boolean(workItemId),
      workTitle: workTitle || cleanSummary.slice(0, 60),
      workStatus,
      stage: finalStage,
      summary: cleanSummary,
      qualifier: finalQualifier,
      nextStep,
      personalNote,
      visibility,
      sourceType: finalSourceType,
    });
    return { bookId: resolvedBook, day, ...res };
  } finally {
    ledger.close();
  }
}

export function confirmCandidate({
  bookId,
  dataRoot = getDataRoot(),
  obsId,
  effectiveDay = undefined,
  summary,
  workItemId = null,
  workTitle,
  workStatus,
  stage,
  qualifier,
  nextStep,
  personalNote,
  visibility = 'reportable',
} = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  const ledger = new Ledger(resolvedBook, dataRoot);
  try {
    return {
      bookId: resolvedBook,
      ...ledger.confirmObservation(obsId, {
        effectiveDay,
        summary,
        workItemId: workItemId || undefined,
        workTitle,
        workStatus,
        stage,
        qualifier,
        nextStep,
        personalNote,
        visibility,
      }),
    };
  } finally {
    ledger.close();
  }
}

export function ignoreCandidate({ bookId, dataRoot = getDataRoot(), obsId, tombstone = false } = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  const ledger = new Ledger(resolvedBook, dataRoot);
  try {
    return { bookId: resolvedBook, ...ledger.ignoreObservation(obsId, { tombstone }) };
  } finally {
    ledger.close();
  }
}

export function correctExistingFact({
  bookId,
  dataRoot = getDataRoot(),
  factId,
  summary,
  stage,
  qualifier,
  nextStep,
  personalNote,
  visibility,
  workStatus,
  retract = false,
  accept = false,
  acceptVersion = null,
  acceptEnvironment = null,
  acceptScope = null,
} = {}) {
  if (accept && retract) {
    throw new DaytraceError('INVALID_ACCEPTANCE', 'Cannot combine --accept with --retract.', 2);
  }
  if (accept && visibility === 'private') {
    throw new DaytraceError('INVALID_ACCEPTANCE', '--accept cannot be combined with private visibility.', 2);
  }
  const finalQualifier = accept
    ? formatAcceptanceQualifier({
        scope: acceptScope,
        version: acceptVersion,
        environment: acceptEnvironment,
        extraQualifier: qualifier,
      })
    : qualifier;
  const resolvedBook = resolveBookId(bookId, dataRoot);
  const ledger = new Ledger(resolvedBook, dataRoot);
  try {
    return {
      bookId: resolvedBook,
      ...ledger.correctFact(factId, {
        summary,
        stage: accept ? 'verified' : stage,
        qualifier: finalQualifier,
        nextStep,
        personalNote,
        visibility: accept ? 'reportable' : visibility,
        workStatus,
        retract,
        sourceType: accept ? 'manual_accept_v1' : 'corrected',
      }),
    };
  } finally {
    ledger.close();
  }
}

export function generateReport({
  bookId,
  dataRoot = getDataRoot(),
  period = 'day',
  anchorDay = null,
  startDay = null,
  endDay = null,
  audience = 'wechat',
  reader = 'general',
  project = null,
  format = 'text',
  packVersion = 1,
  save = true,
  markSent = false,
  nowMs = Date.now(),
} = {}) {
  const safeAudience = normalizeAudience(audience);
  const safeReader = normalizeReader(reader);
  if (format === 'pack' && safeAudience === 'personal') {
    throw new Error(
      'Refusing to export "personal" audience as a model pack (privacy guard). Use offline "--format text" or "export" instead.'
    );
  }
  if (format !== 'text' && format !== 'pack') {
    throw new Error(`Invalid format "${format}". Expected "text" or "pack".`);
  }
  if (markSent && format === 'pack') {
    throw new Error('Cannot combine --mark-sent with --format pack. Polish and send first, then run "mark-sent".');
  }
  if (markSent && (period !== 'day' || safeAudience === 'personal')) {
    throw new Error('--mark-sent is only valid for external daily reports (period=day, audience=wechat|feishu).');
  }

  const todayDay = formatLocalDay(nowMs);
  const hasExplicitRange = Boolean(startDay || endDay);
  const hasExplicitDay = Boolean(anchorDay);
  if (markSent && (hasExplicitRange || (hasExplicitDay && anchorDay !== todayDay))) {
    throw new Error(
      `Cannot use --mark-sent with a historical or custom range (${startDay || anchorDay}). Run "mark-sent --at <ISO>" explicitly if backfilling.`
    );
  }

  const resolvedBook = resolveBookId(bookId, dataRoot);
  if (format === 'pack' && readSettings(dataRoot).safeMode) {
    throw new DaytraceError(
      'SAFE_MODE_ACTIVE',
      'Safe mode is active (mode safe). External model packs are paused; run "mode normal" to re-enable.',
      3
    );
  }
  const cfg = readBookConfig(resolvedBook, dataRoot);
  if (
    (cfg.allowExternalExport === false || cfg.bookId === 'personal') &&
    (format === 'pack' || safeAudience !== 'personal')
  ) {
    throw new Error(
      `Refusing to export book "${cfg.bookId}" for external audience/pack (book-level privacy guard). Use offline "--audience personal --format text" or "export" instead.`
    );
  }
  const resolvedAnchor = anchorDay || todayDay;

  let rangeStart = startDay;
  let rangeEnd = endDay;
  if (!rangeStart || !rangeEnd) {
    if (period === 'week') {
      const r = weekRangeDays(resolvedAnchor, cfg.weekStart ?? 1);
      rangeStart = r.startDay;
      rangeEnd = r.endDay;
    } else if (period === 'month') {
      const r = monthRangeDays(resolvedAnchor);
      rangeStart = r.startDay;
      rangeEnd = r.endDay;
    } else {
      rangeStart = resolvedAnchor;
      rangeEnd = resolvedAnchor;
    }
  }

  const ledger = new Ledger(resolvedBook, dataRoot);
  try {
    let scopedProject = null;
    if (project) {
      scopedProject = ledger.resolveProject(project);
    }

    const onlyReportable = safeAudience !== 'personal';

    // When generating a default daily external report (no explicit --day/--from/--to),
    // align with the active daily checkpoint watermark so post-checkpoint overtime from yesterday is included.
    let activeCheckpoint = null;
    let queryStartDay = rangeStart;
    if (period === 'day' && !hasExplicitDay && !hasExplicitRange && safeAudience !== 'personal') {
      const chk = ledger.getLatestCheckpoint('daily', nowMs);
      if (chk && nowMs - chk.cutoff_ms <= MAX_CHECKPOINT_AGE_MS) {
        activeCheckpoint = chk;
        const chkFloorDay = addDays(formatLocalDay(chk.cutoff_ms), -1);
        if (chkFloorDay < queryStartDay) {
          queryStartDay = chkFloorDay;
        }
      }
    }

    let facts = ledger.queryFactsByRange(queryStartDay, rangeEnd, {
      onlyReportable,
      includeRetracted: false,
      projectId: scopedProject ? scopedProject.id : null,
    });

    if (activeCheckpoint) {
      facts = facts.filter((f) => f.recorded_at >= activeCheckpoint.cutoff_ms);
    }

    const plan = prepareReportPlan({
      period,
      rangeStart,
      rangeEnd,
      audience: safeAudience,
      reader: safeReader,
      facts,
      privacy: cfg.privacy || {},
    });

    if (format === 'pack') {
      return {
        bookId: resolvedBook,
        reader: safeReader,
        projectScope: scopedProject ? scopedProject.slug : null,
        authorCheckItems: plan.authorCheckItems,
        pack: buildSanitizedModelPack({
          period,
          rangeStart,
          rangeEnd,
          audience: safeAudience,
          reader: safeReader,
          packVersion,
          facts,
          privacy: cfg.privacy || {},
          plan,
        }),
      };
    }

    const content = renderOfflineReport({
      period,
      rangeStart,
      rangeEnd,
      audience: safeAudience,
      reader: safeReader,
      facts,
      privacy: cfg.privacy || {},
      plan,
    });

    let savedReport = null;
    if (save && plan.publishableFacts.length > 0) {
      savedReport = ledger.saveReport({
        period,
        rangeStart,
        rangeEnd,
        audience: safeAudience,
        content,
        inputFactRevIds: plan.inputFactRevIds,
        meta: {
          reader: safeReader,
          scopedProjectId: scopedProject?.id || null,
          projectIds: plan.projectIds,
          workItemIds: plan.workItemIds,
        },
      });
    }

    let checkpoint = null;
    if (markSent) {
      checkpoint = ledger.recordCheckpoint({
        scope: 'daily',
        cutoffMs: nowMs,
        reportId: savedReport?.id || null,
        note: `report:${safeAudience}:${rangeStart}`,
      });
    }

    return {
      bookId: resolvedBook,
      period,
      rangeStart,
      rangeEnd,
      audience: safeAudience,
      reader: safeReader,
      projectScope: scopedProject ? scopedProject.slug : null,
      factCount: plan.publishableFacts.length,
      authorCheckItems: plan.authorCheckItems,
      reportId: savedReport?.id || null,
      checkpointId: checkpoint?.id || null,
      content,
    };
  } finally {
    ledger.close();
  }
}

export function markDailySent({
  bookId,
  dataRoot = getDataRoot(),
  at = null,
  reportId = null,
  note = null,
  nowMs = Date.now(),
} = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  const cutoffMs = at !== null && at !== undefined ? normalizeTimestampMs(at) : nowMs;
  if (!cutoffMs) {
    throw new Error(`Invalid timestamp for --at: "${at}"`);
  }
  if (cutoffMs > nowMs) {
    throw new Error(`Cannot record a daily checkpoint in the future (${new Date(cutoffMs).toISOString()}).`);
  }
  const ledger = new Ledger(resolvedBook, dataRoot);
  try {
    const chk = ledger.recordCheckpoint({
      scope: 'daily',
      cutoffMs,
      reportId,
      note,
    });
    return {
      bookId: resolvedBook,
      checkpointId: chk.id,
      cutoffMs: chk.cutoff_ms,
      cutoffIso: new Date(chk.cutoff_ms).toISOString(),
      reportId: chk.report_id,
      note: chk.note,
    };
  } finally {
    ledger.close();
  }
}

export function undoDailySent({ bookId, dataRoot = getDataRoot() } = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  const ledger = new Ledger(resolvedBook, dataRoot);
  try {
    const removed = ledger.undoLatestCheckpoint('daily');
    return {
      bookId: resolvedBook,
      undone: Boolean(removed),
      removed: removed
        ? {
            checkpointId: removed.id,
            cutoffMs: removed.cutoff_ms,
            cutoffIso: new Date(removed.cutoff_ms).toISOString(),
          }
        : null,
    };
  } finally {
    ledger.close();
  }
}

export function listDailyCheckpoints({ bookId, dataRoot = getDataRoot(), limit = 10 } = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  const ledger = new Ledger(resolvedBook, dataRoot);
  try {
    return {
      bookId: resolvedBook,
      checkpoints: ledger.listCheckpoints({ scope: 'daily', limit }).map((c) => ({
        checkpointId: c.id,
        cutoffMs: c.cutoff_ms,
        cutoffIso: new Date(c.cutoff_ms).toISOString(),
        reportId: c.report_id,
        note: c.note,
      })),
    };
  } finally {
    ledger.close();
  }
}

export function setProjectContext({
  bookId,
  dataRoot = getDataRoot(),
  project,
  phrase,
  validFrom = formatLocalDay(),
  sourceRevId = null,
} = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  const cfg = readBookConfig(resolvedBook, dataRoot);
  const cleanPhrase = sanitizeText(phrase, {
    maxLength: 100,
    redactPatterns: cfg.privacy?.redactPatterns,
    redactPrivateIps: true,
    stripPaths: true,
  }).text;
  if (!cleanPhrase) throw new Error('Project context phrase cannot be empty.');

  const ledger = new Ledger(resolvedBook, dataRoot);
  try {
    return {
      bookId: resolvedBook,
      ...ledger.setProjectContext({
        projectRef: project,
        phrase: cleanPhrase,
        validFrom,
        sourceRevId,
        allowEmpty: false,
      }),
    };
  } finally {
    ledger.close();
  }
}

export function disableProjectContext({
  bookId,
  dataRoot = getDataRoot(),
  project,
  validFrom = formatLocalDay(),
} = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  const ledger = new Ledger(resolvedBook, dataRoot);
  try {
    return {
      bookId: resolvedBook,
      ...ledger.setProjectContext({
        projectRef: project,
        phrase: '',
        validFrom,
        allowEmpty: true,
      }),
    };
  } finally {
    ledger.close();
  }
}

export function revokeProjectContext({ bookId, dataRoot = getDataRoot(), project } = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  const ledger = new Ledger(resolvedBook, dataRoot);
  try {
    return {
      bookId: resolvedBook,
      ...ledger.revokeProjectContext({ projectRef: project }),
    };
  } finally {
    ledger.close();
  }
}

export function listProjectContexts({ bookId, dataRoot = getDataRoot(), project = null, includeRevoked = false } = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  const ledger = new Ledger(resolvedBook, dataRoot);
  try {
    return {
      bookId: resolvedBook,
      contexts: ledger.listProjectContexts({ projectRef: project, includeRevoked }),
    };
  } finally {
    ledger.close();
  }
}

export function listProjects({ bookId, dataRoot = getDataRoot(), day = formatLocalDay() } = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  const ledger = new Ledger(resolvedBook, dataRoot);
  try {
    return {
      bookId: resolvedBook,
      projects: ledger.listProjects(day),
    };
  } finally {
    ledger.close();
  }
}

export function searchLedger({
  bookId,
  dataRoot = getDataRoot(),
  query,
  project = null,
  limit = 30,
  includeRetracted = false,
} = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  const ledger = new Ledger(resolvedBook, dataRoot);
  try {
    const rows = ledger.findFacts(query, { project, limit, includeRetracted });
    return {
      bookId: resolvedBook,
      query,
      count: rows.length,
      results: rows,
    };
  } finally {
    ledger.close();
  }
}

export function exportMarkdown({
  bookId,
  dataRoot = getDataRoot(),
  period = 'month',
  anchorDay = formatLocalDay(),
  startDay = null,
  endDay = null,
} = {}) {
  return generateReport({
    bookId,
    dataRoot,
    period,
    anchorDay,
    startDay,
    endDay,
    audience: 'personal',
    format: 'text',
    save: false,
  });
}

export function listBooks(dataRoot = getDataRoot()) {
  const settings = readSettings(dataRoot);
  return {
    dataRoot,
    defaultBook: settings.defaultBook || 'work',
    books: settings.books || [],
  };
}
