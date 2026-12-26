import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalPathKey, deriveProjectName, findGitRoot, normalizeFsPath } from '../core/paths.mjs';
import { isPathExcluded, sanitizeText } from '../core/privacy.mjs';
import { formatLocalDay, isTimestampInRange } from '../core/time.mjs';

export const id = 'git';
export const label = 'Git Repositories';

const DEFAULT_GIT_TIMEOUT_MS = 15000;
const GIT_MAX_BUFFER = 8 * 1024 * 1024;

function runGit(repoPath, args, timeoutMs = DEFAULT_GIT_TIMEOUT_MS) {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.fsmonitor=false', ...args], {
    cwd: repoPath,
    encoding: 'utf8',
    timeout: timeoutMs,
    maxBuffer: GIT_MAX_BUFFER,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_PAGER: 'cat',
    },
  });
}

function resolveLogicalRepoInfo(repoPath) {
  try {
    const commonDir = runGit(repoPath, ['rev-parse', '--path-format=absolute', '--git-common-dir']).trim();
    if (commonDir) {
      const normalizedCommon = normalizeFsPath(commonDir);
      const mainRoot =
        path.basename(normalizedCommon).toLowerCase() === '.git'
          ? path.dirname(normalizedCommon)
          : repoPath;
      return {
        logicalKey: canonicalPathKey(normalizedCommon),
        mainRoot,
        displayName: deriveProjectName(mainRoot),
      };
    }
  } catch {
    // Fallback to repoPath
  }
  return {
    logicalKey: canonicalPathKey(repoPath),
    mainRoot: repoPath,
    displayName: deriveProjectName(repoPath),
  };
}

function resolveRepoSelfIdentities(repoPath, configuredAuthors = []) {
  const ids = new Set(configuredAuthors.map((a) => String(a).trim().toLowerCase()).filter(Boolean));
  if (ids.size > 0) return ids;
  for (const key of ['user.email', 'user.name']) {
    try {
      const val = runGit(repoPath, ['config', '--get', key]).trim().toLowerCase();
      if (val) ids.add(val);
    } catch {
      // ignore missing git config
    }
  }
  return ids;
}

function parseGitLogOutput(raw) {
  const commits = [];
  const records = raw.split('\x1e');
  for (const rec of records) {
    const trimmed = rec.trim();
    if (!trimmed) continue;
    const lines = trimmed.split(/\r?\n/);
    const header = lines[0];
    const parts = header.split('\x1f');
    if (parts.length < 5) continue;
    const [oid, authorName, authorEmail, authorSecStr, ...subjectRest] = parts;
    const subject = subjectRest.join('\x1f').trim();
    const authorAtMs = Number(authorSecStr) * 1000;
    const statLine = lines
      .slice(1)
      .map((l) => l.trim())
      .find((l) => /files?\s+changed/i.test(l)) || '';
    commits.push({
      oid: oid.trim(),
      authorName: authorName.trim(),
      authorEmail: authorEmail.trim(),
      authorAtMs,
      subject,
      statLine,
    });
  }
  return commits;
}

function inspectDirtyStatus(repoPath) {
  try {
    const out = runGit(repoPath, ['status', '--porcelain=v2', '-z']);
    if (!out) return null;
    const entries = out.split('\0').filter(Boolean);
    let staged = 0;
    let unstaged = 0;
    let untracked = 0;
    for (const entry of entries) {
      if (entry.startsWith('? ')) {
        untracked++;
      } else if (entry.startsWith('1 ') || entry.startsWith('2 ') || entry.startsWith('u ')) {
        const xy = entry.slice(2, 4);
        if (xy[0] && xy[0] !== '.') staged++;
        if (xy[1] && xy[1] !== '.') unstaged++;
      }
    }
    const total = staged + unstaged + untracked;
    if (total === 0) return null;
    return { staged, unstaged, untracked, total };
  } catch {
    return null;
  }
}

