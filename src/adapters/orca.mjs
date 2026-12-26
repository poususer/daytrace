import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isAutomatedUtilityPath, isOrcaBotHome, shouldHarvestCwd } from '../core/noise.mjs';
import { deriveProjectName, normalizeFsPath } from '../core/paths.mjs';
import { isPathExcluded, sanitizeText, sanitizeTitle } from '../core/privacy.mjs';
import { formatLocalDay, isTimestampInRange, normalizeTimestampMs } from '../core/time.mjs';

export const id = 'orca';
export const sourceId = 'orca-items-local';
export const label = 'Orca';

const ORCA_HOUSEKEEPING_TITLE_RE = [
  /^Tidy (?:up )?(?:MEMORY\.md|memory)\b/i,
  /^(?:Bot|AI Assistant) First-Run Setup\b/i,
];

const ORCA_GENERIC_TITLE_RE = [
  /^Resume inherited active Run\b/i,
  /^Retry Request$/i,
  /^(?:Bot|AI Assistant) First-Run Setup\b/i,
];

const ORCA_WORKER_TITLE_RE = /^Initialize Orca worker task\b/i;

function defaultOrcaDataDir() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'orca');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'orca');
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(xdg, 'orca');
}

function parseSqliteUtcMs(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return normalizeTimestampMs(value);
  const str = String(value).trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(str)) {
    return normalizeTimestampMs(str.replace(' ', 'T') + 'Z');
  }
  return normalizeTimestampMs(str);
}

