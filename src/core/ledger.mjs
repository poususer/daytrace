import crypto from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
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
import { formatLocalDay } from './time.mjs';

export const SCHEMA_VERSION = 1;

function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(6).toString('hex')}`;
}

export function defaultBookConfig(bookId = 'work') {
  return {
    version: 1,
    bookId: sanitizeBookId(bookId),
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
      orca: { enabled: true },
      codex: { enabled: true, includeOrchestratedWorkers: false },
      workbuddy: { enabled: true, includeOrchestratedWorkers: false },
      antigravity: { enabled: true, includeOrchestratedWorkers: false },
      dsh: { enabled: true, includeOrchestratedWorkers: false },
      'claude-code': { enabled: true, includeOrchestratedWorkers: false },
    },
    privacy: {
      excludePaths: [],
      redactPatterns: [],
      redactPrivateIps: true,
    },
    projectAliases: {},
  };
}

export function readSettings(dataRoot = getDataRoot()) {
  const p = getSettingsPath(dataRoot);
  if (!fs.existsSync(p)) {
    return { version: 1, defaultBook: 'work', books: [] };
  }
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return { version: 1, defaultBook: 'work', books: [] };
  }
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
  constructor(bookId = 'work', dataRoot = getDataRoot()) {
    this.bookId = sanitizeBookId(bookId);
    this.dataRoot = dataRoot;
    this.bookDir = getBookDir(this.bookId, this.dataRoot);
    this.dbPath = getLedgerPath(this.bookId, this.dataRoot);
    ensurePrivateDir(this.bookDir);
    this.db = new DatabaseSync(this.dbPath);
    this.initSchema();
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

      CREATE TABLE IF NOT EXISTS reports (
        id TEXT PRIMARY KEY,
        period TEXT NOT NULL,
        range_start TEXT NOT NULL,
        range_end TEXT NOT NULL,
        audience TEXT NOT NULL,
        content TEXT NOT NULL,
        input_fact_rev_ids_json TEXT NOT NULL DEFAULT '[]',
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
    `);

    const setMeta = this.db.prepare(`INSERT OR IGNORE INTO meta(key, value) VALUES (?, ?)`);
    setMeta.run('schema_version', String(SCHEMA_VERSION));
    setMeta.run('book_id', this.bookId);
    setMeta.run('created_at', String(Date.now()));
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

  ensureWorkItem({ id, projectId, title, status = 'active' }) {
    const now = Date.now();
    if (id) {
      const existing = this.db.prepare(`SELECT * FROM work_items WHERE id = ?`).get(id);
      if (existing) {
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
    workItemId,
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
      const project = this.ensureProject({
        name: projectName || 'general',
        rootPath: projectRoot,
        publicAlias: projectAlias,
      });
      const workItem = this.ensureWorkItem({
        id: workItemId,
        projectId: project.id,
        title: workTitle || summary.slice(0, 60),
        status: workStatus,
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

      return {
        factId,
        revId,
        workItemId: workItem.id,
        projectId: project.id,
      };
    });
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

    const defaultStage =
      obs.kind === 'git.commit'
        ? 'committed'
        : obs.kind === 'orca.item'
          ? 'note'
          : 'explored';
    return this.createFact({
      effectiveDay: overrides.effectiveDay || obs.event_day,
      projectName: overrides.projectName || obs.project_name || 'general',
      projectRoot: obs.project_root,
      projectAlias: obs.project_alias,
      workItemId: overrides.workItemId || obs.work_item_id,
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

      const now = Date.now();
      const newRevId = newId('rev');
      const nextRevNo = prevRev.rev_no + 1;
      const effectiveDay = patch.effectiveDay || prevRev.effective_day;
      const visibility = patch.visibility || fact.visibility;
      const retracted = patch.retract ? 1 : 0;

      this.db
        .prepare(
          `INSERT INTO fact_revisions
            (id, fact_id, rev_no, parent_rev_id, effective_day, recorded_at, stage, summary, qualifier, next_step, personal_note, source_type, evidence_obs_ids_json, retracted)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'corrected', ?, ?)`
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

      // Mark any reports referencing prevRev.id as stale
      const affectedReports = [];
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
          affectedReports.push(rep.id);
        }
      }

      return { factId, prevRevId: prevRev.id, newRevId, revNo: nextRevNo, affectedReports };
    });
  }

  queryFactsByRange(startDay, endDay, { onlyReportable = false, includeRetracted = false } = {}) {
    const clauses = ['f.effective_day >= ?', 'f.effective_day <= ?'];
    const params = [startDay, endDay];
    if (onlyReportable) {
      clauses.push(`f.visibility = 'reportable'`);
    }
    if (!includeRetracted) {
      clauses.push('r.retracted = 0');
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

    // Attach prior baseline status for each work item before startDay (for weekly/monthly deltas)
    const baselineStmt = this.db.prepare(
      `SELECT r.stage, r.summary, f.effective_day
       FROM facts f
       JOIN fact_revisions r ON r.id = f.current_rev_id
       WHERE f.work_item_id = ? AND f.effective_day < ? AND r.retracted = 0
       ORDER BY f.effective_day DESC, r.recorded_at DESC
       LIMIT 1`
    );

    const baselineCache = new Map();
    for (const row of rows) {
      if (row.work_item_id && !baselineCache.has(row.work_item_id)) {
        baselineCache.set(row.work_item_id, baselineStmt.get(row.work_item_id, startDay) || null);
      }
      row.prior_baseline = row.work_item_id ? baselineCache.get(row.work_item_id) : null;
    }
    return rows;
  }

  saveReport({ period, rangeStart, rangeEnd, audience, content, inputFactRevIds }) {
    const id = newId('rep');
    const now = Date.now();
    this.db
      .prepare(
        `INSERT INTO reports (id, period, range_start, range_end, audience, content, input_fact_rev_ids_json, stale, stale_reason, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)`
      )
      .run(id, period, rangeStart, rangeEnd, audience, content, JSON.stringify(inputFactRevIds || []), now);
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
