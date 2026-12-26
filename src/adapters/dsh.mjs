import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { classifySessionNoise, shouldHarvestCwd } from '../core/noise.mjs';
import { deriveProjectName, normalizeFsPath } from '../core/paths.mjs';
import { isPathExcluded, sanitizeTitle } from '../core/privacy.mjs';
import { formatLocalDay, isTimestampInRange, normalizeTimestampMs } from '../core/time.mjs';

export const id = 'dsh';
export const label = 'dsh (DeepSeek Harness)';

const MAX_COMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_DECOMPRESSED_BYTES = 64 * 1024 * 1024;

function extractTextFromUserContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts = [];
    for (const item of content) {
      if (typeof item === 'string') parts.push(item);
      else if (item && typeof item.text === 'string') parts.push(item.text);
    }
    return parts.join(' ');
  }
  if (content && typeof content.text === 'string') return content.text;
  return '';
}

function parseDshSessionFile(zstdPath, { startMs, endMs, privacy, includeWorkers = false }) {
  if (typeof zlib.zstdDecompressSync !== 'function') {
    return { gapCode: 'UNSUPPORTED_RUNTIME', observation: null, cwd: null };
  }

  const stat = fs.statSync(zstdPath);
  if (stat.size > MAX_COMPRESSED_BYTES) {
    return { gapCode: 'LIMIT', observation: null, cwd: null };
  }

  const rawBuf = fs.readFileSync(zstdPath);
  let decompressed;
  try {
    decompressed = zlib.zstdDecompressSync(rawBuf, { maxOutputLength: MAX_DECOMPRESSED_BYTES });
  } catch (err) {
    const isLimit = /maxOutputLength|length/i.test(err.message || '');
    return { gapCode: isLimit ? 'LIMIT' : 'CORRUPT', observation: null, cwd: null };
  }

  const text = decompressed.toString('utf8');
  let sessionId = path.basename(path.dirname(zstdPath)).replace(/^session-/, '');
  let cwd = '';
  let latestTitle = '';
  let firstUserText = '';
  let inRangeUserText = '';
  let lastInRangeTime = null;
  let userTurnCountInRange = 0;

  for (const line of text.split(/\r?\n/)) {
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    const evTime = normalizeTimestampMs(obj.time ?? obj.createdAt);
    if (evTime && isTimestampInRange(evTime, startMs, endMs)) {
      if (!lastInRangeTime || evTime > lastInRangeTime) lastInRangeTime = evTime;
    }

    if (obj.type === 'session') {
      if (obj.id) sessionId = obj.id;
      if (obj.cwd) cwd = normalizeFsPath(obj.cwd);
    } else if (obj.type === 'session/title' && obj.data?.title) {
      latestTitle = String(obj.data.title);
    } else if (obj.type === 'user/message') {
      const msgText = extractTextFromUserContent(obj.data?.content);
      if (msgText && !firstUserText) firstUserText = msgText;
      if (evTime && isTimestampInRange(evTime, startMs, endMs)) {
        userTurnCountInRange++;
        if (msgText && !inRangeUserText) inRangeUserText = msgText;
      }
    }
  }

  // Fallback: if file mtime is in range and no event timestamp matched (e.g. metadata-only), check stat.mtimeMs
  if (!lastInRangeTime) {
    return { gapCode: null, observation: null, cwd };
  }

  if (cwd && isPathExcluded(cwd, privacy.excludePaths)) {
    return { gapCode: null, observation: null, cwd: null, filteredWorker: false };
  }

  const rawLabel = latestTitle || inRangeUserText || firstUserText || 'dsh 会话';
  const noise = classifySessionNoise({ title: rawLabel, preview: firstUserText, cwd });
  if (noise.kind === 'utility') {
    return { gapCode: null, observation: null, cwd: null, filteredWorker: false };
  }

  const harvestableCwd = shouldHarvestCwd(cwd, noise.kind) ? cwd : null;
  if (noise.kind === 'orchestrated_worker' && !includeWorkers) {
    return { gapCode: null, observation: null, cwd: harvestableCwd, filteredWorker: true };
  }

  const chosenLabel = sanitizeTitle(rawLabel, {
    maxLength: 140,
    redactPatterns: privacy.redactPatterns,
    redactPrivateIps: privacy.redactPrivateIps,
  });

  if (!chosenLabel) {
    return { gapCode: null, observation: null, cwd: harvestableCwd, filteredWorker: false };
  }

  const projectName = cwd ? deriveProjectName(cwd) : 'general';
  return {
    gapCode: null,
    cwd: harvestableCwd,
    filteredWorker: false,
    observation: {
      objectKey: `dsh:session:${sessionId}`,
      generation: String(lastInRangeTime),
      kind: 'agent.session',
      eventAt: lastInRangeTime,
      eventDay: formatLocalDay(lastInRangeTime),
      actor: 'self',
      projectName,
      projectRoot: cwd || null,
      label: chosenLabel,
      detail: `dsh 会话${userTurnCountInRange > 0 ? ` (${userTurnCountInRange} 轮对话)` : ''}`,
      meta: {
        sessionId,
        userTurnCount: userTurnCountInRange,
      },
      scope: 'private',
    },
  };
}