function inferProjectFromPrLinks(prRefs = []) {
  for (const ref of prRefs) {
    const match = String(ref || '').match(/^[^/]+\/([^#]+)#\d+$/);
    if (match && match[1]) return match[1];
  }
  return null;
}

function extractPathFromWorkspaceId(workspaceId) {
  if (!workspaceId || typeof workspaceId !== 'string') return '';
  const sepIdx = workspaceId.indexOf('::');
  if (sepIdx > 0) {
    return normalizeFsPath(workspaceId.slice(sepIdx + 2));
  }
  return '';
}

function loadBotNameMap(botsDir) {
  const map = new Map();
  if (!botsDir || !fs.existsSync(botsDir)) return map;
  let entries;
  try {
    entries = fs.readdirSync(botsDir, { withFileTypes: true });
  } catch {
    return map;
  }
  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const bj = path.join(botsDir, e.name, 'bot.json');
    if (!fs.existsSync(bj)) continue;
    try {
      const obj = JSON.parse(fs.readFileSync(bj, 'utf8'));
      if (obj?.name) map.set(e.name.toLowerCase(), String(obj.name));
    } catch {
      // ignore invalid bot.json
    }
  }
  return map;
}

function resolveBotLabel(launchDir, botNameMap) {
  if (!launchDir || !isOrcaBotHome(launchDir)) return null;
  const folder = path.basename(launchDir);
  if (!folder) return null;
  return botNameMap.get(folder.toLowerCase()) || folder;
}

function readOrchestrationIndex(orchDbPath, { startMs, endMs }) {
  const workerSessionIds = new Set();
  const coordTaskSummary = new Map();
  if (!orchDbPath || !fs.existsSync(orchDbPath)) {
    return { workerSessionIds, coordTaskSummary, gapCode: null };
  }

  let db;
  try {
    db = new DatabaseSync(orchDbPath, { readOnly: true });
    const tables = new Set(
      db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map((t) => t.name)
    );

    if (tables.has('dispatch_contexts')) {
      const cols = new Set(db.prepare(`PRAGMA table_info("dispatch_contexts")`).all().map((c) => c.name));
      if (cols.has('assignee_orca_session_id')) {
        for (const row of db
          .prepare(`SELECT assignee_orca_session_id FROM dispatch_contexts WHERE assignee_orca_session_id IS NOT NULL`)
          .all()) {
          if (row.assignee_orca_session_id) workerSessionIds.add(String(row.assignee_orca_session_id));
        }
      }
    }

    if (tables.has('runs') && tables.has('tasks')) {
      const runCols = new Set(db.prepare(`PRAGMA table_info("runs")`).all().map((c) => c.name));
      const taskCols = new Set(db.prepare(`PRAGMA table_info("tasks")`).all().map((c) => c.name));
      if (runCols.has('coordinator_orca_session_id') && taskCols.has('run_id') && taskCols.has('created_at')) {
        // Push UTC text date bounds into SQL (with a small cushion) so historical queries never miss rows outside recent N
        const startUtcText = new Date(startMs - 60000).toISOString().replace('T', ' ').slice(0, 19);
        const endUtcText = new Date(endMs + 60000).toISOString().replace('T', ' ').slice(0, 19);
        const titleExpr = taskCols.has('task_title') ? 't.task_title' : 'NULL AS task_title';
        const statusExpr = taskCols.has('status') ? 't.status' : 'NULL AS status';
        const rows = db
          .prepare(
            `SELECT r.coordinator_orca_session_id AS coord_sid,
                    ${titleExpr},
                    ${statusExpr},
                    t.created_at
             FROM runs r
             JOIN tasks t ON t.run_id = r.id
             WHERE r.coordinator_orca_session_id IS NOT NULL
               AND (typeof(t.created_at) != 'text' OR (t.created_at >= ? AND t.created_at <= ?))
             ORDER BY t.rowid DESC`
          )
          .all(startUtcText, endUtcText);

        for (const row of rows) {
          const ts = parseSqliteUtcMs(row.created_at);
          if (!isTimestampInRange(ts, startMs, endMs)) continue;
          const sid = String(row.coord_sid);
          const entry = coordTaskSummary.get(sid) || { count: 0, latestTitle: '', statuses: new Set() };
          entry.count++;
          if (row.status) entry.statuses.add(String(row.status));
          if (!entry.latestTitle && row.task_title) {
            entry.latestTitle = String(row.task_title).trim();
          }
          coordTaskSummary.set(sid, entry);
        }
      }
    }

    return { workerSessionIds, coordTaskSummary, gapCode: null };
  } catch (err) {
    const isBusy = /locked|busy/i.test(err.message || '');
    return { workerSessionIds, coordTaskSummary, gapCode: isBusy ? 'BUSY' : 'PARTIAL' };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function scanBotItems({ dbPath, startMs, endMs, config, privacy, projectAliases }) {
  if (!dbPath || !fs.existsSync(dbPath)) {
    return { found: false, gapCode: null, observations: [] };
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const cols = new Set(db.prepare(`PRAGMA table_info("items")`).all().map((c) => c.name));
    if (!cols.has('uid') || !cols.has('title') || (!cols.has('updated_at') && !cols.has('created_at'))) {
      return { found: true, gapCode: 'UNSUPPORTED_SCHEMA', observations: [] };
    }

    const hasLinksTable = Boolean(
      db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='item_links'`).get()
    );

    const selectCols = [
      'uid',
      cols.has('number') ? 'number' : 'NULL AS number',
      cols.has('title') ? 'title' : 'NULL AS title',
      cols.has('status') ? 'status' : 'NULL AS status',
      cols.has('close_note') ? 'close_note' : 'NULL AS close_note',
      cols.has('updated_at') ? 'updated_at' : 'NULL AS updated_at',
      cols.has('closed_at') ? 'closed_at' : 'NULL AS closed_at',
      cols.has('created_at') ? 'created_at' : 'NULL AS created_at',
    ];

    const timeExpr = cols.has('updated_at')
      ? 'COALESCE(updated_at, closed_at, created_at)'
      : 'COALESCE(closed_at, created_at)';

    const rows = db
      .prepare(
        `SELECT ${selectCols.join(', ')} FROM items WHERE ${timeExpr} >= ? AND ${timeExpr} < ? ORDER BY ${timeExpr} ASC`
      )
      .all(startMs, endMs);

    const linkStmt = hasLinksTable
      ? db.prepare(`SELECT kind, ref FROM item_links WHERE item_uid = ? AND kind IN ('pr', 'dispatch')`)
      : null;

    const observations = [];
    for (const row of rows) {
      const itemStatus = String(row.status || '').toLowerCase();
      if (itemStatus === 'cancelled' && !config.includeCancelled) continue;

      const eventAt = normalizeTimestampMs(row.updated_at ?? row.closed_at ?? row.created_at);
      if (!isTimestampInRange(eventAt, startMs, endMs)) continue;

      const title = sanitizeTitle(row.title || '', {
        maxLength: 160,
        redactPatterns: privacy.redactPatterns,
        redactPrivateIps: privacy.redactPrivateIps,
      });
      if (!title) continue;

      const prRefs = [];
      let dispatchCount = 0;
      if (linkStmt) {
        for (const link of linkStmt.all(row.uid)) {
          if (link.kind === 'pr' && link.ref) prRefs.push(String(link.ref));
          if (link.kind === 'dispatch') dispatchCount++;
        }
      }

      const inferredProject = inferProjectFromPrLinks(prRefs) || 'orca';
      if (isPathExcluded(inferredProject, privacy.excludePaths)) continue;

      const detailParts = [`Orca 事项${row.number ? ` #${row.number}` : ''} (${itemStatus || 'open'})`];
      if (prRefs.length > 0) detailParts.push(`PR: ${prRefs.slice(0, 3).join(', ')}`);
      if (dispatchCount > 0) detailParts.push(`${dispatchCount} 次子派单`);
      if (row.close_note) {
        const cleanClose = sanitizeText(row.close_note, {
          maxLength: 140,
          redactPatterns: privacy.redactPatterns,
          redactPrivateIps: privacy.redactPrivateIps,
        }).text;
        if (cleanClose) detailParts.push(`结单备注: ${cleanClose}`);
      }

      observations.push({
        objectKey: `orca:item:${row.uid}`,
        generation: `${eventAt}:${itemStatus}`,
        kind: 'orca.item',
        eventAt,
        eventDay: formatLocalDay(eventAt),
        actor: 'self',
        projectName: inferredProject,
        projectRoot: null,
        projectAlias: projectAliases[inferredProject] || null,
        label: title,
        detail: detailParts.join(' · '),
        meta: {
          itemUid: row.uid,
          number: row.number ?? null,
          status: itemStatus || null,
          prs: prRefs,
          dispatchCount,
        },
        scope: 'private',
      });
    }

    return { found: true, gapCode: null, observations };
  } catch (err) {
    const isBusy = /locked|busy/i.test(err.message || '');
    return { found: true, gapCode: isBusy ? 'BUSY' : 'ERROR', observations: [] };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

function scanOrcaSessions({
  sessionsDbPath,
  workerSessionIds,
  coordTaskSummary,
  botNameMap,
  startMs,
  endMs,
  config,
  privacy,
  projectAliases,
}) {
  if (!sessionsDbPath || !fs.existsSync(sessionsDbPath)) {
    return { found: false, gapCode: null, observations: [], discoveredCwds: [], filteredWorkers: 0 };
  }

  let db;
  try {
    db = new DatabaseSync(sessionsDbPath, { readOnly: true });
    const tables = new Set(
      db.prepare(`SELECT name FROM sqlite_master WHERE type='table'`).all().map((t) => t.name)
    );
    if (!tables.has('journal_chat_state') || !tables.has('agent_session_records')) {
      return { found: true, gapCode: 'UNSUPPORTED_SCHEMA', observations: [], discoveredCwds: [], filteredWorkers: 0 };
    }

    const jcsCols = new Set(db.prepare(`PRAGMA table_info("journal_chat_state")`).all().map((c) => c.name));
    const recCols = new Set(db.prepare(`PRAGMA table_info("agent_session_records")`).all().map((c) => c.name));
    if (
      !jcsCols.has('session_id') ||
      !jcsCols.has('last_activity_at') ||
      !recCols.has('session_id') ||
      !recCols.has('record_json')
    ) {
      return { found: true, gapCode: 'UNSUPPORTED_SCHEMA', observations: [], discoveredCwds: [], filteredWorkers: 0 };
    }

    const wsExpr = jcsCols.has('workspace_id') ? 'workspace_id' : 'NULL AS workspace_id';
    const activeRows = db
      .prepare(
        `SELECT session_id, ${wsExpr}, last_activity_at
         FROM journal_chat_state
         WHERE last_activity_at >= ? AND last_activity_at < ?
         ORDER BY last_activity_at ASC`
      )
      .all(startMs, endMs);

    const recStmt = db.prepare(`SELECT record_json FROM agent_session_records WHERE session_id = ?`);
    const observations = [];
    const discoveredCwds = new Set();
    const includeWorkers = Boolean(config.includeOrchestratedWorkers);
    let filteredWorkers = 0;

    for (const state of activeRows) {
      const sid = String(state.session_id || '');
      const eventAt = normalizeTimestampMs(state.last_activity_at);
      if (!sid || !isTimestampInRange(eventAt, startMs, endMs)) continue;

      const recRow = recStmt.get(sid);
      let rec = {};
      if (recRow?.record_json) {
        try {
          rec = JSON.parse(recRow.record_json);
        } catch {
          rec = {};
        }
      }

      const wsPath = extractPathFromWorkspaceId(state.workspace_id);
      const launchDir = normalizeFsPath(rec.launchDirectory || '');
      const candidateCwd = wsPath || launchDir;

      if (candidateCwd && isPathExcluded(candidateCwd, privacy.excludePaths)) continue;
      if (candidateCwd && !isAutomatedUtilityPath(candidateCwd) && shouldHarvestCwd(candidateCwd, 'user')) {
        discoveredCwds.add(candidateCwd);
      }

      const titleObj = rec.providerConversationTitle;
      const rawTitle = typeof titleObj === 'string' ? titleObj : titleObj?.title || '';
      const isWorker = workerSessionIds.has(sid) || ORCA_WORKER_TITLE_RE.test(rawTitle.trim());

      if (isWorker && !includeWorkers) {
        filteredWorkers++;
        continue;
      }

      const coordTasks = coordTaskSummary.get(sid) || null;
      const isHousekeeping = ORCA_HOUSEKEEPING_TITLE_RE.some((re) => re.test(rawTitle.trim()));
      if (isHousekeeping && !coordTasks) continue;

      const isGeneric = !rawTitle.trim() || ORCA_GENERIC_TITLE_RE.some((re) => re.test(rawTitle.trim()));
      if (isGeneric && !coordTasks) continue;

      const chosenRaw = isGeneric && coordTasks?.latestTitle ? coordTasks.latestTitle : rawTitle;
      const cleanTitle = sanitizeTitle(chosenRaw, {
        maxLength: 160,
        redactPatterns: privacy.redactPatterns,
        redactPrivateIps: privacy.redactPrivateIps,
      });
      if (!cleanTitle) continue;

      const botName = resolveBotLabel(launchDir, botNameMap);
      const projectName = wsPath
        ? deriveProjectName(wsPath)
        : botName
          ? `orca:${botName}`
          : launchDir && !isOrcaBotHome(launchDir)
            ? deriveProjectName(launchDir)
            : 'orca';
      const projectRoot = wsPath || (launchDir && !isOrcaBotHome(launchDir) ? launchDir : null);

      const detailParts = [botName ? `Orca Bot 对话 (${botName})` : 'Orca 对话'];
      if (rec.provider) detailParts.push(`引擎: ${rec.provider}`);
      if (coordTasks && coordTasks.count > 0) {
        detailParts.push(`今日编排 ${coordTasks.count} 个子任务`);
      }

      observations.push({
        objectKey: `orca:session:${sid}`,
        generation: `${eventAt}:${coordTasks?.count || 0}`,
        kind: 'orca.session',
        eventAt,
        eventDay: formatLocalDay(eventAt),
        actor: 'self',
        projectName,
        projectRoot,
        projectAlias: (projectRoot && projectAliases[projectRoot]) || projectAliases[projectName] || null,
        label: cleanTitle,
        detail: detailParts.join(' · '),
        meta: {
          sessionId: sid,
          provider: rec.provider || null,
          botName: botName || null,
          orchestratedTasks: coordTasks?.count || 0,
        },
        scope: 'private',
      });
    }

    return {
      found: true,
      gapCode: null,
      observations,
      discoveredCwds: [...discoveredCwds],
      filteredWorkers,
    };
  } catch (err) {
    const isBusy = /locked|busy/i.test(err.message || '');
    return {
      found: true,
      gapCode: isBusy ? 'BUSY' : 'PARTIAL',
      observations: [],
      discoveredCwds: [],
      filteredWorkers: 0,
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function scan({ startMs, endMs, config = {}, privacy = {}, projectAliases = {} }) {
  const dataDir = config.dataDir ? normalizeFsPath(config.dataDir) : defaultOrcaDataDir();
  const itemsDbPath = config.dbPath ? normalizeFsPath(config.dbPath) : path.join(dataDir, 'bot-items.sqlite');
  const sessionsDbPath = config.sessionsDbPath
    ? normalizeFsPath(config.sessionsDbPath)
    : path.join(dataDir, 'agent-session-domain.db');
  const orchDbPath = config.orchestrationDbPath
    ? normalizeFsPath(config.orchestrationDbPath)
    : path.join(dataDir, 'orchestration.db');
  const botsDir = config.botsDir
    ? normalizeFsPath(config.botsDir)
    : path.join(os.homedir(), '.orca', 'bots');

  const itemsRes = scanBotItems({
    dbPath: itemsDbPath,
    startMs,
    endMs,
    config,
    privacy,
    projectAliases,
  });

  const orchRes = readOrchestrationIndex(orchDbPath, { startMs, endMs });
  const botNameMap = loadBotNameMap(botsDir);

  const sessionsRes =
    config.includeSessions === false
      ? { found: false, gapCode: null, observations: [], discoveredCwds: [], filteredWorkers: 0 }
      : scanOrcaSessions({
          sessionsDbPath,
          workerSessionIds: orchRes.workerSessionIds,
          coordTaskSummary: orchRes.coordTaskSummary,
          botNameMap,
          startMs,
          endMs,
          config,
          privacy,
          projectAliases,
        });

  if (!itemsRes.found && !sessionsRes.found) {
    return {
      sourceId,
      adapter: id,
      label,
      status: 'skipped',
      gapCode: 'NOT_FOUND',
      filteredWorkers: 0,
      observations: [],
      discoveredCwds: [],
    };
  }

  const gapCode = itemsRes.gapCode || sessionsRes.gapCode || orchRes.gapCode || null;
  return {
    sourceId,
    adapter: id,
    label,
    status: gapCode ? 'partial' : 'ok',
    gapCode,
    filteredWorkers: sessionsRes.filteredWorkers || 0,
    observations: [...itemsRes.observations, ...sessionsRes.observations],
    discoveredCwds: sessionsRes.discoveredCwds || [],
  };
}
