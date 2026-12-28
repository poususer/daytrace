import crypto from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import {
  canonicalPathKey,
  deriveProjectName,
  ensurePrivateDir,
  getBookConfigPath,
  getBookDir,
  getDataRoot,
  getLedgerPath,
  getSettingsPath,
  normalizeFsPath,
  sanitizeBookId,
} from './paths.mjs';
import { assertDayString, formatLocalDay } from './time.mjs';

export const SCHEMA_VERSION = 3;

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function defaultBookConfig(bookId = 'work') {
  const safeId = sanitizeBookId(bookId);
  return {
    version: 1,
    bookId: safeId,
    allowExternalExport: safeId !== 'personal',
    weekStart: 1,
    retentionDays: 30,
    git: {
      enabled: true,
      autoDiscoverFromAgents: true,
      includeDirtyStatus: true,
      authors: [],
      repos: [],
    },
    adapters: {
      orca: { enabled: false },
      codex: { enabled: false, includeOrchestratedWorkers: false },
      workbuddy: { enabled: false, includeOrchestratedWorkers: false },
      antigravity: { enabled: false, includeOrchestratedWorkers: false },
      dsh: { enabled: false, includeOrchestratedWorkers: false },
      'claude-code': { enabled: false, includeOrchestratedWorkers: false },
    },
    privacy: {
      excludePaths: [],
      redactPatterns: [],
      redactPrivateIps: true,
    },
    company: {
      repoAllowlist: [],
      defaultTemplate: 'standard-3part',
    },
    archive: {
      root: null,
    },
    projectAliases: {},
  };
}

export function readSettings(dataRoot = getDataRoot()) {
  const p = getSettingsPath(dataRoot);
  if (!fs.existsSync(p)) {
    return { version: 1, defaultBook: 'work', books: [], safeMode: false };
  }
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (err) {
    throw new Error(`Settings file "${p}" is unreadable or invalid JSON (failing closed): ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Settings file "${p}" must be a JSON object.`);
  }
  return {
    version: 1,
    defaultBook: 'work',
    books: [],
    safeMode: false,
    ...parsed,
  };
}

