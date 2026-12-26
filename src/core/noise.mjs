import os from 'node:os';
import path from 'node:path';
import { canonicalPathKey } from './paths.mjs';

const ORCA_WORKER_PROMPT_PATTERNS = [
  /^You are working inside Orca,\s*a multi-agent IDE\.\s*You are a dispatched worker\b/i,
  /^You are working inside Orca,\s*a multi-agent IDE\./i,
  /^\[Orca:\s*your other chats active/i,
  /^\[Orca:\s*if you asked your owner/i,
];

const INTERNAL_UTILITY_PROMPT_PATTERNS = [
  /^Generate a short git branch name that summarizes\b/i,
  /^You are a strictly read-only,\s*tool-less\b/i,
  /^Summarize this conversation in a short title\b/i,
];

const AUTOMATED_TEMP_PATH_PATTERNS = [
  /[/\\]orca-quota-warmup-/i,
  /[/\\]vu-qreader-/i,
  /[/\\]antigravity-warmup-/i,
];

const ORCA_BOT_HOME_RE = /[/\\]\.orca[/\\]bots([/\\]|$)/i;

export function isAutomatedUtilityPath(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return false;
  return AUTOMATED_TEMP_PATH_PATTERNS.some((re) => re.test(rawPath));
}

export function isOrcaBotHome(rawPath) {
  if (!rawPath || typeof rawPath !== 'string') return false;
  return ORCA_BOT_HOME_RE.test(rawPath);
}

/**
 * Classify whether an AI session is:
 * - 'utility': automated helper/warmup/branch-namer/temp run (drop completely, do not harvest CWD)
 * - 'orchestrated_worker': sub-worker spawned by an orchestrator like Orca
 *   (skip duplicate session observation by default, but still harvest non-temp CWD for Git discovery)
 * - 'user': direct user work session
 */
export function classifySessionNoise({ title = '', preview = '', cwd = '', originator = '' } = {}) {
  const headTitle = String(title || '').trim();
  const headPreview = String(preview || '').trim();

  if (isAutomatedUtilityPath(cwd)) {
    return { kind: 'utility', reason: 'automated_temp_path' };
  }

  for (const re of INTERNAL_UTILITY_PROMPT_PATTERNS) {
    if (re.test(headTitle) || re.test(headPreview)) {
      return { kind: 'utility', reason: 'internal_utility_prompt' };
    }
  }

  if (isOrcaBotHome(cwd)) {
    return { kind: 'orchestrated_worker', reason: 'orca_bot_home' };
  }

  if (String(originator || '').toLowerCase() === 'orca_desktop') {
    return { kind: 'orchestrated_worker', reason: 'orca_originator' };
  }

  for (const re of ORCA_WORKER_PROMPT_PATTERNS) {
    if (re.test(headTitle) || re.test(headPreview)) {
      return { kind: 'orchestrated_worker', reason: 'orca_worker_prefix' };
    }
  }

  return { kind: 'user', reason: null };
}

export function shouldHarvestCwd(cwd, noiseKind) {
  if (!cwd) return false;
  if (noiseKind === 'utility') return false;
  if (isAutomatedUtilityPath(cwd) || isOrcaBotHome(cwd)) return false;
  const homeKey = canonicalPathKey(os.homedir());
  if (canonicalPathKey(cwd) === homeKey) return false;
  const tmpKey = canonicalPathKey(os.tmpdir());
  if (tmpKey && canonicalPathKey(cwd) === tmpKey) return false;
  // Also skip bare drive root
  if (path.dirname(cwd) === cwd) return false;
  return true;
}
