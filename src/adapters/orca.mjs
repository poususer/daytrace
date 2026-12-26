import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { normalizeFsPath } from '../core/paths.mjs';
import { isPathExcluded, sanitizeText, sanitizeTitle } from '../core/privacy.mjs';
import { formatLocalDay, isTimestampInRange, normalizeTimestampMs } from '../core/time.mjs';

export const id = 'orca';
export const sourceId = 'orca-items-local';
export const label = 'Orca Items';

function defaultOrcaItemsDbPath() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    return path.join(appData, 'orca', 'bot-items.sqlite');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'orca', 'bot-items.sqlite');
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(home, '.config');
  return path.join(xdg, 'orca', 'bot-items.sqlite');
}

function inferProjectFromPrLinks(prRefs = []) {
  for (const ref of prRefs) {
    // Format: owner/repo#123
    const match = String(ref || '').match(/^[^/]+\/([^#]+)#\d+$/);
    if (match && match[1]) return match[1];
  }
  return null;
}

export function scan({ startMs, endMs, config = {}, privacy = {}, projectAliases = {} }) {
  const dbPath = config.dbPath ? normalizeFsPath(config.dbPath) : defaultOrcaItemsDbPath();

  if (!fs.existsSync(dbPath)) {
    return {
      sourceId: 'orca-items-local',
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
    const cols = new Set(db.prepare(`PRAGMA table_info("items")`).all().map((c) => c.name));
    if (!cols.has('uid') || !cols.has('title') || (!cols.has('updated_at') && !cols.has('created_at'))) {
      return {
        sourceId: 'orca-items-local',
        adapter: id,
        label,
        status: 'partial',
        gapCode: 'UNSUPPORTED_SCHEMA',
        observations: [],
        discoveredCwds: [],
      };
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
      .prepare(`SELECT ${selectCols.join(', ')} FROM items WHERE ${timeExpr} >= ? AND ${timeExpr} < ? ORDER BY ${timeExpr} ASC`)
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

    return {
      sourceId: 'orca-items-local',
      adapter: id,
      label,
      status: 'ok',
      gapCode: null,
      observations,
      discoveredCwds: [],
    };
  } catch (err) {
    const isBusy = /locked|busy/i.test(err.message || '');
    return {
      sourceId: 'orca-items-local',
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
