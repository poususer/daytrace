import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { classifySessionNoise, shouldHarvestCwd } from '../core/noise.mjs';
import { deriveProjectName, normalizeFsPath } from '../core/paths.mjs';
import { isPathExcluded, sanitizeTitle } from '../core/privacy.mjs';
import { formatLocalDay, isTimestampInRange, normalizeTimestampMs } from '../core/time.mjs';

export const id = 'workbuddy';
export const label = 'WorkBuddy';

function scanSingleInstall({ installId, installLabel, dbPath, startMs, endMs, config, privacy, projectAliases }) {
  if (!fs.existsSync(dbPath)) {
    return {
      sourceId: installId,
      adapter: id,
      label: installLabel,
      status: 'skipped',
      gapCode: 'NOT_FOUND',
      observations: [],
      discoveredCwds: [],
    };
  }

  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const cols = new Set(db.prepare(`PRAGMA table_info("sessions")`).all().map((c) => c.name));
    if (!cols.has('id') || (!cols.has('last_activity_at') && !cols.has('updated_at'))) {
      return {
        sourceId: installId,
        adapter: id,
        label: installLabel,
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
      cols.has('custom_title') ? 'custom_title' : 'NULL AS custom_title',
      cols.has('status') ? 'status' : 'NULL AS status',
      cols.has('last_activity_at') ? 'last_activity_at' : 'NULL AS last_activity_at',
      cols.has('updated_at') ? 'updated_at' : 'NULL AS updated_at',
      cols.has('deleted_at') ? 'deleted_at' : 'NULL AS deleted_at',
      cols.has('is_background_automation') ? 'is_background_automation' : '0 AS is_background_automation',
    ];

    const timeCol = cols.has('last_activity_at')
      ? 'COALESCE(last_activity_at, updated_at)'
      : 'updated_at';
    const deletedClause = cols.has('deleted_at') ? 'deleted_at IS NULL AND ' : '';

    const rows = db
      .prepare(`SELECT ${selectCols.join(', ')} FROM sessions WHERE ${deletedClause}${timeCol} >= ? AND ${timeCol} < ?`)
      .all(startMs, endMs);

    const observations = [];
    const discoveredCwds = new Set();
    const includeWorkers = Boolean(config.includeOrchestratedWorkers);
    let filteredWorkers = 0;

    for (const row of rows) {
      if (row.is_background_automation && !config.includeAutomations) continue;
      const eventAt = normalizeTimestampMs(row.last_activity_at ?? row.updated_at);
      if (!isTimestampInRange(eventAt, startMs, endMs)) continue;

      const cwd = normalizeFsPath(row.cwd || '');
      if (cwd && isPathExcluded(cwd, privacy.excludePaths)) continue;

      const rawLabel = row.custom_title || row.title || `${installLabel} 会话`;
      const noise = classifySessionNoise({ title: rawLabel, cwd });
      if (noise.kind === 'utility') continue;
      if (shouldHarvestCwd(cwd, noise.kind)) discoveredCwds.add(cwd);
      if (noise.kind === 'orchestrated_worker' && !includeWorkers) {
        filteredWorkers++;
        continue;
      }

      const title = sanitizeTitle(rawLabel, {
        maxLength: 140,
        redactPatterns: privacy.redactPatterns,
        redactPrivateIps: privacy.redactPrivateIps,
      });
      if (!title) continue;

      const projectName = cwd ? deriveProjectName(cwd) : 'general';
      observations.push({
        objectKey: `${installId}:session:${row.id}`,
        generation: String(eventAt),
        kind: 'agent.session',
        eventAt,
        eventDay: formatLocalDay(eventAt),
        actor: 'self',
        projectName,
        projectRoot: cwd || null,
        projectAlias: projectAliases[cwd] || projectAliases[projectName] || null,
        label: title,
        detail: `${installLabel} 会话${row.status ? ` (${row.status})` : ''}`,
        meta: {
          sessionId: row.id,
          install: installId,
          status: row.status || null,
        },
        scope: 'private',
      });
    }

    return {
      sourceId: installId,
      adapter: id,
      label: installLabel,
      status: 'ok',
      gapCode: null,
      filteredWorkers,
      observations,
      discoveredCwds: [...discoveredCwds],
    };
  } catch (err) {
    const isBusy = /locked|busy/i.test(err.message || '');
    return {
      sourceId: installId,
      adapter: id,
      label: installLabel,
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

export function scan({ startMs, endMs, config = {}, privacy = {}, projectAliases = {} }) {
  const home = os.homedir();
  const installs = config.installs || [
    { id: 'workbuddy-local', label: 'WorkBuddy', dbPath: path.join(home, '.workbuddy', 'workbuddy.db') },
    { id: 'workbuddy-ai-local', label: 'WorkBuddy AI', dbPath: path.join(home, '.workbuddy-ai', 'workbuddy.db') },
  ];

  const results = installs.map((inst) =>
    scanSingleInstall({
      installId: inst.id,
      installLabel: inst.label,
      dbPath: normalizeFsPath(inst.dbPath),
      startMs,
      endMs,
      config,
      privacy,
      projectAliases,
    })
  );

  return results;
}
