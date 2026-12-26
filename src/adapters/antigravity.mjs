import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { classifySessionNoise, shouldHarvestCwd } from '../core/noise.mjs';
import { deriveProjectName, normalizeFsPath } from '../core/paths.mjs';
import { isPathExcluded, sanitizeTitle } from '../core/privacy.mjs';
import { formatLocalDay, isTimestampInRange, normalizeTimestampMs } from '../core/time.mjs';

export const id = 'antigravity';
export const label = 'Antigravity';

function parseWorkspaceUris(raw) {
  if (!raw || typeof raw !== 'string') return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.map((u) => normalizeFsPath(String(u))).filter(Boolean);
    }
  } catch {
    // Fallback if plain single URI string
    const single = normalizeFsPath(raw);
    if (single) return [single];
  }
  return [];
}

function readSummariesFromDb(dbPath) {
  if (!fs.existsSync(dbPath)) {
    return { status: 'missing', rows: [] };
  }
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const cols = new Set(db.prepare(`PRAGMA table_info("conversation_summaries")`).all().map((c) => c.name));
    if (!cols.has('conversation_id') || !cols.has('last_modified_time')) {
      return { status: 'unsupported', rows: [] };
    }

    const selectCols = [
      'conversation_id',
      cols.has('title') ? 'title' : `'' AS title`,
      cols.has('preview') ? 'preview' : `'' AS preview`,
      cols.has('step_count') ? 'step_count' : '0 AS step_count',
      'last_modified_time',
      cols.has('workspace_uris') ? 'workspace_uris' : `'' AS workspace_uris`,
      cols.has('status') ? 'status' : `'' AS status`,
      cols.has('nesting_depth') ? 'nesting_depth' : '0 AS nesting_depth',
      cols.has('parent_conversation_id') ? 'parent_conversation_id' : `'' AS parent_conversation_id`,
    ];

    const rows = db.prepare(`SELECT ${selectCols.join(', ')} FROM conversation_summaries`).all();
    return { status: 'ok', rows };
  } catch (err) {
    const isBusy = /locked|busy/i.test(err.message || '');
    return { status: isBusy ? 'busy' : 'error', rows: [], error: err.message };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}

export function scan({ startMs, endMs, config = {}, privacy = {}, projectAliases = {} }) {
  const home = os.homedir();
  const dbPaths = config.dbPaths
    ? config.dbPaths.map(normalizeFsPath)
    : [
        path.join(home, '.gemini', 'antigravity', 'conversation_summaries.db'),
        path.join(home, '.gemini', 'antigravity-cli', 'conversation_summaries.db'),
      ];

  const mergedById = new Map();
  let foundAny = false;
  let gapCode = null;

  for (const dbPath of dbPaths) {
    const res = readSummariesFromDb(dbPath);
    if (res.status === 'missing') continue;
    foundAny = true;
    if (res.status !== 'ok') {
      gapCode = res.status === 'busy' ? 'BUSY' : res.status === 'unsupported' ? 'UNSUPPORTED_SCHEMA' : 'ERROR';
      continue;
    }

    for (const row of res.rows) {
      const eventAt = normalizeTimestampMs(row.last_modified_time);
      if (!isTimestampInRange(eventAt, startMs, endMs)) continue;

      const existing = mergedById.get(row.conversation_id);
      if (!existing || eventAt > existing.eventAt || (!existing.title && row.title)) {
        mergedById.set(row.conversation_id, {
          ...row,
          eventAt,
        });
      }
    }
  }

  if (!foundAny) {
    return {
      sourceId: 'antigravity-local',
      adapter: id,
      label,
      status: 'skipped',
      gapCode: 'NOT_FOUND',
      observations: [],
      discoveredCwds: [],
    };
  }

  const observations = [];
  const discoveredCwds = new Set();
  const includeWorkers = Boolean(config.includeOrchestratedWorkers);
  let filteredWorkers = 0;

  for (const row of mergedById.values()) {
    // Skip nested subagents (their parent conversation already represents the task)
    if ((Number(row.nesting_depth) || 0) > 0 || row.parent_conversation_id) continue;

    const workspaces = parseWorkspaceUris(row.workspace_uris);
    const primaryCwd = workspaces[0] || '';
    if (primaryCwd && isPathExcluded(primaryCwd, privacy.excludePaths)) continue;

    const noise = classifySessionNoise({
      title: row.title,
      preview: row.preview,
      cwd: primaryCwd,
    });

    if (noise.kind === 'utility') continue;
    for (const ws of workspaces) {
      if (!isPathExcluded(ws, privacy.excludePaths) && shouldHarvestCwd(ws, noise.kind)) {
        discoveredCwds.add(ws);
      }
    }

    if (noise.kind === 'orchestrated_worker' && !includeWorkers) {
      filteredWorkers++;
      continue;
    }

    const rawTitle = row.title || row.preview || '';
    const title = sanitizeTitle(rawTitle, {
      maxLength: 140,
      redactPatterns: privacy.redactPatterns,
      redactPrivateIps: privacy.redactPrivateIps,
    });
    if (!title) continue;

    const projectName = primaryCwd ? deriveProjectName(primaryCwd) : 'general';
    observations.push({
      objectKey: `agy:conv:${row.conversation_id}`,
      generation: String(row.eventAt),
      kind: 'agent.session',
      eventAt: row.eventAt,
      eventDay: formatLocalDay(row.eventAt),
      actor: 'self',
      projectName,
      projectRoot: primaryCwd || null,
      projectAlias: projectAliases[primaryCwd] || projectAliases[projectName] || null,
      label: title,
      detail: `Antigravity 会话${row.step_count ? ` (${row.step_count} 步)` : ''}`,
      meta: {
        conversationId: row.conversation_id,
        stepCount: row.step_count || 0,
        status: row.status || null,
      },
      scope: 'private',
    });
  }

  return {
    sourceId: 'antigravity-local',
    adapter: id,
    label,
    status: gapCode ? 'partial' : 'ok',
    gapCode,
    filteredWorkers,
    observations,
    discoveredCwds: [...discoveredCwds],
  };
}
