import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifySessionNoise, shouldHarvestCwd } from '../core/noise.mjs';
import { deriveProjectName, normalizeFsPath } from '../core/paths.mjs';
import { isPathExcluded, sanitizeTitle } from '../core/privacy.mjs';
import { formatLocalDay, isTimestampInRange, normalizeTimestampMs } from '../core/time.mjs';

export const id = 'claude-code';
export const label = 'Claude Code';

export function scan({ startMs, endMs, config = {}, privacy = {}, projectAliases = {} }) {
  const historyPath = config.historyPath
    ? normalizeFsPath(config.historyPath)
    : path.join(os.homedir(), '.claude', 'history.jsonl');

  if (!fs.existsSync(historyPath)) {
    return {
      sourceId: 'claude-code-local',
      adapter: id,
      label,
      status: 'skipped',
      gapCode: 'NOT_FOUND',
      observations: [],
      discoveredCwds: [],
    };
  }

  let content;
  try {
    content = fs.readFileSync(historyPath, 'utf8');
  } catch (err) {
    return {
      sourceId: 'claude-code-local',
      adapter: id,
      label,
      status: 'partial',
      gapCode: 'DENIED',
      error: err.message,
      observations: [],
      discoveredCwds: [],
    };
  }

  const sessions = new Map();
  const discoveredCwds = new Set();

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }

    const ts = normalizeTimestampMs(obj.timestamp);
    if (!isTimestampInRange(ts, startMs, endMs)) continue;

    const projectRoot = normalizeFsPath(obj.project || '');
    if (projectRoot && isPathExcluded(projectRoot, privacy.excludePaths)) continue;

    const sessionId = obj.sessionId || `${projectRoot}:${formatLocalDay(ts)}`;
    const existing = sessions.get(sessionId);
    const display = typeof obj.display === 'string' ? obj.display : '';
    if (!existing) {
      sessions.set(sessionId, {
        sessionId,
        projectRoot,
        firstDisplay: display,
        lastTs: ts,
        count: 1,
      });
    } else {
      existing.count++;
      if (ts > existing.lastTs) existing.lastTs = ts;
      if (!existing.firstDisplay && display) existing.firstDisplay = display;
    }
  }

  const observations = [];
  const includeWorkers = Boolean(config.includeOrchestratedWorkers);
  let filteredWorkers = 0;

  for (const item of sessions.values()) {
    const noise = classifySessionNoise({
      title: item.firstDisplay,
      cwd: item.projectRoot,
    });
    if (noise.kind === 'utility') continue;
    if (shouldHarvestCwd(item.projectRoot, noise.kind)) {
      discoveredCwds.add(item.projectRoot);
    }
    if (noise.kind === 'orchestrated_worker' && !includeWorkers) {
      filteredWorkers++;
      continue;
    }

    const title = sanitizeTitle(item.firstDisplay || 'Claude Code 会话', {
      maxLength: 140,
      redactPatterns: privacy.redactPatterns,
      redactPrivateIps: privacy.redactPrivateIps,
    });
    if (!title) continue;
    const projectName = item.projectRoot ? deriveProjectName(item.projectRoot) : 'general';
    observations.push({
      objectKey: `claude:session:${item.sessionId}`,
      generation: `${item.lastTs}:${item.count}`,
      kind: 'agent.session',
      eventAt: item.lastTs,
      eventDay: formatLocalDay(item.lastTs),
      actor: 'self',
      projectName,
      projectRoot: item.projectRoot || null,
      projectAlias: projectAliases[item.projectRoot] || projectAliases[projectName] || null,
      label: title,
      detail: `Claude Code 会话 (${item.count} 条提问)`,
      meta: {
        sessionId: item.sessionId,
        promptCount: item.count,
      },
      scope: 'private',
    });
  }

  return {
    sourceId: 'claude-code-local',
    adapter: id,
    label,
    status: 'ok',
    gapCode: null,
    filteredWorkers,
    observations,
    discoveredCwds: [...discoveredCwds],
  };
}
