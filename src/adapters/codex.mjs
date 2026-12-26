import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { classifySessionNoise, shouldHarvestCwd } from '../core/noise.mjs';
import { deriveProjectName, normalizeFsPath } from '../core/paths.mjs';
import { isPathExcluded, sanitizeTitle } from '../core/privacy.mjs';
import { formatLocalDay, isTimestampInRange, normalizeTimestampMs } from '../core/time.mjs';

export const id = 'codex';
export const label = 'Codex';

function resolveProjectAlias(projectName, projectRoot, aliases = {}) {
  return aliases[projectRoot] || aliases[projectName] || null;
}

export function scan({ startMs, endMs, config = {}, privacy = {}, projectAliases = {} }) {
  const dbPath = config.dbPath
    ? normalizeFsPath(config.dbPath)
    : path.join(os.homedir(), '.codex', 'state_5.sqlite');

  if (!fs.existsSync(dbPath)) {
    return {
      sourceId: 'codex-local',
      adapter: id,
      label,
      status: 'skipped',
      gapCode: 'NOT_FOUND',
      observations: [],
      discoveredCwds: [],
    };
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const cols = new Set(
      db.prepare(`PRAGMA table_info("threads")`).all().map((c) => c.name)
    );
    if (!cols.has('id') || (!cols.has('updated_at_ms') && !cols.has('updated_at'))) {
      return {
        sourceId: 'codex-local',
        adapter: id,
        label,
        status: 'partial',
        gapCode: 'UNSUPPORTED_SCHEMA',
        observations: [],
        discoveredCwds: [],
      };
    }

    const selectCols = [
      'id',
      cols.has('cwd') ? 'cwd' : 'NULL AS cwd',
      cols.has('title') ? 'title' : 'NULL AS title',
      cols.has('preview') ? 'preview' : 'NULL AS preview',
      cols.has('git_branch') ? 'git_branch' : 'NULL AS git_branch',
      cols.has('originator') ? 'originator' : 'NULL AS originator',
      cols.has('updated_at_ms') ? 'updated_at_ms' : 'NULL AS updated_at_ms',
      cols.has('updated_at') ? 'updated_at' : 'NULL AS updated_at',
      cols.has('created_at_ms') ? 'created_at_ms' : 'NULL AS created_at_ms',
      cols.has('archived') ? 'archived' : '0 AS archived',
    ];

    const timeExpr = cols.has('updated_at_ms')
      ? 'updated_at_ms >= ? AND updated_at_ms < ?'
      : 'updated_at >= ? AND updated_at < ?';
    const qStart = cols.has('updated_at_ms') ? startMs : Math.floor(startMs / 1000);
    const qEnd = cols.has('updated_at_ms') ? endMs : Math.ceil(endMs / 1000);

    const rows = db
      .prepare(`SELECT ${selectCols.join(', ')} FROM threads WHERE ${timeExpr} ORDER BY 1 ASC`)
      .all(qStart, qEnd);

    const observations = [];
    const discoveredCwds = new Set();
    const includeWorkers = Boolean(config.includeOrchestratedWorkers);
    let filteredWorkers = 0;

    for (const row of rows) {
      if (row.archived && !config.includeArchived) continue;
      const eventAt = normalizeTimestampMs(row.updated_at_ms ?? row.updated_at);
      if (!isTimestampInRange(eventAt, startMs, endMs)) continue;

      const cwd = normalizeFsPath(row.cwd || '');
      if (cwd && isPathExcluded(cwd, privacy.excludePaths)) continue;

      const noise = classifySessionNoise({
        title: row.title,
        preview: row.preview,
        cwd,
        originator: row.originator,
      });

      if (noise.kind === 'utility') continue;
      if (shouldHarvestCwd(cwd, noise.kind)) {
        discoveredCwds.add(cwd);
      }

      if (noise.kind === 'orchestrated_worker' && !includeWorkers) {
        filteredWorkers++;
        continue;
      }

      const rawLabel = row.title || row.preview || 'Codex 会话';
      const title = sanitizeTitle(rawLabel, {
        maxLength: 140,
        redactPatterns: privacy.redactPatterns,
        redactPrivateIps: privacy.redactPrivateIps,
      });
      if (!title) continue;

      const projectName = cwd ? deriveProjectName(cwd) : 'general';
      observations.push({
        objectKey: `thread:${row.id}`,
        generation: String(eventAt),
        kind: 'agent.session',
        eventAt,
        eventDay: formatLocalDay(eventAt),
        actor: 'self',
        projectName,
        projectRoot: cwd || null,
        projectAlias: resolveProjectAlias(projectName, cwd, projectAliases),
        label: title,
        detail: row.git_branch ? `Codex 会话 (分支: ${row.git_branch})` : 'Codex 会话',
        meta: {
          threadId: row.id,
          gitBranch: row.git_branch || null,
          originator: row.originator || null,
        },
        scope: 'private',
      });
    }

    return {
      sourceId: 'codex-local',
      adapter: id,
      label,
      status: 'ok',
      gapCode: null,
      filteredWorkers,
      observations,
      discoveredCwds: [...discoveredCwds],
    };
  } catch (err) {
    const isBusy = /locked|busy/i.test(err.message || '');
    return {
      sourceId: 'codex-local',
      adapter: id,
      label,
      status: 'partial',
      gapCode: isBusy ? 'BUSY' : 'ERROR',
      error: err.message,
      observations: [],
      discoveredCwds: [],
    };
  } finally {
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
}