export function scan({ startMs, endMs, config = {}, privacy = {}, projectAliases = {} }) {
  const dshRoot = config.dshDir
    ? normalizeFsPath(config.dshDir)
    : path.join(os.homedir(), '.dsh');
  const sessionsRoot = path.join(dshRoot, 'sessions');

  if (!fs.existsSync(sessionsRoot)) {
    return {
      sourceId: 'dsh-local',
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
  const gapCodes = new Set();
  const includeWorkers = Boolean(config.includeOrchestratedWorkers);
  let filteredWorkers = 0;

  let projectDirs;
  try {
    projectDirs = fs.readdirSync(sessionsRoot, { withFileTypes: true });
  } catch (err) {
    return {
      sourceId: 'dsh-local',
      adapter: id,
      label,
      status: 'partial',
      gapCode: 'DENIED',
      error: err.message,
      observations: [],
      discoveredCwds: [],
    };
  }

  for (const projDir of projectDirs) {
    if (!projDir.isDirectory()) continue;
    const projPath = path.join(sessionsRoot, projDir.name);
    let sessionDirs;
    try {
      sessionDirs = fs.readdirSync(projPath, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const sessDir of sessionDirs) {
      if (!sessDir.isDirectory()) continue;
      const zstdPath = path.join(projPath, sessDir.name, 'session.v4.jsonl.zstd');
      if (!fs.existsSync(zstdPath)) continue;

      let stat;
      try {
        stat = fs.statSync(zstdPath);
      } catch {
        continue;
      }
      if (!stat.isFile()) {
        gapCodes.add('CORRUPT');
        continue;
      }

      // Fast pre-filter: a session file untouched before startMs cannot contain events inside [startMs, endMs)
      if (stat.mtimeMs < startMs) continue;

      let parsed;
      try {
        parsed = parseDshSessionFile(zstdPath, { startMs, endMs, privacy, includeWorkers });
      } catch (err) {
        if (err?.code === 'ENOENT') continue;
        gapCodes.add(err?.code === 'EACCES' || err?.code === 'EPERM' ? 'DENIED' : 'CORRUPT');
        continue;
      }
      if (parsed.gapCode) gapCodes.add(parsed.gapCode);
      if (parsed.filteredWorker) filteredWorkers++;
      if (parsed.cwd) discoveredCwds.add(parsed.cwd);
      if (parsed.observation) {
        const obs = parsed.observation;
        obs.projectAlias = projectAliases[obs.projectRoot] || projectAliases[obs.projectName] || null;
        observations.push(obs);
      }
    }
  }

  const firstGap = gapCodes.size > 0 ? [...gapCodes][0] : null;
  return {
    sourceId: 'dsh-local',
    adapter: id,
    label,
    status: firstGap ? 'partial' : 'ok',
    gapCode: firstGap,
    filteredWorkers,
    observations,
    discoveredCwds: [...discoveredCwds],
  };
}
