import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { collectReadOnlySources } from './brief.mjs';
import { DaytraceError } from './company.mjs';
import { Ledger, readBookConfig, readSettings, writeBookConfig } from './ledger.mjs';
import {
  canonicalPathKey,
  ensurePrivateDir,
  getArchivesRoot,
  getArchiveStateDir,
  getDataRoot,
  getLedgerPath,
  normalizeFsPath,
  sanitizeBookId,
} from './paths.mjs';
import { sanitizeText, sanitizeTitle } from './privacy.mjs';
import { formatLocalDay, monthRangeDays, rangeDaysMs, weekRangeDays } from './time.mjs';

function sha256Hex(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}

function escapeMarkdownText(text) {
  return String(text || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '[EMBED_REMOVED]')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .trim();
}

function safeLstat(targetPath) {
  try {
    return fs.lstatSync(targetPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw new DaytraceError('UNTRUSTED_ARCHIVE_PATH', `Cannot inspect archive path safely: ${err.message}`, 3);
  }
}

function resolveTrustedArchiveRoot(cfg, dataRoot) {
  const rawRoot = cfg.archive?.root ? String(cfg.archive.root).trim() : '';
  const root = rawRoot ? normalizeFsPath(rawRoot) : getArchivesRoot(dataRoot);
  if (!root) {
    throw new DaytraceError('INVALID_ARCHIVE_ROOT', 'Archive root directory is empty.', 2);
  }
  if (root.startsWith('\\\\') || root.startsWith('//')) {
    throw new DaytraceError('UNTRUSTED_ARCHIVE_ROOT', 'Network/UNC paths are not allowed for personal archives.', 3);
  }
  const directSt = safeLstat(root);
  if (directSt && (directSt.isSymbolicLink() || !directSt.isDirectory())) {
    throw new DaytraceError(
      'UNTRUSTED_ARCHIVE_ROOT',
      'Archive root must be a real local directory (symlinks/junctions are refused).',
      3
    );
  }
  // Canonicalize existing OS-level parent symlinks (e.g. macOS /var -> /private/var) while preserving root check
  const tail = [];
  let probe = root;
  while (!safeLstat(probe)) {
    const parent = path.dirname(probe);
    if (parent === probe) break;
    tail.unshift(path.basename(probe));
    probe = parent;
  }
  let resolvedRoot = root;
  const probeSt = safeLstat(probe);
  if (probeSt) {
    if (probe === root && (probeSt.isSymbolicLink() || !probeSt.isDirectory())) {
      throw new DaytraceError('UNTRUSTED_ARCHIVE_ROOT', 'Archive root is not a real local directory.', 3);
    }
    try {
      const realProbe = fs.realpathSync(probe);
      if (!fs.statSync(realProbe).isDirectory()) {
        throw new DaytraceError('UNTRUSTED_ARCHIVE_ROOT', 'Archive root ancestor is not a directory.', 3);
      }
      resolvedRoot = tail.length > 0 ? path.join(realProbe, ...tail) : realProbe;
    } catch (err) {
      if (err instanceof DaytraceError) throw err;
      throw new DaytraceError('UNTRUSTED_ARCHIVE_ROOT', `Cannot resolve archive root: ${err.message}`, 3);
    }
  }
  const finalSt = safeLstat(resolvedRoot);
  if (finalSt && (finalSt.isSymbolicLink() || !finalSt.isDirectory())) {
    throw new DaytraceError(
      'UNTRUSTED_ARCHIVE_ROOT',
      'Archive root must be a real local directory (symlinks/junctions are refused).',
      3
    );
  }
  return resolvedRoot;
}

/**
 * Inspects EVERY path component from baseRoot down to targetPath using lstatSync BEFORE any mkdir/read.
 * Catches symlinks, Windows directory junctions, dangling symlinks, and multi-hardlink targets.
 */
function assertNoSymlinkInChain(baseRoot, targetPath) {
  const rel = path.relative(baseRoot, targetPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new DaytraceError('UNTRUSTED_ARCHIVE_PATH', 'Archive target escapes trusted root.', 3);
  }
  const rootSt = safeLstat(baseRoot);
  if (rootSt && (rootSt.isSymbolicLink() || !rootSt.isDirectory())) {
    throw new DaytraceError('UNTRUSTED_ARCHIVE_ROOT', 'Archive root is not a real local directory.', 3);
  }
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = baseRoot;
  for (let i = 0; i < parts.length; i++) {
    cur = path.join(cur, parts[i]);
    const st = safeLstat(cur);
    if (!st) continue;
    if (st.isSymbolicLink()) {
      throw new DaytraceError('UNTRUSTED_ARCHIVE_PATH', `Refusing symlink/junction in archive path: ${parts[i]}`, 3);
    }
    const isLeaf = i === parts.length - 1;
    if (!isLeaf && !st.isDirectory()) {
      throw new DaytraceError('UNTRUSTED_ARCHIVE_PATH', `Non-directory segment in archive path: ${parts[i]}`, 3);
    }
    if (isLeaf && st.isFile() && st.nlink > 1) {
      throw new DaytraceError('UNTRUSTED_ARCHIVE_PATH', `Refusing multi-hardlink target file: ${parts[i]}`, 3);
    }
  }
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === 'EPERM';
  }
}