export function scan({
  startMs,
  endMs,
  config = {},
  privacy = {},
  projectAliases = {},
  discoveredCwds = [],
  nowMs = Date.now(),
}) {
  const candidateRoots = new Map();

  const homeKey = canonicalPathKey(os.homedir());
  const registerDir = (rawDir, { explicit = false } = {}) => {
    const root = findGitRoot(rawDir);
    if (!root) return;
    if (!explicit && canonicalPathKey(root) === homeKey) return;
    if (isPathExcluded(root, privacy.excludePaths)) return;
    const info = resolveLogicalRepoInfo(root);
    if (!candidateRoots.has(info.logicalKey)) {
      candidateRoots.set(info.logicalKey, {
        repoRoot: info.mainRoot,
        statusRoot: root,
        displayName: info.displayName,
      });
    }
  };

  for (const repo of config.repos || []) {
    registerDir(repo, { explicit: true });
  }
  if (config.autoDiscoverFromAgents !== false) {
    for (const cwd of discoveredCwds || []) {
      registerDir(cwd, { explicit: false });
    }
  }

  if (candidateRoots.size === 0) {
    return {
      sourceId: 'git-local',
      adapter: id,
      label,
      status: 'skipped',
      gapCode: 'NO_REPOS',
      observations: [],
      discoveredCwds: [],
    };
  }

  const observations = [];
  const gapCodes = new Set();
  const sinceIso = new Date(startMs).toISOString();
  const untilIso = new Date(endMs).toISOString();
  const timeoutMs = Number(config.timeoutMs) > 0 ? Number(config.timeoutMs) : DEFAULT_GIT_TIMEOUT_MS;

  for (const [logicalKey, entry] of candidateRoots.entries()) {
    const { repoRoot, statusRoot, displayName } = entry;
    const gitExecDir = fs.existsSync(repoRoot) ? repoRoot : statusRoot;
    if (!fs.existsSync(gitExecDir)) continue;
    const projectName = displayName || deriveProjectName(repoRoot);
    const projectAlias = projectAliases[repoRoot] || projectAliases[statusRoot] || projectAliases[projectName] || null;
    const selfIds = resolveRepoSelfIdentities(gitExecDir, config.authors);

    try {
      const raw = runGit(
        gitExecDir,
        [
          'log',
          '--all',
          `--since=${sinceIso}`,
          `--until=${untilIso}`,
          '--format=%x1e%H%x1f%an%x1f%ae%x1f%at%x1f%s',
          '--shortstat',
        ],
        timeoutMs
      );

      const commits = parseGitLogOutput(raw);
      const seenOids = new Set();

      for (const commit of commits) {
        if (seenOids.has(commit.oid)) continue;
        seenOids.add(commit.oid);
        if (!isTimestampInRange(commit.authorAtMs, startMs, endMs)) continue;

        const hasSelfIdentity = selfIds.size > 0;
        const isSelf =
          hasSelfIdentity &&
          (selfIds.has(commit.authorEmail.toLowerCase()) || selfIds.has(commit.authorName.toLowerCase()));
        if (hasSelfIdentity && !isSelf && !config.includeOthers) continue;

        const cleanSubject = sanitizeText(commit.subject, {
          maxLength: 160,
          redactPatterns: privacy.redactPatterns,
          redactPrivateIps: privacy.redactPrivateIps,
        }).text;
        if (!cleanSubject) continue;

        const actor = hasSelfIdentity ? (isSelf ? 'self' : 'other') : 'unknown';

        observations.push({
          objectKey: `git:${logicalKey}:commit:${commit.oid}`,
          generation: 'v1',
          kind: 'git.commit',
          eventAt: commit.authorAtMs,
          eventDay: formatLocalDay(commit.authorAtMs),
          actor,
          projectName,
          projectRoot: repoRoot,
          projectAlias,
          label: cleanSubject,
          detail: commit.statLine ? `已提交 (${commit.oid.slice(0, 7)}, ${commit.statLine})` : `已提交 (${commit.oid.slice(0, 7)})`,
          meta: {
            oid: commit.oid,
            shortOid: commit.oid.slice(0, 7),
            stat: commit.statLine || null,
          },
          scope: 'private',
        });
      }

      if (config.includeDirtyStatus !== false && isTimestampInRange(nowMs, startMs, endMs)) {
        const dirty = inspectDirtyStatus(fs.existsSync(statusRoot) ? statusRoot : gitExecDir);
        if (dirty) {
          const day = formatLocalDay(nowMs);
          observations.push({
            objectKey: `git:${logicalKey}:dirty:${day}`,
            generation: `${dirty.staged}:${dirty.unstaged}:${dirty.untracked}`,
            kind: 'git.dirty',
            eventAt: nowMs,
            eventDay: day,
            actor: 'self',
            projectName,
            projectRoot: repoRoot,
            projectAlias,
            label: `工作区存在未提交改动 (${dirty.total} 项)`,
            detail: `暂存 ${dirty.staged} / 未暂存 ${dirty.unstaged} / 未跟踪 ${dirty.untracked}（仅状态快照，未读取内容）`,
            meta: dirty,
            scope: 'private',
          });
        }
      }
    } catch (err) {
      const stderr = String(err?.stderr || err?.message || '');
      if (!/does not have any commits yet/i.test(stderr)) {
        gapCodes.add('PARTIAL');
      }
    }
  }

  return {
    sourceId: 'git-local',
    adapter: id,
    label,
    status: gapCodes.size > 0 ? 'partial' : 'ok',
    gapCode: gapCodes.size > 0 ? [...gapCodes][0] : null,
    observations,
    discoveredCwds: [],
  };
}
