import { AGENT_ADAPTERS, GIT_ADAPTER } from '../adapters/index.mjs';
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
import { dayRangeMs, formatLocalDay, monthRangeDays, rangeDaysMs, weekRangeDays } from './time.mjs';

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
  writeBookConfig(cfg, safeBook, dataRoot);

  const ledger = new Ledger(safeBook, dataRoot);
  ledger.close();

  return {
    bookId: safeBook,
    bookDir: getBookDir(safeBook, dataRoot),
    config: cfg,
  };
}

export function scanRange({
  bookId,
  dataRoot = getDataRoot(),
  startDay,
  endDay,
  nowMs = Date.now(),
} = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  const cfg = readBookConfig(resolvedBook, dataRoot);
  const sDay = startDay || formatLocalDay(nowMs);
  const eDay = endDay || sDay;
  const { startMs, endMs } = sDay === eDay ? dayRangeMs(sDay) : rangeDaysMs(sDay, eDay);

  const ledger = new Ledger(resolvedBook, dataRoot);
  try {
    const discoveredCwds = new Set();
    const sourceReports = [];

    // 1. Run agent adapters first so active CWDs can auto-discover Git repositories
    for (const adapter of AGENT_ADAPTERS) {
      const adapterCfg = cfg.adapters?.[adapter.id] || { enabled: true };
      if (adapterCfg.enabled === false) continue;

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

export function getDayView({
  bookId,
  dataRoot = getDataRoot(),
  day = formatLocalDay(),
  runScan = true,
  view = 'local',
  nowMs = Date.now(),
} = {}) {
  const safeView = String(view || 'local').trim().toLowerCase();
  if (safeView !== 'local' && safeView !== 'shareable') {
    throw new Error(`Invalid view "${view}". Expected "local" or "shareable".`);
  }

  const resolvedBook = resolveBookId(bookId, dataRoot);
  const cfg = readBookConfig(resolvedBook, dataRoot);
  const scanSummary =
    runScan && safeView === 'local'
      ? scanRange({ bookId: resolvedBook, dataRoot, startDay: day, endDay: day, nowMs })
      : null;

  const ledger = new Ledger(resolvedBook, dataRoot);
  try {
    if (safeView === 'shareable') {
      const reportableFacts = ledger.queryFactsByRange(day, day, {
        onlyReportable: true,
        includeRetracted: false,
      });
      const plan = prepareReportPlan({
        period: 'day',
        rangeStart: day,
        rangeEnd: day,
        audience: 'wechat',
        reader: 'general',
        facts: reportableFacts,
        privacy: cfg.privacy || {},
      });
      return {
        bookId: resolvedBook,
        day,
        view: 'shareable',
        pack: buildSanitizedModelPack({
          period: 'day',
          rangeStart: day,
          rangeEnd: day,
          audience: 'wechat',
          reader: 'general',
          packVersion: 2,
          facts: reportableFacts,
          privacy: cfg.privacy || {},
          plan,
        }),
      };
    }

    const observations = ledger.listObservationsByDay(day);
    const pending = observations.filter((o) => o.status === 'pending');
    const facts = ledger.queryFactsByRange(day, day, { onlyReportable: false, includeRetracted: false });
    const waitingWork = ledger.listWorkItems({ status: 'waiting' });
    const staleReports = ledger.listReports({ staleOnly: true, limit: 10 });

    // Group pending candidates by project for low-friction review, keeping projectId explicit
    const candidatesByProject = {};
    for (const obs of pending) {
      const pName = obs.project_alias || obs.project_name || 'general';
      if (!candidatesByProject[pName]) candidatesByProject[pName] = [];
      candidatesByProject[pName].push({
        id: obs.id,
        projectId: obs.project_id,
        adapter: obs.adapter,
        kind: obs.kind,
        label: obs.label,
        detail: obs.detail,
        eventAt: new Date(obs.event_at).toISOString(),
      });
    }

    const externalCheck = prepareReportPlan({
      period: 'day',
      rangeStart: day,
      rangeEnd: day,
      audience: 'wechat',
      reader: 'general',
      facts: facts.filter((f) => f.visibility === 'reportable'),
      privacy: cfg.privacy || {},
    }).authorCheckItems;

    return {
      bookId: resolvedBook,
      day,
      view: 'local',
      scan: scanSummary,
      pendingCount: pending.length,
      candidatesByProject,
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
} = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  const cfg = readBookConfig(resolvedBook, dataRoot);
  const cleanSummary = sanitizeText(summary, {
    maxLength: 400,
    redactPatterns: cfg.privacy?.redactPatterns,
    redactPrivateIps: false,
  }).text;
  if (!cleanSummary) throw new Error('Note summary cannot be empty.');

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
      stage,
      summary: cleanSummary,
      qualifier,
      nextStep,
      personalNote,
      visibility,
      sourceType: 'manual',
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
} = {}) {
  const resolvedBook = resolveBookId(bookId, dataRoot);
  const ledger = new Ledger(resolvedBook, dataRoot);
  try {
    return {
      bookId: resolvedBook,
      ...ledger.correctFact(factId, {
        summary,
        stage,
        qualifier,
        nextStep,
        personalNote,
        visibility,
        workStatus,
        retract,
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
  anchorDay = formatLocalDay(),
  startDay = null,
  endDay = null,
  audience = 'wechat',
  reader = 'general',
  project = null,
  format = 'text',
  packVersion = 1,
  save = true,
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

  const resolvedBook = resolveBookId(bookId, dataRoot);
  const cfg = readBookConfig(resolvedBook, dataRoot);

  let rangeStart = startDay;
  let rangeEnd = endDay;
  if (!rangeStart || !rangeEnd) {
    if (period === 'week') {
      const r = weekRangeDays(anchorDay, cfg.weekStart ?? 1);
      rangeStart = r.startDay;
      rangeEnd = r.endDay;
    } else if (period === 'month') {
      const r = monthRangeDays(anchorDay);
      rangeStart = r.startDay;
      rangeEnd = r.endDay;
    } else {
      rangeStart = anchorDay;
      rangeEnd = anchorDay;
    }
  }

  const ledger = new Ledger(resolvedBook, dataRoot);
  try {
    let scopedProject = null;
    if (project) {
      scopedProject = ledger.resolveProject(project);
    }

    const onlyReportable = safeAudience !== 'personal';
    const facts = ledger.queryFactsByRange(rangeStart, rangeEnd, {
      onlyReportable,
      includeRetracted: false,
      projectId: scopedProject ? scopedProject.id : null,
    });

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
      content,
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