function acquireArchiveLock(lockPath) {
  ensurePrivateDir(path.dirname(lockPath));
  const token = crypto.randomUUID();
  const payload = JSON.stringify({ pid: process.pid, at: Date.now(), token }) + '\n';
  const touch = () => {
    try {
      const now = new Date();
      fs.utimesSync(lockPath, now, now);
    } catch {
      // ignore touch failure
    }
  };
  const release = () => {
    try {
      const cur = fs.readFileSync(lockPath, 'utf8');
      if (cur.includes(token)) {
        fs.rmSync(lockPath, { force: true });
      }
    } catch {
      // ignore cleanup error if already removed
    }
  };
  try {
    fs.writeFileSync(lockPath, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    return { release, touch };
  } catch (err) {
    if (err && err.code === 'EEXIST') {
      // Atomically claim stale lock (>2 minutes old AND owner PID no longer alive) via rename before unlinking
      try {
        const st = fs.statSync(lockPath);
        let ownerAlive = false;
        try {
          const existing = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
          if (existing && Number.isInteger(existing.pid)) {
            ownerAlive = isPidAlive(existing.pid);
          }
        } catch {
          ownerAlive = false;
        }
        const lockAgeMs = Date.now() - st.mtimeMs;
        // Reclaim if stale (>2min) and owner PID dead, OR hard ceiling (>30min untouched, guards against recycled PIDs)
        if ((lockAgeMs > 120 * 1000 && !ownerAlive) || lockAgeMs > 30 * 60 * 1000) {
          const stalePath = `${lockPath}.stale-${token}`;
          fs.renameSync(lockPath, stalePath);
          fs.rmSync(stalePath, { force: true });
          fs.writeFileSync(lockPath, payload, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
          return { release, touch };
        }
      } catch {
        // Fall through to busy error
      }
      throw new DaytraceError('ARCHIVE_LOCKED', 'Another archive write is currently in progress for this period.', 4);
    }
    throw err;
  }
}

function resolveArchivePeriod({ period = 'week', anchorDay = null, weekStart = 1, nowMs = Date.now() }) {
  const safePeriod = String(period || 'week').trim().toLowerCase();
  if (safePeriod !== 'week' && safePeriod !== 'month') {
    throw new DaytraceError('INVALID_PERIOD', `Invalid archive period "${period}". Expected "week" or "month".`, 2);
  }
  const todayDay = formatLocalDay(nowMs);
  const resolvedAnchor = anchorDay ? String(anchorDay) : todayDay;

  if (safePeriod === 'week') {
    const { startDay, endDay } = weekRangeDays(resolvedAnchor, weekStart);
    const year = startDay.slice(0, 4);
    const relPath = path.join('weekly', year, `${startDay}_${endDay}.md`);
    return {
      period: 'week',
      startDay,
      endDay,
      relPath,
      isComplete: endDay < todayDay,
    };
  }

  const { startDay, endDay } = monthRangeDays(resolvedAnchor);
  const year = startDay.slice(0, 4);
  const ym = startDay.slice(0, 7);
  const relPath = path.join('monthly', year, `${ym}.md`);
  return {
    period: 'month',
    startDay,
    endDay,
    relPath,
    isComplete: endDay < todayDay,
  };
}

function archiveStateKey({ bookId, archiveRoot, period, startDay, endDay }) {
  const raw = `${bookId}|${canonicalPathKey(archiveRoot)}|${period}|${startDay}|${endDay}`;
  return sha256Hex(raw).slice(0, 24);
}

function readArchiveState(statePath) {
  if (!fs.existsSync(statePath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function writeArchiveState(statePath, state) {
  ensurePrivateDir(path.dirname(statePath));
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
}

function cleanPersonal(text, privacy, maxLength = 400) {
  return escapeMarkdownText(
    sanitizeText(text || '', {
      maxLength,
      redactPatterns: privacy?.redactPatterns || [],
      redactPrivateIps: false,
      stripPaths: true,
    }).text
  );
}

function buildPersonalArchiveData({
  bookId,
  dataRoot,
  period,
  anchorDay,
  sources = null,
  eventsFile = null,
  repos = [],
  runScan = true,
  nowMs = Date.now(),
}) {
  const safeBook = sanitizeBookId(bookId);
  const cfg = readBookConfig(safeBook, dataRoot);
  const archiveRoot = resolveTrustedArchiveRoot(cfg, dataRoot);
  const periodInfo = resolveArchivePeriod({
    period,
    anchorDay,
    weekStart: cfg.weekStart ?? 1,
    nowMs,
  });
  const targetRelPath = path.join(safeBook, periodInfo.relPath);
  const targetPath = path.join(archiveRoot, targetRelPath);

  // Verify entire target path chain BEFORE any disk reads or directory creation!
  assertNoSymlinkInChain(archiveRoot, targetPath);

  const { startMs, endMs } = rangeDaysMs(periodInfo.startDay, periodInfo.endDay);
  const effectiveEndMs = Math.min(endMs, nowMs + 1);
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'local';

  const mergedPrivacy = {
    ...(cfg.privacy || {}),
    excludePaths: [...new Set([...(cfg.privacy?.excludePaths || []), archiveRoot])],
  };

  let facts = [];
  let storedPendingObs = [];
  let suppressedKeys = new Set();
  const gaps = [];
  const ledgerPath = getLedgerPath(safeBook, dataRoot);

  if (fs.existsSync(ledgerPath)) {
    let ledger = null;
    try {
      ledger = new Ledger(safeBook, dataRoot, { readOnly: true });
      suppressedKeys = ledger.getSuppressedKeys({ includeConfirmed: true });
      facts = ledger.queryFactsByRange(periodInfo.startDay, periodInfo.endDay, {
        onlyReportable: false,
        includeRetracted: false,
      });
      storedPendingObs = ledger
        .listObservationsByTimeRange(startMs, effectiveEndMs, { status: 'pending' })
        .map((o) => ({
          sourceId: o.source_id,
          adapter: o.adapter,
          objectKey: o.object_key,
          kind: o.kind,
          eventAt: o.event_at,
          eventDay: o.event_day,
          actor: o.actor || 'unknown',
          projectName: o.project_alias || o.project_name || 'general',
          label: o.label,
          detail: o.detail,
        }));
    } catch {
      gaps.push({ source: 'Local Ledger', code: 'LEDGER_UNREADABLE' });
    } finally {
      ledger?.close();
    }
  }

  const live = runScan
    ? collectReadOnlySources({
        cfg: { ...cfg, privacy: mergedPrivacy },
        startMs,
        endMs: effectiveEndMs,
        nowMs,
        sourceFilter: sources,
        eventsFile,
        extraRepos: repos,
      })
    : { observations: [], gaps: [] };

  gaps.push(...live.gaps);

  const mergedObs = new Map();
  for (const obs of [...live.observations, ...storedPendingObs]) {
    const k = `${obs.sourceId}::${obs.objectKey}`;
    if (suppressedKeys.has(k)) continue;
    if (obs.actor === 'other') continue;
    if (obs.kind === 'git.dirty') continue;
    const prev = mergedObs.get(k);
    if (!prev || (obs.eventAt || 0) >= (prev.eventAt || 0)) {
      mergedObs.set(k, obs);
    }
  }
  const observations = [...mergedObs.values()].sort(
    (a, b) => (a.eventAt || 0) - (b.eventAt || 0) || String(a.objectKey).localeCompare(String(b.objectKey))
  );

  const lines = [];
  const titleLabel =
    periodInfo.period === 'week'
      ? `周度工作档案（${periodInfo.startDay} ~ ${periodInfo.endDay}）`
      : `月度工作档案（${periodInfo.startDay.slice(0, 7)}）`;
  const coverageLabel = periodInfo.isComplete ? '整期' : '截至目前（周期尚未结束）';
  const gapLabel = gaps.length > 0 ? `部分来源缺失（${gaps.map((g) => `${g.source}:${g.code}`).join(', ')}）` : '来源完整';

  lines.push(`# ${titleLabel}`);
  lines.push('');
  lines.push(`- 账本：\`${safeBook}\``);
  lines.push(`- 周期：${periodInfo.startDay} 至 ${periodInfo.endDay}（${coverageLabel}）`);
  lines.push(`- 时区：${tz}`);
  lines.push(`- 覆盖情况：${gapLabel}`);
  lines.push('- 提示：如需补充自由手写复盘，建议写在同名 `.notes.md` 旁记文件中，本工具从不修改旁记。');
  lines.push('');

  const byProject = new Map();
  for (const f of facts) {
    const projName = cleanPersonal(f.project_alias || f.project_name || 'general', mergedPrivacy, 80) || 'general';
    if (!byProject.has(projName)) byProject.set(projName, new Map());
    const works = byProject.get(projName);
    const workKey = f.work_item_id || f.fact_id;
    if (!works.has(workKey)) {
      works.set(workKey, {
        title: cleanPersonal(f.work_title || f.summary, mergedPrivacy, 120),
        prior: f.prior_baseline || null,
        facts: [],
      });
    }
    works.get(workKey).facts.push(f);
  }

  lines.push('## 一、已沉淀工作脉络');
  lines.push('');
  if (byProject.size === 0) {
    lines.push('_本周期尚无手动入账或已确认事实记录。_');
    lines.push('');
  } else {
    for (const [projName, works] of [...byProject.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      lines.push(`### ${projName}`);
      lines.push('');
      for (const work of works.values()) {
        lines.push(`#### ${work.title}`);
        if (work.prior) {
          lines.push(
            `- **期初状态**（${work.prior.effective_day} · ${work.prior.stage}）：${cleanPersonal(work.prior.summary, mergedPrivacy, 240)}`
          );
        }
        for (const f of work.facts) {
          const visTag = f.visibility === 'private' ? ' · 仅个人' : '';
          const acceptTag = f.source_type === 'manual_accept_v1' ? ' · 已登记验收' : '';
          lines.push(
            `- **${f.effective_day}** [${f.stage}${visTag}${acceptTag}] ${cleanPersonal(f.summary, mergedPrivacy, 320)}`
          );
          if (f.qualifier) {
            lines.push(`  - 限定与边界：${cleanPersonal(f.qualifier, mergedPrivacy, 0)}`);
          }
          if (f.personal_note) {
            lines.push(`  - 个人备注/理由：${cleanPersonal(f.personal_note, mergedPrivacy, 400)}`);
          }
          if (f.next_step) {
            lines.push(`  - 下一步：${cleanPersonal(f.next_step, mergedPrivacy, 200)}`);
          }
        }
        lines.push('');
      }
    }
  }

  const selfObs = observations.filter((o) => o.actor === 'self');
  const unknownObs = observations.filter((o) => o.actor !== 'self');

  lines.push('## 二、未入账线索（自动采集）');
  lines.push('');
  if (selfObs.length === 0) {
    lines.push('_本周期无额外未入账线索。_');
    lines.push('');
  } else {
    const byDay = new Map();
    for (const o of selfObs) {
      const d = o.eventDay || formatLocalDay(o.eventAt);
      if (!byDay.has(d)) byDay.set(d, []);
      byDay.get(d).push(o);
    }
    for (const [day, list] of [...byDay.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
      lines.push(`### ${day}`);
      for (const o of list) {
        const proj = cleanPersonal(o.projectAlias || o.projectName || 'general', mergedPrivacy, 60);
        const label = cleanPersonal(sanitizeTitle(o.label, { maxLength: 200 }), mergedPrivacy, 200);
        const detail = o.detail ? ` — ${cleanPersonal(sanitizeTitle(o.detail, { maxLength: 140 }), mergedPrivacy, 140)}` : '';
        lines.push(`- [${proj} · ${o.adapter}/${o.kind}] ${label}${detail}`);
      }
      lines.push('');
    }
  }

  if (unknownObs.length > 0) {
    lines.push('## 三、待核归属线索（作者身份未确认）');
    lines.push('');
    for (const o of unknownObs) {
      const d = o.eventDay || formatLocalDay(o.eventAt);
      const proj = cleanPersonal(o.projectAlias || o.projectName || 'general', mergedPrivacy, 60);
      const label = cleanPersonal(sanitizeTitle(o.label, { maxLength: 180 }), mergedPrivacy, 180);
      lines.push(`- ${d} [${proj} · ${o.adapter}] ${label}`);
    }
    lines.push('');
  }

  const markdown = lines.join('\n').trimEnd() + '\n';
  const stateKey = archiveStateKey({
    bookId: safeBook,
    archiveRoot,
    period: periodInfo.period,
    startDay: periodInfo.startDay,
    endDay: periodInfo.endDay,
  });
  const statePath = path.join(getArchiveStateDir(dataRoot), `${stateKey}.json`);
  const lockPath = path.join(getArchiveStateDir(dataRoot), `${stateKey}.lock`);
  const totalItems = facts.length + observations.length;

  return {
    bookId: safeBook,
    archiveRoot,
    periodInfo,
    targetRelPath,
    targetPath,
    statePath,
    lockPath,
    stateKey,
    factCount: facts.length,
    observationCount: observations.length,
    totalItems,
    gaps,
    contentHash: sha256Hex(markdown),
    markdown,
  };
}

export function previewArchive({
  bookId = 'work',
  dataRoot = getDataRoot(),
  period = 'week',
  anchorDay = null,
  sources = null,
  eventsFile = null,
  repos = [],
  runScan = true,
  nowMs = Date.now(),
} = {}) {
  const data = buildPersonalArchiveData({
    bookId,
    dataRoot,
    period,
    anchorDay,
    sources,
    eventsFile,
    repos,
    runScan,
    nowMs,
  });
  // Path chain already verified by buildPersonalArchiveData before any read
  const state = readArchiveState(data.statePath);
  const exists = Boolean(safeLstat(data.targetPath));
  let handEdited = false;
  if (exists && state?.fileHash) {
    const currentHash = sha256Hex(fs.readFileSync(data.targetPath, 'utf8'));
    handEdited = currentHash !== state.fileHash;
  } else if (exists && !state) {
    handEdited = true;
  }

  return {
    v: 1,
    kind: 'archive_preview',
    bookId: data.bookId,
    period: data.periodInfo.period,
    startDay: data.periodInfo.startDay,
    endDay: data.periodInfo.endDay,
    isComplete: data.periodInfo.isComplete,
    relPath: data.targetRelPath.replace(/\\/g, '/'),
    exists,
    handEdited,
    factCount: data.factCount,
    observationCount: data.observationCount,
    totalItems: data.totalItems,
    gaps: data.gaps,
    contentHash: data.contentHash.slice(0, 16),
    capabilities: data.totalItems === 0 ? [] : handEdited ? ['write_candidate'] : ['write'],
  };
}

export function writeArchive({
  bookId = 'work',
  dataRoot = getDataRoot(),
  period = 'week',
  anchorDay = null,
  sources = null,
  eventsFile = null,
  repos = [],
  runScan = true,
  nowMs = Date.now(),
} = {}) {
  const settings = readSettings(dataRoot);
  if (settings.safeMode) {
    throw new DaytraceError(
      'SAFE_MODE_ACTIVE',
      'Safe mode is active (mode safe). Archive writes are paused; run "mode normal" to re-enable.',
      3
    );
  }

  const safeBook = sanitizeBookId(bookId);
  const cfgForLock = readBookConfig(safeBook, dataRoot);
  const archiveRootForLock = resolveTrustedArchiveRoot(cfgForLock, dataRoot);
  const periodForLock = resolveArchivePeriod({
    period,
    anchorDay,
    weekStart: cfgForLock.weekStart ?? 1,
    nowMs,
  });
  const lockKey = archiveStateKey({
    bookId: safeBook,
    archiveRoot: archiveRootForLock,
    period: periodForLock.period,
    startDay: periodForLock.startDay,
    endDay: periodForLock.endDay,
  });
  const preLockPath = path.join(getArchiveStateDir(dataRoot), `${lockKey}.lock`);
  const lock = acquireArchiveLock(preLockPath);

  try {
    // Build snapshot INSIDE lock so state & source reads stay consistent with file writes
    const data = buildPersonalArchiveData({
      bookId,
      dataRoot,
      period,
      anchorDay,
      sources,
      eventsFile,
      repos,
      runScan,
      nowMs,
    });
    // Refresh lock mtime after potentially slow source scan before disk mutation
    lock.touch();
    const relDisplay = data.targetRelPath.replace(/\\/g, '/');

    // Re-check symlink chain under lock BEFORE any mkdir or write!
    assertNoSymlinkInChain(data.archiveRoot, data.targetPath);

    const existingState = readArchiveState(data.statePath);
    const fileExists = Boolean(safeLstat(data.targetPath));

    if (data.totalItems === 0 && !fileExists) {
      return {
        v: 1,
        kind: 'archive_write',
        status: 'empty',
        bookId: data.bookId,
        period: data.periodInfo.period,
        startDay: data.periodInfo.startDay,
        endDay: data.periodInfo.endDay,
        relPath: relDisplay,
        factCount: 0,
        observationCount: 0,
        gaps: data.gaps,
      };
    }

    ensurePrivateDir(data.archiveRoot);
    ensurePrivateDir(path.dirname(data.targetPath));
    assertNoSymlinkInChain(data.archiveRoot, data.targetPath);

    const writeCandidate = (reason) => {
      const shortHash = data.contentHash.slice(0, 8);
      const parsed = path.parse(data.targetPath);
      const candPath = path.join(parsed.dir, `${parsed.name}.candidate-${shortHash}${parsed.ext}`);
      const candRel = path.relative(data.archiveRoot, candPath).replace(/\\/g, '/');
      assertNoSymlinkInChain(data.archiveRoot, candPath);
      if (!safeLstat(candPath)) {
        fs.writeFileSync(candPath, data.markdown, { encoding: 'utf8', mode: 0o600 });
      }
      return {
        v: 1,
        kind: 'archive_write',
        status: 'conflict',
        reason,
        bookId: data.bookId,
        period: data.periodInfo.period,
        startDay: data.periodInfo.startDay,
        endDay: data.periodInfo.endDay,
        relPath: relDisplay,
        candidateRelPath: candRel,
        factCount: data.factCount,
        observationCount: data.observationCount,
        gaps: data.gaps,
      };
    };

    if (fileExists) {
      const diskContent = fs.readFileSync(data.targetPath, 'utf8');
      const diskHash = sha256Hex(diskContent);

      if (!existingState || diskHash !== existingState.fileHash) {
        return writeCandidate(existingState ? 'hand_edited' : 'unknown_existing_file');
      }

      if (data.contentHash === existingState.contentHash) {
        return {
          v: 1,
          kind: 'archive_write',
          status: 'unchanged',
          bookId: data.bookId,
          period: data.periodInfo.period,
          startDay: data.periodInfo.startDay,
          endDay: data.periodInfo.endDay,
          relPath: relDisplay,
          factCount: data.factCount,
          observationCount: data.observationCount,
          gaps: data.gaps,
        };
      }

      if (data.gaps.length > 0 && data.totalItems < (existingState.totalItems || 0)) {
        return writeCandidate('coverage_shrunk_with_gaps');
      }

      const tmpPath = `${data.targetPath}.tmp-${process.pid}-${Date.now()}`;
      const bakPath = `${data.targetPath}.bak-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmpPath, data.markdown, { encoding: 'utf8', mode: 0o600 });
      try {
        fs.renameSync(data.targetPath, bakPath);
        try {
          fs.renameSync(tmpPath, data.targetPath);
        } catch (err) {
          if (fs.existsSync(bakPath) && !fs.existsSync(data.targetPath)) {
            fs.renameSync(bakPath, data.targetPath);
          }
          throw err;
        }
        writeArchiveState(data.statePath, {
          version: 1,
          bookId: data.bookId,
          period: data.periodInfo.period,
          startDay: data.periodInfo.startDay,
          endDay: data.periodInfo.endDay,
          relPath: relDisplay,
          contentHash: data.contentHash,
          fileHash: data.contentHash,
          totalItems: data.totalItems,
          updatedAt: new Date(nowMs).toISOString(),
        });
        if (fs.existsSync(bakPath)) fs.rmSync(bakPath, { force: true });
      } finally {
        if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
      }

      return {
        v: 1,
        kind: 'archive_write',
        status: 'updated',
        bookId: data.bookId,
        period: data.periodInfo.period,
        startDay: data.periodInfo.startDay,
        endDay: data.periodInfo.endDay,
        relPath: relDisplay,
        factCount: data.factCount,
        observationCount: data.observationCount,
        gaps: data.gaps,
      };
    }

    const tmpPath = `${data.targetPath}.tmp-${process.pid}-${Date.now()}`;
    fs.writeFileSync(tmpPath, data.markdown, { encoding: 'utf8', mode: 0o600 });
    try {
      if (safeLstat(data.targetPath)) {
        fs.rmSync(tmpPath, { force: true });
        return writeCandidate('concurrent_file_appeared');
      }
      fs.renameSync(tmpPath, data.targetPath);
      writeArchiveState(data.statePath, {
        version: 1,
        bookId: data.bookId,
        period: data.periodInfo.period,
        startDay: data.periodInfo.startDay,
        endDay: data.periodInfo.endDay,
        relPath: relDisplay,
        contentHash: data.contentHash,
        fileHash: data.contentHash,
        totalItems: data.totalItems,
        updatedAt: new Date(nowMs).toISOString(),
      });
    } finally {
      if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
    }

    return {
      v: 1,
      kind: 'archive_write',
      status: 'created',
      bookId: data.bookId,
      period: data.periodInfo.period,
      startDay: data.periodInfo.startDay,
      endDay: data.periodInfo.endDay,
      relPath: relDisplay,
      factCount: data.factCount,
      observationCount: data.observationCount,
      gaps: data.gaps,
    };
  } finally {
    lock.release();
  }
}

export function listArchives({ bookId = 'work', dataRoot = getDataRoot(), period = null } = {}) {
  const safeBook = sanitizeBookId(bookId);
  const cfg = readBookConfig(safeBook, dataRoot);
  const archiveRoot = resolveTrustedArchiveRoot(cfg, dataRoot);
  const stateDir = getArchiveStateDir(dataRoot);
  const entries = [];

  if (fs.existsSync(stateDir)) {
    for (const file of fs.readdirSync(stateDir).sort()) {
      if (!file.endsWith('.json')) continue;
      const st = readArchiveState(path.join(stateDir, file));
      if (!st || st.bookId !== safeBook) continue;
      if (period && st.period !== period) continue;
      const targetPath = path.join(archiveRoot, st.relPath);
      assertNoSymlinkInChain(archiveRoot, targetPath);
      const exists = Boolean(safeLstat(targetPath));
      let handEdited = false;
      if (exists && st.fileHash) {
        handEdited = sha256Hex(fs.readFileSync(targetPath, 'utf8')) !== st.fileHash;
      }
      entries.push({
        period: st.period,
        startDay: st.startDay,
        endDay: st.endDay,
        relPath: st.relPath,
        exists,
        handEdited,
        totalItems: st.totalItems || 0,
        updatedAt: st.updatedAt || null,
      });
    }
  }

  entries.sort((a, b) => String(b.startDay).localeCompare(String(a.startDay)));
  return {
    v: 1,
    kind: 'archive_list',
    bookId: safeBook,
    archiveRoot,
    archiveRootConfigured: Boolean(cfg.archive?.root && String(cfg.archive.root).trim()),
    archives: entries,
  };
}

export function setArchiveRoot({
  bookId = 'work',
  dataRoot = getDataRoot(),
  rootPath = null,
  useDefault = false,
} = {}) {
  if (readSettings(dataRoot).safeMode) {
    throw new DaytraceError(
      'SAFE_MODE_ACTIVE',
      'Safe mode is active (mode safe). Archive settings changes are paused; run "mode normal" to re-enable.',
      3
    );
  }
  const hasCustomPath = Boolean(rootPath && String(rootPath).trim());
  if (useDefault && hasCustomPath) {
    throw new DaytraceError('INVALID_ARCHIVE_ROOT', 'Cannot combine a directory path with --default.', 2);
  }
  const safeBook = sanitizeBookId(bookId);
  const cfg = readBookConfig(safeBook, dataRoot);
  const defaultRoot = resolveTrustedArchiveRoot({ ...cfg, archive: { ...(cfg.archive || {}), root: '' } }, dataRoot);
  const rawInput = useDefault ? defaultRoot : String(rootPath || '').trim();
  if (!rawInput) {
    throw new DaytraceError('INVALID_ARCHIVE_ROOT', 'Archive root directory is required (or pass --default).', 2);
  }
  const resolved = resolveTrustedArchiveRoot({ ...cfg, archive: { ...(cfg.archive || {}), root: rawInput } }, dataRoot);
  cfg.archive = {
    ...(cfg.archive || {}),
    root: resolved,
  };
  writeBookConfig(cfg, safeBook, dataRoot);
  return {
    v: 1,
    kind: 'archive_set_root',
    bookId: safeBook,
    archiveRoot: resolved,
    archiveRootConfigured: true,
    isDefault: canonicalPathKey(resolved) === canonicalPathKey(defaultRoot),
  };
}