export function writeSettings(settings, dataRoot = getDataRoot()) {
  ensurePrivateDir(dataRoot);
  fs.writeFileSync(getSettingsPath(dataRoot), JSON.stringify(settings, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
}

export function readBookConfig(bookId = 'work', dataRoot = getDataRoot()) {
  const p = getBookConfigPath(bookId, dataRoot);
  const base = defaultBookConfig(bookId);
  if (!fs.existsSync(p)) return base;
  let user;
  try {
    user = JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch (err) {
    throw new Error(`Book config "${p}" is unreadable or invalid JSON (refusing to fall back to defaults for privacy safety): ${err.message}`);
  }
  if (!user || typeof user !== 'object' || Array.isArray(user)) {
    throw new Error(`Book config "${p}" must be a JSON object.`);
  }
  return {
    ...base,
    ...user,
    git: { ...base.git, ...(user.git || {}) },
    adapters: { ...base.adapters, ...(user.adapters || {}) },
    privacy: { ...base.privacy, ...(user.privacy || {}) },
    company: { ...base.company, ...(user.company || {}) },
    archive: { ...base.archive, ...(user.archive || {}) },
    projectAliases: { ...base.projectAliases, ...(user.projectAliases || {}) },
  };
}

export function writeBookConfig(config, bookId = 'work', dataRoot = getDataRoot()) {
  const dir = getBookDir(bookId, dataRoot);
  ensurePrivateDir(dir);
  fs.writeFileSync(getBookConfigPath(bookId, dataRoot), JSON.stringify(config, null, 2) + '\n', {
    encoding: 'utf8',
    mode: 0o600,
  });
}

export class Ledger {
  constructor(bookId = 'work', dataRoot = getDataRoot(), { readOnly = false } = {}) {
    this.bookId = sanitizeBookId(bookId);
    this.dataRoot = dataRoot;
    this.readOnly = Boolean(readOnly);
    this.bookDir = getBookDir(this.bookId, this.dataRoot);
    this.dbPath = getLedgerPath(this.bookId, this.dataRoot);
    if (this.readOnly) {
      let hasActiveWal = false;
      try {
        hasActiveWal = fs.statSync(`${this.dbPath}-wal`).size > 0;
      } catch {
        hasActiveWal = false;
      }
      const target = hasActiveWal ? this.dbPath : `${pathToFileURL(this.dbPath).href}?immutable=1`;
      this.db = new DatabaseSync(target, { readOnly: true });
    } else {
      ensurePrivateDir(this.bookDir);
      this.db = new DatabaseSync(this.dbPath);
      this.initSchema();
    }
  }

  hasTable(tableName) {
    const row = this.db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(tableName);
    return Boolean(row);
  }

  close() {
    this.db.close();
  }

  initSchema() {
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA foreign_keys = ON;
      PRAGMA busy_timeout = 3000;

      CREATE TABLE IF NOT EXISTS meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS projects (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        public_alias TEXT,
        root_path TEXT,
        canonical_key TEXT UNIQUE,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY,
        adapter TEXT NOT NULL,
        label TEXT NOT NULL,
        enabled INTEGER NOT NULL DEFAULT 1,
        cursor_json TEXT,
        last_scan_at INTEGER,
        last_status TEXT,
        last_gap_code TEXT
      );

      CREATE TABLE IF NOT EXISTS work_items (
        id TEXT PRIMARY KEY,
        project_id TEXT REFERENCES projects(id),
        title TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        rev INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS observations (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        adapter TEXT NOT NULL,
        object_key TEXT NOT NULL,
        generation TEXT NOT NULL,
        kind TEXT NOT NULL,
        event_at INTEGER NOT NULL,
        event_day TEXT NOT NULL,
        seen_at INTEGER NOT NULL,
        actor TEXT NOT NULL DEFAULT 'unknown',
        project_id TEXT REFERENCES projects(id),
        label TEXT NOT NULL,
        detail TEXT,
        meta_json TEXT,
        scope TEXT NOT NULL DEFAULT 'private',
        status TEXT NOT NULL DEFAULT 'pending',
        work_item_id TEXT REFERENCES work_items(id),
        expires_at INTEGER,
        UNIQUE(source_id, object_key, generation)
      );

      CREATE INDEX IF NOT EXISTS idx_obs_day ON observations(event_day, status);
      CREATE INDEX IF NOT EXISTS idx_obs_project ON observations(project_id, event_at);

      CREATE TABLE IF NOT EXISTS facts (
        id TEXT PRIMARY KEY,
        work_item_id TEXT REFERENCES work_items(id),
        project_id TEXT REFERENCES projects(id),
        effective_day TEXT NOT NULL,
        current_rev_id TEXT,
        visibility TEXT NOT NULL DEFAULT 'private',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_facts_day ON facts(effective_day);
      CREATE INDEX IF NOT EXISTS idx_facts_work ON facts(work_item_id, effective_day);

      CREATE TABLE IF NOT EXISTS fact_revisions (
        id TEXT PRIMARY KEY,
        fact_id TEXT NOT NULL REFERENCES facts(id) ON DELETE CASCADE,
        rev_no INTEGER NOT NULL,
        parent_rev_id TEXT,
        effective_day TEXT NOT NULL,
        recorded_at INTEGER NOT NULL,
        stage TEXT NOT NULL DEFAULT 'note',
        summary TEXT NOT NULL,
        qualifier TEXT,
        next_step TEXT,
        personal_note TEXT,
        source_type TEXT NOT NULL DEFAULT 'manual',
        evidence_obs_ids_json TEXT NOT NULL DEFAULT '[]',
        retracted INTEGER NOT NULL DEFAULT 0
      );

      CREATE INDEX IF NOT EXISTS idx_fact_rev_fact ON fact_revisions(fact_id, rev_no);

      CREATE TABLE IF NOT EXISTS project_context (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        phrase TEXT NOT NULL,
        valid_from TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        revoked_at INTEGER,
        source_rev_id TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_proj_ctx_lookup ON project_context(project_id, valid_from, created_at);

      CREATE TABLE IF NOT EXISTS reports (
        id TEXT PRIMARY KEY,
        period TEXT NOT NULL,
        range_start TEXT NOT NULL,
        range_end TEXT NOT NULL,
        audience TEXT NOT NULL,
        content TEXT NOT NULL,
        input_fact_rev_ids_json TEXT NOT NULL DEFAULT '[]',
        meta_json TEXT,
        stale INTEGER NOT NULL DEFAULT 0,
        stale_reason TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tombstones (
        source_id TEXT NOT NULL,
        object_key TEXT NOT NULL,
        deleted_at INTEGER NOT NULL,
        PRIMARY KEY (source_id, object_key)
      );

      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL DEFAULT 'daily',
        cutoff_ms INTEGER NOT NULL,
        report_id TEXT,
        note TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_checkpoints_scope ON checkpoints(scope, cutoff_ms DESC, created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_obs_event_at ON observations(event_at, status);
    `);

    // Incremental migration for v1 -> v2 ledgers
    const reportCols = new Set(
      this.db.prepare(`PRAGMA table_info("reports")`).all().map((c) => c.name)
    );
    if (!reportCols.has('meta_json')) {
      this.db.exec(`ALTER TABLE reports ADD COLUMN meta_json TEXT`);
    }

    const setMeta = this.db.prepare(`INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)`);
    setMeta.run('book_id', this.bookId);
    setMeta.run('created_at', String(Date.now()));
    this.db
      .prepare(`INSERT OR REPLACE INTO meta(key, value) VALUES ('schema_version', ?)`)
      .run(String(SCHEMA_VERSION));
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // Ignore rollback error
      }
      throw err;
    }
  }

  ensureProject({ name, rootPath, publicAlias } = {}) {
    const normalizedRoot = rootPath ? normalizeFsPath(rootPath) : null;
    const cKey = normalizedRoot ? canonicalPathKey(normalizedRoot) : null;

    if (cKey) {
      const existing = this.db.prepare(`SELECT * FROM projects WHERE canonical_key = ?`).get(cKey);
      if (existing) {
        if (publicAlias && existing.public_alias !== publicAlias) {
          this.db.prepare(`UPDATE projects SET public_alias = ? WHERE id = ?`).run(publicAlias, existing.id);
          existing.public_alias = publicAlias;
        }
        return existing;
      }
    }

    const displayName = (name || (normalizedRoot ? deriveProjectName(normalizedRoot) : 'general')).trim() || 'general';
    const baseSlug = displayName
      .toLowerCase()
      .replace(/[^a-z0-9\u4e00-\u9fa5_-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'project';

    if (!cKey) {
      const bySlug = this.db.prepare(`SELECT * FROM projects WHERE slug = ?`).get(baseSlug);
      if (bySlug) {
        if (publicAlias && bySlug.public_alias !== publicAlias) {
          this.db.prepare(`UPDATE projects SET public_alias = ? WHERE id = ?`).run(publicAlias, bySlug.id);
          bySlug.public_alias = publicAlias;
        }
        return bySlug;
      }
    }

    let slug = baseSlug;
    let suffix = 2;
    while (this.db.prepare(`SELECT 1 FROM projects WHERE slug = ?`).get(slug)) {
      slug = `${baseSlug}-${suffix++}`;
    }

    const id = newId('prj');
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO projects (id, slug, name, public_alias, root_path, canonical_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, slug, displayName, publicAlias || null, normalizedRoot, cKey, now);

    return this.db.prepare(`SELECT * FROM projects WHERE id = ?`).get(id);
  }

  resolveProject(ref) {
    const raw = String(ref || '').trim();
    if (!raw) throw new Error('Project reference cannot be empty.');

    const byId = this.db.prepare(`SELECT * FROM projects WHERE id = ?`).get(raw);
    if (byId) return byId;

    const exact = this.db
      .prepare(`SELECT * FROM projects WHERE slug = ? OR name = ? OR public_alias = ?`)
      .all(raw, raw, raw);
    if (exact.length === 1) return exact[0];
    if (exact.length > 1) {
      const choices = exact.map((p) => `${p.id} (${p.slug})`).join(', ');
      throw new Error(`Ambiguous project "${raw}", matched multiple projects: ${choices}. Use exact project id or slug.`);
    }

    const lower = raw.toLowerCase();
    const ci = this.db
      .prepare(
        `SELECT * FROM projects
         WHERE lower(slug) = ? OR lower(name) = ? OR lower(COALESCE(public_alias, '')) = ?`
      )
      .all(lower, lower, lower);
    if (ci.length === 1) return ci[0];
    if (ci.length > 1) {
      const choices = ci.map((p) => `${p.id} (${p.slug})`).join(', ');
      throw new Error(`Ambiguous project "${raw}", matched multiple projects: ${choices}. Use exact project id or slug.`);
    }

    throw new Error(`Project not found: "${raw}".`);
  }

  listProjects(day = formatLocalDay()) {
    const rows = this.db.prepare(`SELECT * FROM projects ORDER BY created_at ASC`).all();
    return rows.map((p) => {
      const ctx = this.getProjectContextForDay(p.id, day);
      return {
        ...p,
        active_context_id: ctx?.id || null,
        active_context_phrase: ctx?.phrase || null,
        active_context_valid_from: ctx?.validFrom || null,
      };
    });
  }

  getProjectContextForDay(projectId, day) {
    if (!projectId) return null;
    const row = this.db
      .prepare(
        `SELECT id, phrase, valid_from, created_at, source_rev_id
         FROM project_context
         WHERE project_id = ? AND revoked_at IS NULL AND valid_from <= ?
         ORDER BY valid_from DESC, created_at DESC, rowid DESC
         LIMIT 1`
      )
      .get(projectId, day);
    if (!row || !String(row.phrase || '').trim()) return null;
    return {
      id: row.id,
      phrase: row.phrase,
      validFrom: row.valid_from,
      sourceRevId: row.source_rev_id || null,
    };
  }

  markReportsStaleForProject(projectId, reason, { minRangeEnd = null } = {}) {
    const allReports = this.db.prepare(`SELECT id, range_end, meta_json FROM reports`).all();
    const markStmt = this.db.prepare(`UPDATE reports SET stale = 1, stale_reason = ? WHERE id = ?`);
    const affected = [];
    for (const rep of allReports) {
      if (minRangeEnd && rep.range_end < minRangeEnd) continue;
      let match = false;
      if (!rep.meta_json) {
        // Legacy v1 report without project dependency metadata -> conservatively mark stale
        match = true;
      } else {
        try {
          const meta = JSON.parse(rep.meta_json);
          if (Array.isArray(meta.projectIds) && meta.projectIds.includes(projectId)) {
            match = true;
          }
        } catch {
          match = true;
        }
      }
      if (match) {
        markStmt.run(reason, rep.id);
        affected.push(rep.id);
      }
    }
    return affected;
  }

  setProjectContext({ projectRef, phrase, validFrom = formatLocalDay(), sourceRevId = null, allowEmpty = false }) {
    assertDayString(validFrom);
    const trimmed = String(phrase ?? '').trim();
    if (!allowEmpty && !trimmed) {
      throw new Error('Context phrase cannot be empty. Use disable or revoke to stop using a phrase.');
    }
    return this.transaction(() => {
      const project = this.resolveProject(projectRef);
      const id = newId('ctx');
      const now = Date.now();
      this.db
        .prepare(
          `INSERT INTO project_context (id, project_id, phrase, valid_from, created_at, revoked_at, source_rev_id)
           VALUES (?, ?, ?, ?, ?, NULL, ?)`
        )
        .run(id, project.id, trimmed, validFrom, now, sourceRevId || null);

      const affectedReports = this.markReportsStaleForProject(
        project.id,
        trimmed ? `context_updated:${project.id}` : `context_disabled:${project.id}`,
        { minRangeEnd: validFrom }
      );

      return {
        contextId: id,
        projectId: project.id,
        projectSlug: project.slug,
        projectName: project.name,
        phrase: trimmed,
        validFrom,
        affectedReports,
      };
    });
  }

  revokeProjectContext({ projectRef }) {
    return this.transaction(() => {
      const project = this.resolveProject(projectRef);
      const now = Date.now();
      const res = this.db
        .prepare(`UPDATE project_context SET revoked_at = ? WHERE project_id = ? AND revoked_at IS NULL`)
        .run(now, project.id);

      const affectedReports = this.markReportsStaleForProject(
        project.id,
        `context_revoked:${project.id}`
      );

      return {
        projectId: project.id,
        projectSlug: project.slug,
        projectName: project.name,
        revokedCount: res.changes,
        affectedReports,
      };
    });
  }

  listProjectContexts({ projectRef = null, includeRevoked = false } = {}) {
    let projectFilter = null;
    if (projectRef) {
      projectFilter = this.resolveProject(projectRef).id;
    }
    const clauses = [];
    const params = [];
    if (projectFilter) {
      clauses.push('c.project_id = ?');
      params.push(projectFilter);
    }
    if (!includeRevoked) {
      clauses.push('c.revoked_at IS NULL');
    }
    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .prepare(
        `SELECT c.*, p.slug AS project_slug, p.name AS project_name, p.public_alias AS project_alias
         FROM project_context c
         JOIN projects p ON p.id = c.project_id
         ${whereSql}
         ORDER BY p.slug ASC, c.valid_from DESC, c.created_at DESC`
      )
      .all(...params);
  }

  getSource(sourceId) {
    return this.db.prepare(`SELECT * FROM sources WHERE id = ?`).get(sourceId) || null;
  }

  upsertSourceState({ id, adapter, label, cursor, status, gapCode = null }) {
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO sources (id, adapter, label, enabled, cursor_json, last_scan_at, last_status, last_gap_code)
         VALUES (?, ?, ?, 1, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           label = excluded.label,
           cursor_json = COALESCE(excluded.cursor_json, sources.cursor_json),
           last_scan_at = excluded.last_scan_at,
           last_status = excluded.last_status,
           last_gap_code = excluded.last_gap_code`
      )
      .run(id, adapter, label, cursor ? JSON.stringify(cursor) : null, now, status, gapCode);
  }

  ingestBatch({ sourceId, adapter, label, observations, cursor, status, gapCode, retentionDays = 30 }) {
    return this.transaction(() => {
      const now = Date.now();
      const expiresAt = now + retentionDays * 86400 * 1000;
      let inserted = 0;
      let skippedDuplicate = 0;
      let skippedTombstone = 0;

      const checkTomb = this.db.prepare(`SELECT 1 FROM tombstones WHERE source_id = ? AND object_key = ?`);
      const supersedeOldPending = this.db.prepare(
        `UPDATE observations
         SET status = 'superseded'
         WHERE source_id = ? AND object_key = ? AND generation != ? AND status = 'pending'`
      );
      const insertObs = this.db.prepare(
        `INSERT OR IGNORE INTO observations
          (id, source_id, adapter, object_key, generation, kind, event_at, event_day, seen_at,
           actor, project_id, label, detail, meta_json, scope, status, work_item_id, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?)`
      );

      for (const obs of observations || []) {
        if (checkTomb.get(sourceId, obs.objectKey)) {
          skippedTombstone++;
          continue;
        }

        const project = this.ensureProject({
          name: obs.projectName,
          rootPath: obs.projectRoot,
          publicAlias: obs.projectAlias,
        });

        const gen = obs.generation || 'v1';
        const res = insertObs.run(
          newId('obs'),
          sourceId,
          adapter,
          obs.objectKey,
          gen,
          obs.kind,
          obs.eventAt,
          obs.eventDay || formatLocalDay(obs.eventAt),
          now,
          obs.actor || 'unknown',
          project.id,
          obs.label,
          obs.detail || null,
          obs.meta ? JSON.stringify(obs.meta) : null,
          obs.scope || 'private',
          expiresAt
        );
        if (res.changes > 0) {
          inserted++;
          supersedeOldPending.run(sourceId, obs.objectKey, gen);
        } else {
          skippedDuplicate++;
        }
      }

      this.upsertSourceState({ id: sourceId, adapter, label, cursor, status, gapCode });
      return { inserted, skippedDuplicate, skippedTombstone };
    });
  }

  listObservationsByDay(day, { status = null } = {}) {
    const sql = status
      ? `SELECT o.*, p.name AS project_name, p.public_alias AS project_alias, p.slug AS project_slug
         FROM observations o
         LEFT JOIN projects p ON p.id = o.project_id
         WHERE o.event_day = ? AND o.status = ?
         ORDER BY o.event_at ASC, o.id ASC`
      : `SELECT o.*, p.name AS project_name, p.public_alias AS project_alias, p.slug AS project_slug
         FROM observations o
         LEFT JOIN projects p ON p.id = o.project_id
         WHERE o.event_day = ? AND o.status NOT IN ('expired', 'superseded')
         ORDER BY o.event_at ASC, o.id ASC`;
    return status ? this.db.prepare(sql).all(day, status) : this.db.prepare(sql).all(day);
  }

  listObservationsByTimeRange(startMs, endMs, { status = null } = {}) {
    const sql = status
      ? `SELECT o.*, p.name AS project_name, p.public_alias AS project_alias, p.slug AS project_slug, p.root_path AS project_root, p.canonical_key AS project_canonical_key
         FROM observations o
         LEFT JOIN projects p ON p.id = o.project_id
         WHERE o.event_at >= ? AND o.event_at < ? AND o.status = ?
         ORDER BY o.event_at ASC, o.id ASC`
      : `SELECT o.*, p.name AS project_name, p.public_alias AS project_alias, p.slug AS project_slug, p.root_path AS project_root, p.canonical_key AS project_canonical_key
         FROM observations o
         LEFT JOIN projects p ON p.id = o.project_id
         WHERE o.event_at >= ? AND o.event_at < ? AND o.status NOT IN ('expired', 'superseded')
         ORDER BY o.event_at ASC, o.id ASC`;
    return status ? this.db.prepare(sql).all(startMs, endMs, status) : this.db.prepare(sql).all(startMs, endMs);
  }

  recordCheckpoint({ scope = 'daily', cutoffMs = Date.now(), reportId = null, note = null } = {}) {
    const id = newId('chk');
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO checkpoints (id, scope, cutoff_ms, report_id, note, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`
      )
      .run(id, scope, Math.round(cutoffMs), reportId || null, note || null, now);
    return this.db.prepare(`SELECT * FROM checkpoints WHERE id = ?`).get(id);
  }

  getLatestCheckpoint(scope = 'daily', maxCutoffMs = null) {
    if (!this.hasTable('checkpoints')) return null;
    if (typeof maxCutoffMs === 'number' && Number.isFinite(maxCutoffMs)) {
      return (
        this.db
          .prepare(
            `SELECT * FROM checkpoints
             WHERE scope = ? AND cutoff_ms <= ?
             ORDER BY cutoff_ms DESC, created_at DESC, rowid DESC
             LIMIT 1`
          )
          .get(scope, Math.round(maxCutoffMs)) || null
      );
    }
    return (
      this.db
        .prepare(
          `SELECT * FROM checkpoints
           WHERE scope = ?
           ORDER BY cutoff_ms DESC, created_at DESC, rowid DESC
           LIMIT 1`
        )
        .get(scope) || null
    );
  }

  undoLatestCheckpoint(scope = 'daily') {
    return this.transaction(() => {
      const latest =
        this.db
          .prepare(
            `SELECT * FROM checkpoints
             WHERE scope = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1`
          )
          .get(scope) || null;
      if (!latest) return null;
      this.db.prepare(`DELETE FROM checkpoints WHERE id = ?`).run(latest.id);
      return latest;
    });
  }

  listCheckpoints({ scope = 'daily', limit = 10 } = {}) {
    return this.db
      .prepare(
        `SELECT * FROM checkpoints
         WHERE scope = ?
         ORDER BY cutoff_ms DESC, created_at DESC, rowid DESC
         LIMIT ?`
      )
      .all(scope, limit);
  }

  ensureWorkItem({ id, projectId, title, status = 'active', strictId = false }) {
    const now = Date.now();
    if (id) {
      const existing = this.db.prepare(`SELECT * FROM work_items WHERE id = ?`).get(id);
      if (!existing) {
        if (strictId) {
          throw new Error(`Work item not found: "${id}".`);
        }
      } else {
        if (strictId && (existing.project_id || null) !== (projectId || null)) {
          throw new Error(
            `Work item "${id}" belongs to project "${existing.project_id}", not "${projectId}". Refusing cross-project bind.`
          );
        }
        if (status && status !== existing.status) {
          this.db
            .prepare(`UPDATE work_items SET status = ?, rev = rev + 1, updated_at = ? WHERE id = ?`)
            .run(status, now, existing.id);
          return this.db.prepare(`SELECT * FROM work_items WHERE id = ?`).get(existing.id);
        }
        return existing;
      }
    }

    const byTitle = this.db
      .prepare(`SELECT * FROM work_items WHERE COALESCE(project_id, '') = COALESCE(?, '') AND title = ? LIMIT 1`)
      .get(projectId || null, title);
    if (byTitle) {
      if (status && status !== byTitle.status) {
        this.db
          .prepare(`UPDATE work_items SET status = ?, rev = rev + 1, updated_at = ? WHERE id = ?`)
          .run(status, now, byTitle.id);
        return this.db.prepare(`SELECT * FROM work_items WHERE id = ?`).get(byTitle.id);
      }
      return byTitle;
    }

    const workId = newId('wrk');
    this.db
      .prepare(
        `INSERT INTO work_items (id, project_id, title, status, rev, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, ?, ?)`
      )
      .run(workId, projectId || null, title, status, now, now);
    return this.db.prepare(`SELECT * FROM work_items WHERE id = ?`).get(workId);
  }

  createFact({
    effectiveDay,
    projectName,
    projectRoot,
    projectAlias,
    projectId = null,
    workItemId,
    strictWorkItemId = false,
    workTitle,
    workStatus = 'active',
    stage = 'note',
    summary,
    qualifier = null,
    nextStep = null,
    personalNote = null,
    visibility = 'private',
    sourceType = 'manual',
    evidenceObsIds = [],
  }) {
    return this.transaction(() => {
      const now = Date.now();
      const project = projectId
        ? this.db.prepare(`SELECT * FROM projects WHERE id = ?`).get(projectId)
        : this.ensureProject({
            name: projectName || 'general',
            rootPath: projectRoot,
            publicAlias: projectAlias,
          });
      if (!project) {
        throw new Error(`Project not found: "${projectId}".`);
      }
      const workItem = this.ensureWorkItem({
        id: workItemId,
        projectId: project.id,
        title: workTitle || summary.slice(0, 60),
        status: workStatus,
        strictId: strictWorkItemId,
      });

      const factId = newId('fct');
      const revId = newId('rev');

      this.db
        .prepare(
          `INSERT INTO facts (id, work_item_id, project_id, effective_day, current_rev_id, visibility, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(factId, workItem.id, project.id, effectiveDay, revId, visibility, now, now);

      this.db
        .prepare(
          `INSERT INTO fact_revisions
            (id, fact_id, rev_no, parent_rev_id, effective_day, recorded_at, stage, summary, qualifier, next_step, personal_note, source_type, evidence_obs_ids_json, retracted)
           VALUES (?, ?, 1, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`
        )
        .run(
          revId,
          factId,
          effectiveDay,
          now,
          stage,
          summary,
          qualifier,
          nextStep,
          personalNote,
          sourceType,
          JSON.stringify(evidenceObsIds)
        );

      if (evidenceObsIds.length > 0) {
        const markObs = this.db.prepare(
          `UPDATE observations SET status = 'confirmed', work_item_id = ?, expires_at = NULL WHERE id = ?`
        );
        for (const obsId of evidenceObsIds) {
          markObs.run(workItem.id, obsId);
        }
      }

      // Mark any existing reports whose date window includes this effectiveDay as having new late facts
      this.db
        .prepare(
          `UPDATE reports
           SET stale = 1, stale_reason = COALESCE(stale_reason, 'late_fact_added')
           WHERE range_start <= ? AND range_end >= ?`
        )
        .run(effectiveDay, effectiveDay);

      // Also mark later reports that reference this workItem as stale if a late prior baseline fact was added
      const laterReports = this.db
        .prepare(`SELECT id, meta_json FROM reports WHERE range_start > ?`)
        .all(effectiveDay);
      const markLateBaseline = this.db.prepare(
        `UPDATE reports SET stale = 1, stale_reason = COALESCE(stale_reason, 'late_baseline_added') WHERE id = ?`
      );
      for (const rep of laterReports) {
        if (!rep.meta_json) continue;
        try {
          const meta = JSON.parse(rep.meta_json);
          if (Array.isArray(meta.workItemIds) && meta.workItemIds.includes(workItem.id)) {
            markLateBaseline.run(rep.id);
          }
        } catch {
          // ignore malformed meta
        }
      }

      return {
        factId,
        revId,
        workItemId: workItem.id,
        projectId: project.id,
      };
    });
  }

  getSuppressedKeys({ includeConfirmed = false } = {}) {
    const keys = new Set();
    if (this.hasTable('tombstones')) {
      for (const row of this.db.prepare(`SELECT source_id, object_key FROM tombstones`).all()) {
        keys.add(`${row.source_id}::${row.object_key}`);
      }
    }
    if (this.hasTable('observations')) {
      const sql = includeConfirmed
        ? `SELECT source_id, object_key FROM observations WHERE status IN ('ignored', 'confirmed')`
        : `SELECT source_id, object_key FROM observations WHERE status = 'ignored'`;
      for (const row of this.db.prepare(sql).all()) {
        keys.add(`${row.source_id}::${row.object_key}`);
      }
    }
    return keys;
  }

  confirmObservation(obsId, overrides = {}) {
    const obs = this.db
      .prepare(
        `SELECT o.*, p.name AS project_name, p.root_path AS project_root, p.public_alias AS project_alias
         FROM observations o LEFT JOIN projects p ON p.id = o.project_id
         WHERE o.id = ?`
      )
      .get(obsId);
    if (!obs) {
      throw new Error(`Observation not found: ${obsId}`);
    }

    // Idempotent guard: prevent duplicate facts or resurrecting retracted facts on repeated confirm
    if (obs.status === 'confirmed') {
      const existing = this.db
        .prepare(
          `SELECT f.id AS fact_id, f.current_rev_id AS rev_id, f.work_item_id, f.project_id, r.retracted
           FROM facts f
           JOIN fact_revisions r ON r.id = f.current_rev_id
           WHERE r.evidence_obs_ids_json LIKE ?
           ORDER BY f.created_at DESC
           LIMIT 1`
        )
        .get(`%"${obs.id}"%`);
      if (existing) {
        if (existing.retracted) {
          throw new Error(
            `Observation ${obs.id} was previously confirmed into ${existing.fact_id} and later retracted. Use "note" or "correct" explicitly instead of re-confirming.`
          );
        }
        return {
          factId: existing.fact_id,
          revId: existing.rev_id,
          workItemId: existing.work_item_id,
          projectId: existing.project_id,
          alreadyConfirmed: true,
        };
      }
    }

    const defaultStage =
      obs.kind === 'git.commit'
        ? 'committed'
        : obs.kind === 'orca.item'
          ? 'note'
          : 'explored';
    return this.createFact({
      effectiveDay: overrides.effectiveDay || obs.event_day,
      projectId: !overrides.projectName && obs.project_id ? obs.project_id : null,
      projectName: overrides.projectName || obs.project_name || 'general',
      projectRoot: obs.project_root,
      projectAlias: obs.project_alias,
      workItemId: overrides.workItemId || obs.work_item_id,
      strictWorkItemId: Boolean(overrides.workItemId),
      workTitle: overrides.workTitle || obs.label,
      workStatus: overrides.workStatus || 'active',
      stage: overrides.stage || defaultStage,
      summary: overrides.summary || obs.label,
      qualifier: overrides.qualifier ?? null,
      nextStep: overrides.nextStep ?? null,
      personalNote: overrides.personalNote ?? obs.detail,
      visibility: overrides.visibility || 'reportable',
      sourceType: 'observed',
      evidenceObsIds: [obs.id],
    });
  }

  ignoreObservation(obsId, { tombstone = false } = {}) {
    return this.transaction(() => {
      const obs = this.db.prepare(`SELECT * FROM observations WHERE id = ?`).get(obsId);
      if (!obs) throw new Error(`Observation not found: ${obsId}`);
      if (tombstone) {
        this.db
          .prepare(`INSERT OR REPLACE INTO tombstones (source_id, object_key, deleted_at) VALUES (?, ?, ?)`)
          .run(obs.source_id, obs.object_key, Date.now());
        this.db.prepare(`DELETE FROM observations WHERE id = ?`).run(obsId);
      } else {
        this.db.prepare(`UPDATE observations SET status = 'ignored' WHERE id = ?`).run(obsId);
      }
      return { obsId, tombstone };
    });
  }

  correctFact(factId, patch = {}) {
    return this.transaction(() => {
      const fact = this.db.prepare(`SELECT * FROM facts WHERE id = ?`).get(factId);
      if (!fact) throw new Error(`Fact not found: ${factId}`);
      const prevRev = this.db.prepare(`SELECT * FROM fact_revisions WHERE id = ?`).get(fact.current_rev_id);
      if (!prevRev) throw new Error(`Current revision missing for fact: ${factId}`);

      if (prevRev.retracted && !patch.retract) {
        throw new Error(
          `Fact ${factId} is retracted and cannot be resurrected by an ordinary correction. Record a new explicit note instead.`
        );
      }

      const now = Date.now();
      const newRevId = newId('rev');
      const nextRevNo = prevRev.rev_no + 1;
      const effectiveDay = patch.effectiveDay || prevRev.effective_day;
      const visibility = patch.visibility || fact.visibility;
      const retracted = patch.retract ? 1 : 0;
      const sourceType =
        !retracted && patch.sourceType === 'manual_accept_v1' ? 'manual_accept_v1' : 'corrected';

      this.db
        .prepare(
          `INSERT INTO fact_revisions
            (id, fact_id, rev_no, parent_rev_id, effective_day, recorded_at, stage, summary, qualifier, next_step, personal_note, source_type, evidence_obs_ids_json, retracted)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          newRevId,
          factId,
          nextRevNo,
          prevRev.id,
          effectiveDay,
          now,
          patch.stage || prevRev.stage,
          patch.summary ?? prevRev.summary,
          patch.qualifier !== undefined ? patch.qualifier : prevRev.qualifier,
          patch.nextStep !== undefined ? patch.nextStep : prevRev.next_step,
          patch.personalNote !== undefined ? patch.personalNote : prevRev.personal_note,
          sourceType,
          prevRev.evidence_obs_ids_json,
          retracted
        );

      this.db
        .prepare(`UPDATE facts SET current_rev_id = ?, effective_day = ?, visibility = ?, updated_at = ? WHERE id = ?`)
        .run(newRevId, effectiveDay, visibility, now, factId);

      if (patch.workStatus && fact.work_item_id) {
        this.db
          .prepare(`UPDATE work_items SET status = ?, rev = rev + 1, updated_at = ? WHERE id = ?`)
          .run(patch.workStatus, now, fact.work_item_id);
      }

      const affectedSet = new Set();

      // If a fact is retracted, downgraded to private, or its summary changed,
      // revoke any project_context derived from ANY revision of this fact and mark affected project reports stale.
      if (retracted || visibility !== 'reportable' || (patch.summary !== undefined && patch.summary !== prevRev.summary)) {
        const revRows = this.db.prepare(`SELECT id FROM fact_revisions WHERE fact_id = ?`).all(factId);
        const revIds = revRows.map((r) => r.id);
        if (revIds.length > 0) {
          const placeholders = revIds.map(() => '?').join(', ');
          const ctxRows = this.db
            .prepare(
              `SELECT DISTINCT project_id FROM project_context
               WHERE source_rev_id IN (${placeholders}) AND revoked_at IS NULL`
            )
            .all(...revIds);
          if (ctxRows.length > 0) {
            this.db
              .prepare(
                `UPDATE project_context SET revoked_at = ?
                 WHERE source_rev_id IN (${placeholders}) AND revoked_at IS NULL`
              )
              .run(now, ...revIds);
            for (const row of ctxRows) {
              for (const repId of this.markReportsStaleForProject(row.project_id, `context_revoked:${row.project_id}`)) {
                affectedSet.add(repId);
              }
            }
          }
        }
      }

      // Mark any reports referencing prevRev.id as stale
      const allReports = this.db.prepare(`SELECT id, input_fact_rev_ids_json FROM reports`).all();
      const markStale = this.db.prepare(`UPDATE reports SET stale = 1, stale_reason = ? WHERE id = ?`);
      for (const rep of allReports) {
        let revIds = [];
        try {
          revIds = JSON.parse(rep.input_fact_rev_ids_json || '[]');
        } catch {
          revIds = [];
        }
        if (revIds.includes(prevRev.id)) {
          markStale.run(`fact_corrected:${factId}`, rep.id);
          affectedSet.add(rep.id);
        }
      }

      return { factId, prevRevId: prevRev.id, newRevId, revNo: nextRevNo, affectedReports: [...affectedSet] };
    });
  }

  queryFactsByRange(startDay, endDay, { onlyReportable = false, includeRetracted = false, projectId = null } = {}) {
    const clauses = ['f.effective_day >= ?', 'f.effective_day <= ?'];
    const params = [startDay, endDay];
    if (onlyReportable) {
      clauses.push(`f.visibility = 'reportable'`);
    }
    if (!includeRetracted) {
      clauses.push('r.retracted = 0');
    }
    if (projectId) {
      clauses.push('f.project_id = ?');
      params.push(projectId);
    }

    const rows = this.db
      .prepare(
        `SELECT
           f.id AS fact_id,
           f.work_item_id,
           f.project_id,
           f.effective_day,
           f.visibility,
           r.id AS rev_id,
           r.rev_no,
           r.recorded_at,
           r.stage,
           r.summary,
           r.qualifier,
           r.next_step,
           r.personal_note,
           r.source_type,
           r.evidence_obs_ids_json,
           r.retracted,
           w.title AS work_title,
           w.status AS work_status,
           p.name AS project_name,
           p.public_alias AS project_alias,
           p.slug AS project_slug
         FROM facts f
         JOIN fact_revisions r ON r.id = f.current_rev_id
         LEFT JOIN work_items w ON w.id = f.work_item_id
         LEFT JOIN projects p ON p.id = f.project_id
         WHERE ${clauses.join(' AND ')}
         ORDER BY f.effective_day ASC, r.recorded_at ASC`
      )
      .all(...params);

    // Attach prior baseline status for each work item before startDay, enforcing identical visibility & project scope
    const baselineVisibilityClause = onlyReportable ? `AND f.visibility = 'reportable'` : '';
    const baselineStmt = this.db.prepare(
      `SELECT r.id AS rev_id, r.stage, r.summary, f.effective_day
       FROM facts f
       JOIN fact_revisions r ON r.id = f.current_rev_id
       WHERE f.work_item_id = ?
         AND COALESCE(f.project_id, '') = COALESCE(?, '')
         AND f.effective_day < ?
         AND r.retracted = 0
         ${baselineVisibilityClause}
       ORDER BY f.effective_day DESC, r.recorded_at DESC
       LIMIT 1`
    );

    const baselineCache = new Map();
    const ctxCache = new Map();
    for (const row of rows) {
      if (row.work_item_id) {
        const bKey = `${row.project_id || ''}:${row.work_item_id}`;
        if (!baselineCache.has(bKey)) {
          baselineCache.set(bKey, baselineStmt.get(row.work_item_id, row.project_id || null, startDay) || null);
        }
        row.prior_baseline = baselineCache.get(bKey);
      } else {
        row.prior_baseline = null;
      }

      if (row.project_id) {
        const cKey = `${row.project_id}:${row.effective_day}`;
        if (!ctxCache.has(cKey)) {
          ctxCache.set(cKey, this.getProjectContextForDay(row.project_id, row.effective_day));
        }
        const ctx = ctxCache.get(cKey);
        row.project_context_id = ctx?.id || null;
        row.project_context_phrase = ctx?.phrase || null;
      } else {
        row.project_context_id = null;
        row.project_context_phrase = null;
      }
    }
    return rows;
  }

  saveReport({ period, rangeStart, rangeEnd, audience, content, inputFactRevIds, meta = null }) {
    const id = newId('rep');
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO reports (id, period, range_start, range_end, audience, content, input_fact_rev_ids_json, meta_json, stale, stale_reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)`
      )
      .run(
        id,
        period,
        rangeStart,
        rangeEnd,
        audience,
        content,
        JSON.stringify(inputFactRevIds || []),
        meta ? JSON.stringify(meta) : null,
        now
      );
    return this.db.prepare(`SELECT * FROM reports WHERE id = ?`).get(id);
  }

  listReports({ staleOnly = false, limit = 20 } = {}) {
    const sql = staleOnly
      ? `SELECT * FROM reports WHERE stale = 1 ORDER BY created_at DESC LIMIT ?`
      : `SELECT * FROM reports ORDER BY created_at DESC LIMIT ?`;
    return this.db.prepare(sql).all(limit);
  }

  findFacts(keyword, { project = null, limit = 30, includeRetracted = false } = {}) {
    const q = `%${String(keyword || '').trim()}%`;
    const params = [q, q, q, q, q];
    const extraClauses = [];
    if (!includeRetracted) {
      extraClauses.push('r.retracted = 0');
    }
    if (project) {
      extraClauses.push(`(p.slug = ? OR p.name = ? OR p.public_alias = ?)`);
      params.push(project, project, project);
    }
    const extraSql = extraClauses.length > 0 ? `AND ${extraClauses.join(' AND ')}` : '';
    params.push(limit);

    return this.db
      .prepare(
        `SELECT
           f.id AS fact_id,
           f.effective_day,
           f.visibility,
           r.id AS rev_id,
           r.rev_no,
           r.stage,
           r.summary,
           r.qualifier,
           r.next_step,
           r.personal_note,
           r.retracted,
           w.title AS work_title,
           w.status AS work_status,
           p.name AS project_name,
           p.public_alias AS project_alias
         FROM facts f
         JOIN fact_revisions r ON r.id = f.current_rev_id
         LEFT JOIN work_items w ON w.id = f.work_item_id
         LEFT JOIN projects p ON p.id = f.project_id
         WHERE (
           r.summary LIKE ? OR
           COALESCE(r.qualifier, '') LIKE ? OR
           COALESCE(r.personal_note, '') LIKE ? OR
           COALESCE(r.next_step, '') LIKE ? OR
           COALESCE(w.title, '') LIKE ?
         )
         ${extraSql}
         ORDER BY f.effective_day DESC, r.recorded_at DESC
         LIMIT ?`
      )
      .all(...params);
  }

  listSources() {
    return this.db.prepare(`SELECT * FROM sources ORDER BY id ASC`).all();
  }

  listWorkItems({ status = null } = {}) {
    if (status) {
      return this.db
        .prepare(
          `SELECT w.*, p.name AS project_name, p.public_alias AS project_alias
           FROM work_items w LEFT JOIN projects p ON p.id = w.project_id
           WHERE w.status = ?
           ORDER BY w.updated_at DESC`
        )
        .all(status);
    }
    return this.db
      .prepare(
        `SELECT w.*, p.name AS project_name, p.public_alias AS project_alias
         FROM work_items w LEFT JOIN projects p ON p.id = w.project_id
         ORDER BY w.updated_at DESC`
      )
      .all();
  }

  pruneExpired(nowMs = Date.now()) {
    return this.transaction(() => {
      const res = this.db
        .prepare(
          `DELETE FROM observations
           WHERE status IN ('pending', 'ignored', 'superseded')
             AND expires_at IS NOT NULL
             AND expires_at <= ?`
        )
        .run(nowMs);
      return { prunedObservations: res.changes };
    });
  }
}
