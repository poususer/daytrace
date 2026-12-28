import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { collectReadOnlySources } from './brief.mjs';
import { Ledger, readBookConfig, readSettings, writeBookConfig } from './ledger.mjs';
import {
  canonicalPathKey,
  ensurePrivateDir,
  getDataRoot,
  getLedgerPath,
  getTemplatesDir,
  normalizeFsPath,
} from './paths.mjs';
import { sanitizeText, sanitizeTitle } from './privacy.mjs';
import { normalizeAudience, normalizeReader } from './reporter.mjs';
import {
  addDays,
  dayRangeMs,
  detectSleepGapBoundary,
  formatLocalDay,
  monthRangeDays,
  rangeDaysMs,
  weekRangeDays,
} from './time.mjs';

const MAX_CHECKPOINT_AGE_MS = 48 * 3600 * 1000;
const SLEEP_LOOKBACK_MS = 36 * 3600 * 1000;
const DEFAULT_MAX_BYTES = 12288;
const MAX_PROPOSAL_AGE_MS = 10 * 60 * 1000;
const RULE_VERSION = 'company/1';

export class DaytraceError extends Error {
  constructor(code, message, exitCode = 2, details = null) {
    super(message);
    this.name = 'DaytraceError';
    this.code = code;
    this.exitCode = exitCode;
    this.details = details;
  }
}

export const DEFAULT_TEMPLATE = Object.freeze({
  v: 1,
  id: 'standard-3part',
  sections: Object.freeze([
    Object.freeze({ slot: 'accepted', title: '已验收成果' }),
    Object.freeze({ slot: 'progress', title: '推进中' }),
    Object.freeze({ slot: 'riskNext', title: '风险与下步' }),
  ]),
  maxItems: 8,
  maxChars: 1200,
});

const REQUIRED_SLOTS = ['accepted', 'progress', 'riskNext'];
const ALLOWED_TEMPLATE_KEYS = new Set(['v', 'id', 'sections', 'maxItems', 'maxChars']);
const ALLOWED_SECTION_KEYS = new Set(['slot', 'title']);
const FORBIDDEN_TEMPLATE_TITLE_RE =
  /(?:全部完成|已全部上线|100%\s*完成|<script|javascript:|https?:\/\/|file:\/\/|[A-Za-z]:\\|\{\{|\$\{)/i;

const COMMIT_PREFIX_RE = /^(?:feat|fix|chore|refactor|docs|test|style|perf|ci|build|revert)(?:\([^)]*\))?!?:\s*/i;
const INTERNAL_ID_RE = /\b(?:obs|fct|rev|wrk|chk|rep)_[a-z0-9]{4,}\b|(?<![A-Za-z0-9])#\d{2,}\b|\bc\d{1,3}\b/i;
const FILLER_PHRASE_RE =
  /^(?:持续推进(?:中)?|推进中|相关工作|日常开发|处理了?一些问题|优化了?一些(?:东西|内容)|做了?点改动|常规维护)$/i;
const UNBACKED_ACCEPTED_RE = /(?:已(?:经)?(?:线上)?验收|已(?:经)?(?:全量)?上线|全面完成|正式上线|全部完成|已发版验收)/;
const METRIC_CLAIM_RE = /(\d+(?:\.\d+)?)\s*(%|倍|小时|人天|天|ms|毫秒|秒)/gi;
const LOCAL_ONLY_QUALIFIER_RE = /(?:仅本地|本机|小样|小文件|本地单测|尚未上线|未发灰度|未上线|未验证|测试环境)/;
const ROLLBACK_OR_BLOCK_RE = /(?:已回滚|回滚|已撤回|revert|阻塞|故障|异常.*(?:回滚|撤回)|压测.*超时.*暂停)/i;
const PRAGMATIC_ORCA_ACCEPT_RE =
  /(?:线上.*(?:验收|通过|冒烟.*(?:PASS|通过))|公网冒烟.*(?:PASS|通过)|真机冒烟.*(?:PASS|通过)|已上线验收|验收通过)/i;

function cleanSafe(text, privacy, maxLength = 240) {
  return sanitizeText(text || '', {
    maxLength,
    redactPatterns: privacy?.redactPatterns || [],
    redactPrivateIps: privacy?.redactPrivateIps !== false,
    stripPaths: true,
  }).text;
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str), 'utf8').digest('hex');
}

function isBotOrGenericProject(name) {
  const n = String(name || '').trim().toLowerCase();
  return !n || n === 'general' || n === '通用' || n === 'orca' || n.startsWith('orca:');
}

export function validateTemplate(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new DaytraceError('INVALID_TEMPLATE', 'Template must be a JSON object.', 2);
  }
  for (const k of Object.keys(raw)) {
    if (!ALLOWED_TEMPLATE_KEYS.has(k)) {
      throw new DaytraceError('UNSUPPORTED_FIELD', `Template contains unsupported field "${k}".`, 2, { field: k });
    }
  }
  if (raw.v !== 1) {
    throw new DaytraceError('INVALID_TEMPLATE', `Unsupported template version "${raw.v}". Expected 1.`, 2);
  }
  const id = String(raw.id || '').trim();
  if (!/^[a-z0-9][a-z0-9_-]{1,39}$/.test(id)) {
    throw new DaytraceError(
      'INVALID_TEMPLATE',
      `Invalid template id "${raw.id}". Use 2-40 lowercase letters, digits, hyphens, or underscores.`,
      2
    );
  }
  if (!Array.isArray(raw.sections) || raw.sections.length !== 3) {
    throw new DaytraceError(
      'INVALID_TEMPLATE',
      'Template sections must contain exactly 3 slots: accepted, progress, riskNext.',
      2
    );
  }
  const seenSlots = new Set();
  const normalizedSections = [];
  for (const sec of raw.sections) {
    if (!sec || typeof sec !== 'object' || Array.isArray(sec)) {
      throw new DaytraceError('INVALID_TEMPLATE', 'Each template section must be an object.', 2);
    }
    for (const k of Object.keys(sec)) {
      if (!ALLOWED_SECTION_KEYS.has(k)) {
        throw new DaytraceError('UNSUPPORTED_FIELD', `Template section contains unsupported field "${k}".`, 2, {
          field: k,
        });
      }
    }
    const slot = String(sec.slot || '').trim();
    if (!REQUIRED_SLOTS.includes(slot) || seenSlots.has(slot)) {
      throw new DaytraceError('INVALID_TEMPLATE', `Invalid or duplicate section slot "${sec.slot}".`, 2);
    }
    seenSlots.add(slot);
    const title = String(sec.title || '').trim();
    if (!title || title.length > 24 || /[\r\n]/.test(title) || FORBIDDEN_TEMPLATE_TITLE_RE.test(title)) {
      throw new DaytraceError('INVALID_TEMPLATE', `Invalid or unsafe section title "${sec.title}".`, 2);
    }
    normalizedSections.push({ slot, title });
  }
  const maxItems = raw.maxItems !== undefined ? Number(raw.maxItems) : 8;
  const maxChars = raw.maxChars !== undefined ? Number(raw.maxChars) : 1200;
  if (!Number.isInteger(maxItems) || maxItems < 1 || maxItems > 20) {
    throw new DaytraceError('INVALID_TEMPLATE', 'Template maxItems must be an integer between 1 and 20.', 2);
  }
  if (!Number.isInteger(maxChars) || maxChars < 120 || maxChars > 4000) {
    throw new DaytraceError('INVALID_TEMPLATE', 'Template maxChars must be an integer between 120 and 4000.', 2);
  }
  const normalized = { v: 1, id, sections: normalizedSections, maxItems, maxChars };
  return {
    template: normalized,
    digest: sha256Hex(JSON.stringify(normalized)).slice(0, 16),
  };
}

export function listTemplates(dataRoot = getDataRoot()) {
  const dir = getTemplatesDir(dataRoot);
  const items = [
    {
      id: DEFAULT_TEMPLATE.id,
      builtin: true,
      sections: DEFAULT_TEMPLATE.sections,
      maxItems: DEFAULT_TEMPLATE.maxItems,
      maxChars: DEFAULT_TEMPLATE.maxChars,
      digest: sha256Hex(JSON.stringify(DEFAULT_TEMPLATE)).slice(0, 16),
    },
  ];
  if (fs.existsSync(dir)) {
    for (const file of fs.readdirSync(dir).sort()) {
      if (!file.endsWith('.json')) continue;
      const fullPath = path.join(dir, file);
      try {
        const raw = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
        const { template, digest } = validateTemplate(raw);
        if (template.id !== DEFAULT_TEMPLATE.id) {
          items.push({ ...template, builtin: false, digest });
        }
      } catch {
        // Ignore broken files during listing; loadTemplate fails closed on broken target
      }
    }
  }
  return { templates: items };
}

export function loadTemplate(templateId, dataRoot = getDataRoot()) {
  const id = String(templateId || DEFAULT_TEMPLATE.id).trim();
  if (!id || id === DEFAULT_TEMPLATE.id) {
    return {
      template: DEFAULT_TEMPLATE,
      digest: sha256Hex(JSON.stringify(DEFAULT_TEMPLATE)).slice(0, 16),
    };
  }
  if (!/^[a-z0-9][a-z0-9_-]{1,39}$/.test(id)) {
    throw new DaytraceError('INVALID_TEMPLATE', `Invalid template id "${id}".`, 2);
  }
  const filePath = path.join(getTemplatesDir(dataRoot), `${id}.json`);
  if (!fs.existsSync(filePath)) {
    throw new DaytraceError('TEMPLATE_NOT_FOUND', `Template "${id}" not found.`, 2);
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    throw new DaytraceError('INVALID_TEMPLATE', `Template "${id}" is not valid JSON: ${err.message}`, 2);
  }
  const validated = validateTemplate(raw);
  if (validated.template.id !== id) {
    throw new DaytraceError('INVALID_TEMPLATE', `Template file "${id}.json" id mismatch.`, 2);
  }
  return validated;
}

export function checkTemplateFile(filePath) {
  const resolved = normalizeFsPath(filePath);
  if (!resolved || !fs.existsSync(resolved)) {
    throw new DaytraceError('TEMPLATE_NOT_FOUND', `Template file not found: ${filePath}`, 2);
  }
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
  } catch (err) {
    throw new DaytraceError('INVALID_TEMPLATE', `Invalid JSON in template file: ${err.message}`, 2);
  }
  return validateTemplate(raw);
}

export function importTemplateFile(filePath, dataRoot = getDataRoot()) {
  const { template, digest } = checkTemplateFile(filePath);
  if (template.id === DEFAULT_TEMPLATE.id) {
    throw new DaytraceError('INVALID_TEMPLATE', `Cannot overwrite built-in template "${DEFAULT_TEMPLATE.id}".`, 2);
  }
  const dir = getTemplatesDir(dataRoot);
  ensurePrivateDir(dir);
  const outPath = path.join(dir, `${template.id}.json`);
  fs.writeFileSync(outPath, JSON.stringify(template, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
  return { id: template.id, digest, template };
}

export function setDefaultCompanyTemplate({ bookId, dataRoot = getDataRoot(), templateId }) {
  const targetId = templateId === 'reset' || !templateId ? DEFAULT_TEMPLATE.id : String(templateId).trim();
  const { template, digest } = loadTemplate(targetId, dataRoot);
  const cfg = readBookConfig(bookId, dataRoot);
  cfg.company = { ...(cfg.company || {}), defaultTemplate: template.id };
  writeBookConfig(cfg, bookId, dataRoot);
  return { bookId, defaultTemplate: template.id, digest };
}

export function updateCompanyRepoAllowlist({ bookId, dataRoot = getDataRoot(), repoPath, action }) {
  const normalized = normalizeFsPath(repoPath);
  if (!normalized) throw new DaytraceError('INVALID_ARGUMENT', 'Repository path is required.', 2);
  const cfg = readBookConfig(bookId, dataRoot);
  const current = new Map();
  for (const r of cfg.company?.repoAllowlist || []) {
    const key = canonicalPathKey(r);
    if (key) current.set(key, normalizeFsPath(r));
  }
  const targetKey = canonicalPathKey(normalized);
  if (action === 'allow') {
    current.set(targetKey, normalized);
  } else {
    current.delete(targetKey);
  }
  cfg.company = { ...(cfg.company || {}), repoAllowlist: [...current.values()] };
  writeBookConfig(cfg, bookId, dataRoot);
  return { bookId, action, repoAllowlist: cfg.company.repoAllowlist };
}

function classifyFactCard(fact) {
  const combined = `${fact.summary || ''} ${fact.qualifier || ''}`;
  if (fact.stage === 'rolled_back' || fact.stage === 'blocked' || ROLLBACK_OR_BLOCK_RE.test(combined)) {
    return {
      slot: 'riskNext',
      maxStatus: fact.stage === 'rolled_back' ? 'rolled_back' : 'blocked',
      mustKeep: true,
    };
  }
  if (fact.source_type === 'manual_accept_v1') {
    return { slot: 'accepted', maxStatus: 'accepted', mustKeep: false };
  }
  if (fact.stage === 'verified' && !LOCAL_ONLY_QUALIFIER_RE.test(combined)) {
    return { slot: 'accepted', maxStatus: 'accepted', mustKeep: false };
  }
  if (fact.stage === 'verified') {
    return { slot: 'progress', maxStatus: 'verified', mustKeep: false };
  }
  if (fact.stage === 'decided') {
    return { slot: 'progress', maxStatus: 'decided', mustKeep: false };
  }
  return { slot: 'progress', maxStatus: fact.stage || 'committed', mustKeep: false };
}

function classifyEvidenceCard(obs) {
  const combined = `${obs.label || ''} ${obs.detail || ''}`;
  if (ROLLBACK_OR_BLOCK_RE.test(combined)) {
    return {
      slot: 'riskNext',
      maxStatus: /回滚|撤回|revert/i.test(combined) ? 'rolled_back' : 'blocked',
      mustKeep: true,
    };
  }
  // Pragmatic acceptance rule: Orca done item with explicit online/production acceptance remarks
  if (
    obs.kind === 'orca.item' &&
    /\(done\)/i.test(obs.detail || '') &&
    PRAGMATIC_ORCA_ACCEPT_RE.test(obs.detail || '') &&
    !LOCAL_ONLY_QUALIFIER_RE.test(combined)
  ) {
    return { slot: 'accepted', maxStatus: 'accepted', mustKeep: false };
  }
  if (obs.kind === 'meeting') {
    return { slot: 'progress', maxStatus: 'decided', mustKeep: false };
  }
  if (obs.kind === 'git.commit') {
    return { slot: 'progress', maxStatus: 'committed', mustKeep: false };
  }
  return { slot: 'progress', maxStatus: 'in_progress', mustKeep: false };
}

function matchesProjectScope(item, scopeProject) {
  if (!scopeProject) return true;
  if (item.project_id && scopeProject.id) {
    return item.project_id === scopeProject.id;
  }
  const itemRoot = item.projectRoot || item.project_root || null;
  const itemCanonical = item.project_canonical_key || (itemRoot ? canonicalPathKey(itemRoot) : '');
  if (itemCanonical && scopeProject.canonical_key) {
    return itemCanonical === scopeProject.canonical_key;
  }
  const names = [item.projectName, item.projectAlias, item.project_name, item.project_alias, item.project_slug]
    .filter(Boolean)
    .map((x) => String(x).trim().toLowerCase());
  const targets = [scopeProject.slug, scopeProject.name, scopeProject.public_alias]
    .filter(Boolean)
    .map((x) => String(x).trim().toLowerCase());
  return names.some((n) => targets.includes(n));
}

function checkSafeModeGuard(dataRoot, allowInSafeMode = false) {
  const settings = readSettings(dataRoot);
  if (settings.safeMode && !allowInSafeMode) {
    throw new DaytraceError(
      'SAFE_MODE_ACTIVE',
      'Safe mode is active (mode safe). Model drafting, templates, and archive writes are paused; run "mode normal" to re-enable.',
      3
    );
  }
}

export function buildCompanyBrief({
  bookId = 'work',
  dataRoot = getDataRoot(),
  period = 'day',
  anchorDay = null,
  startDay = null,
  endDay = null,
  audience = 'wechat',
  reader = 'general',
  project = null,
  templateId = null,
  sources = null,
  eventsFile = null,
  repos = [],
  runScan = true,
  maxBytes = DEFAULT_MAX_BYTES,
  nowMs = Date.now(),
  allowInSafeMode = false,
} = {}) {
  checkSafeModeGuard(dataRoot, allowInSafeMode);

  const safeAudience = normalizeAudience(audience);
  const safeReader = normalizeReader(reader);
  if (safeAudience === 'personal') {
    throw new DaytraceError(
      'PRIVACY_DENIED',
      'Company profile refuses "personal" audience. Use personal archive or offline export instead.',
      3
    );
  }

  const cfg = readBookConfig(bookId, dataRoot);
  if (cfg.allowExternalExport === false || cfg.bookId === 'personal') {
    throw new DaytraceError(
      'PRIVACY_DENIED',
      `Book "${cfg.bookId}" is blocked from company external export (book-level privacy guard).`,
      3
    );
  }

  if ((startDay && !endDay) || (!startDay && endDay)) {
    throw new DaytraceError('INVALID_RANGE', 'Both --from and --to must be provided together.', 2);
  }
  if (startDay && endDay && String(startDay) > String(endDay)) {
    throw new DaytraceError('INVALID_RANGE', `Invalid date range: --from (${startDay}) > --to (${endDay}).`, 2);
  }

  const parsedBudget = maxBytes === undefined || maxBytes === null ? DEFAULT_MAX_BYTES : Number(maxBytes);
  if (!Number.isFinite(parsedBudget) || parsedBudget < 512) {
    throw new DaytraceError('INVALID_BUDGET', `Invalid --max-bytes "${maxBytes}". Must be >= 512.`, 2);
  }
  const budget = Math.floor(parsedBudget);

  const resolvedTemplateId = templateId || cfg.company?.defaultTemplate || DEFAULT_TEMPLATE.id;
  const { template, digest: templateDigest } = loadTemplate(resolvedTemplateId, dataRoot);

  const todayDay = formatLocalDay(nowMs);
  const effStartDay = startDay ? String(startDay) : null;
  const effEndDay = endDay ? String(endDay) : null;
  const hasExplicitRange = Boolean(effStartDay && effEndDay);
  const hasExplicitDay = Boolean(anchorDay);
  const resolvedAnchor = anchorDay || todayDay;
  const ledgerPath = getLedgerPath(cfg.bookId, dataRoot);
  const ledgerExists = fs.existsSync(ledgerPath);

  let latestCheckpoint = null;
  let scopedProject = null;
  let scopedFromLiveOnly = false;
  let suppressedKeys = new Set();
  let ledgerProjects = [];
  let confirmedFacts = [];
  let storedPendingObs = [];
  let windowInfo;
  let scanStartMs;
  let scanEndMs;
  let factStartDay;
  let factEndDay;

  // Company profile MUST fail closed if an existing ledger is unreadable (cannot verify tombstones/retractions)
  let ledger = null;
  if (ledgerExists) {
    try {
      ledger = new Ledger(cfg.bookId, dataRoot, { readOnly: true });
    } catch (err) {
      throw new DaytraceError(
        'LEDGER_UNREADABLE',
        `Existing ledger for "${cfg.bookId}" cannot be read; refusing company brief to protect suppression/retraction guarantees: ${err.message}`,
        6
      );
    }
  }

  try {
    if (ledger) {
      try {
        suppressedKeys = ledger.getSuppressedKeys({ includeConfirmed: true });
        ledgerProjects = ledger.listProjects(resolvedAnchor);
        if (project) {
          try {
            scopedProject = ledger.resolveProject(project);
          } catch (err) {
            if (/Ambiguous project/i.test(err.message)) {
              throw new DaytraceError('AMBIGUOUS_PROJECT', err.message, 2);
            }
            scopedProject = {
              id: null,
              slug: String(project).trim().toLowerCase(),
              name: String(project).trim(),
              public_alias: null,
              canonical_key: null,
            };
            scopedFromLiveOnly = true;
          }
        }
        if (period === 'day' && !hasExplicitDay && !hasExplicitRange) {
          const chk = ledger.getLatestCheckpoint('daily', nowMs);
          if (chk && nowMs - chk.cutoff_ms <= MAX_CHECKPOINT_AGE_MS) {
            latestCheckpoint = chk;
          }
        }
      } catch (err) {
        if (err instanceof DaytraceError) throw err;
        throw new DaytraceError(
          'LEDGER_UNREADABLE',
          `Failed reading suppression/fact state from "${cfg.bookId}" ledger: ${err.message}`,
          6
        );
      }
    } else if (project) {
      scopedProject = {
        id: null,
        slug: String(project).trim().toLowerCase(),
        name: String(project).trim(),
        public_alias: null,
        canonical_key: null,
      };
      scopedFromLiveOnly = true;
    }

    if (period === 'week') {
      const r = hasExplicitRange
        ? { startDay: effStartDay, endDay: effEndDay }
        : weekRangeDays(resolvedAnchor, cfg.weekStart ?? 1);
      const ms = rangeDaysMs(r.startDay, r.endDay);
      scanStartMs = ms.startMs;
      scanEndMs = ms.endMs;
      factStartDay = r.startDay;
      factEndDay = r.endDay;
      windowInfo = { mode: 'week', startDay: r.startDay, endDay: r.endDay };
    } else if (period === 'month') {
      const r = hasExplicitRange ? { startDay: effStartDay, endDay: effEndDay } : monthRangeDays(resolvedAnchor);
      const ms = rangeDaysMs(r.startDay, r.endDay);
      scanStartMs = ms.startMs;
      scanEndMs = ms.endMs;
      factStartDay = r.startDay;
      factEndDay = r.endDay;
      windowInfo = { mode: 'month', startDay: r.startDay, endDay: r.endDay };
    } else if (hasExplicitRange) {
      const ms = rangeDaysMs(effStartDay, effEndDay);
      scanStartMs = ms.startMs;
      scanEndMs = ms.endMs;
      factStartDay = effStartDay;
      factEndDay = effEndDay;
      windowInfo = { mode: 'custom_range', startDay: effStartDay, endDay: effEndDay };
    } else if (hasExplicitDay) {
      const ms = dayRangeMs(anchorDay);
      scanStartMs = ms.startMs;
      scanEndMs = ms.endMs;
      factStartDay = anchorDay;
      factEndDay = anchorDay;
      windowInfo = { mode: 'explicit_day', startDay: anchorDay, endDay: anchorDay };
    } else if (latestCheckpoint) {
      scanStartMs = latestCheckpoint.cutoff_ms;
      scanEndMs = nowMs + 1;
      factStartDay = addDays(formatLocalDay(latestCheckpoint.cutoff_ms), -1);
      factEndDay = todayDay;
      windowInfo = {
        mode: 'since_checkpoint',
        checkpointId: latestCheckpoint.id,
        startIso: new Date(latestCheckpoint.cutoff_ms).toISOString(),
        endIso: new Date(nowMs).toISOString(),
      };
    } else {
      scanStartMs = nowMs - SLEEP_LOOKBACK_MS;
      scanEndMs = nowMs + 1;
      factStartDay = addDays(todayDay, -1);
      factEndDay = todayDay;
      windowInfo = { mode: 'rolling', startDay: todayDay, endDay: todayDay };
    }

    if (ledger && !scopedFromLiveOnly) {
      let rawFacts = ledger.queryFactsByRange(factStartDay, factEndDay, {
        onlyReportable: true,
        includeRetracted: false,
        projectId: scopedProject?.id || null,
      });
      if (latestCheckpoint) {
        rawFacts = rawFacts.filter((f) => f.recorded_at >= latestCheckpoint.cutoff_ms);
      }
      confirmedFacts = rawFacts;

      storedPendingObs = ledger
        .listObservationsByTimeRange(scanStartMs, scanEndMs, { status: 'pending' })
        .map((o) => ({
          sourceId: o.source_id,
          adapter: o.adapter,
          objectKey: o.object_key,
          kind: o.kind,
          eventAt: o.event_at,
          eventDay: o.event_day,
          actor: o.actor || 'unknown',
          project_id: o.project_id,
          project_canonical_key: o.project_canonical_key || null,
          projectRoot: o.project_root || null,
          projectName: o.project_name || 'general',
          projectAlias: o.project_alias || null,
          label: o.label,
          detail: o.detail,
        }));
    }
  } finally {
    ledger?.close();
  }

  const live = runScan
    ? collectReadOnlySources({
        cfg,
        startMs: scanStartMs,
        endMs: scanEndMs,
        nowMs,
        sourceFilter: sources,
        eventsFile,
        extraRepos: repos,
      })
    : { observations: [], gaps: [] };

  // Optional allowlist filter when user explicitly populated company.repoAllowlist (default empty = blacklist mode)
  const allowlistKeys = new Set(
    [...(cfg.company?.repoAllowlist || []), ...repos.map(normalizeFsPath)]
      .map((r) => canonicalPathKey(r))
      .filter(Boolean)
  );
  const enforceAllowlist = (cfg.company?.repoAllowlist || []).length > 0;

  const mergedObsMap = new Map();
  let matchedLiveScopedProject = false;
  let excludedNonSelfCount = 0;

  for (const obs of [...live.observations, ...storedPendingObs]) {
    const k = `${obs.sourceId}::${obs.objectKey}`;
    if (suppressedKeys.has(k)) continue;
    if (!matchesProjectScope(obs, scopedProject)) continue;
    if (scopedFromLiveOnly) matchedLiveScopedProject = true;

    // Never attribute teammate or unknown-author commits to user deliverables in company profile
    if (obs.actor !== 'self') {
      excludedNonSelfCount++;
      continue;
    }
    // Drop git.dirty noise from company deliverables (uncommitted local scratch is not deliverable)
    if (obs.kind === 'git.dirty') continue;
    // Optional repo allowlist enforcement when configured
    if (enforceAllowlist && obs.adapter === 'git') {
      const obsKey = obs.projectRoot ? canonicalPathKey(obs.projectRoot) : '';
      if (!obsKey || !allowlistKeys.has(obsKey)) continue;
    }

    const prev = mergedObsMap.get(k);
    if (!prev || (obs.eventAt || 0) >= (prev.eventAt || 0)) {
      mergedObsMap.set(k, obs);
    }
  }

  if (scopedFromLiveOnly && !matchedLiveScopedProject) {
    throw new DaytraceError('PROJECT_NOT_FOUND', `Project not found: ${project}`, 2);
  }

  const allObs = [...mergedObsMap.values()].sort((a, b) => a.eventAt - b.eventAt);

  let activeObs = allObs;
  let previousSessionObs = [];
  if (windowInfo.mode === 'rolling') {
    const todayMs = dayRangeMs(todayDay);
    const activityTs = allObs.map((o) => o.eventAt);
    const gap = detectSleepGapBoundary(activityTs, nowMs);
    if (gap) {
      activeObs = allObs.filter((o) => o.eventAt >= gap.gapEndMs);
      const earlierGap = detectSleepGapBoundary(
        activityTs.filter((t) => t <= gap.gapStartMs),
        gap.gapStartMs
      );
      const prevStart = earlierGap ? earlierGap.gapEndMs : scanStartMs;
      previousSessionObs = allObs.filter((o) => o.eventAt >= prevStart && o.eventAt < gap.gapEndMs);
      const sessionStartDay = formatLocalDay(Math.min(gap.gapEndMs, todayMs.startMs));
      confirmedFacts = confirmedFacts.filter((f) => f.effective_day >= sessionStartDay);
      windowInfo = {
        mode: 'sleep_gap',
        startIso: new Date(gap.gapEndMs).toISOString(),
        endIso: new Date(nowMs).toISOString(),
        gapHours: gap.gapHours,
      };
    } else {
      activeObs = allObs.filter((o) => o.eventAt >= todayMs.startMs && o.eventAt < todayMs.endMs);
      confirmedFacts = confirmedFacts.filter((f) => f.effective_day === todayDay);
      windowInfo = { mode: 'calendar_day', startDay: todayDay, endDay: todayDay };
    }
  }

  const ledgerProjById = new Map();
  const ledgerProjByName = new Map();
  const ledgerProjByCanonical = new Map();
  for (const p of ledgerProjects) {
    ledgerProjById.set(p.id, p);
    if (p.canonical_key) ledgerProjByCanonical.set(p.canonical_key, p);
    if (p.name) ledgerProjByName.set(p.name.toLowerCase(), p);
  }

  const resolvePublicSubject = (item) => {
    const itemRoot = item.projectRoot || item.project_root || null;
    const itemCanonical = item.project_canonical_key || (itemRoot ? canonicalPathKey(itemRoot) : '');
    let matched = null;
    if (item.project_id && ledgerProjById.has(item.project_id)) {
      matched = ledgerProjById.get(item.project_id);
    } else if (itemCanonical && ledgerProjByCanonical.has(itemCanonical)) {
      matched = ledgerProjByCanonical.get(itemCanonical);
    } else if (!itemCanonical && item.projectName && ledgerProjByName.has(String(item.projectName).toLowerCase())) {
      matched = ledgerProjByName.get(String(item.projectName).toLowerCase());
    }

    const rawSubject =
      item.project_context_phrase ||
      matched?.active_context_phrase ||
      item.project_alias ||
      item.projectAlias ||
      matched?.public_alias ||
      (!isBotOrGenericProject(item.project_name || item.projectName)
        ? item.project_name || item.projectName
        : null);

    if (!rawSubject) return { subject: null, projectKey: null };
    const safeSubject = cleanSafe(rawSubject, cfg.privacy, 100);
    if (!safeSubject) return { subject: null, projectKey: null };
    const projectKey = matched?.id || (itemCanonical ? `root:${itemCanonical}` : `name:${safeSubject.toLowerCase()}`);
    return { subject: safeSubject, projectKey };
  };

  let safeProjectScope = null;
  if (scopedProject) {
    const ledgerMatch =
      (scopedProject.id && ledgerProjById.get(scopedProject.id)) ||
      (scopedProject.canonical_key && ledgerProjByCanonical.get(scopedProject.canonical_key)) ||
      null;
    const rawScopeSubject =
      ledgerMatch?.active_context_phrase ||
      scopedProject.public_alias ||
      ledgerMatch?.public_alias ||
      cleanSafe(scopedProject.name || scopedProject.slug || '', cfg.privacy, 100);
    safeProjectScope = cleanSafe(rawScopeSubject, cfg.privacy, 100) || null;
  }

  // Build candidate cards: confirmed facts first (rollbacks -> accepted -> newest), then live evidence
  const rawCards = [];

  const sortedFacts = [...confirmedFacts].sort((a, b) => {
    const ca = classifyFactCard(a);
    const cb = classifyFactCard(b);
    const prio = (c) => (c.mustKeep ? 0 : c.slot === 'accepted' ? 1 : 2);
    if (prio(ca) !== prio(cb)) return prio(ca) - prio(cb);
    const dayCmp = String(b.effective_day || '').localeCompare(String(a.effective_day || ''));
    if (dayCmp !== 0) return dayCmp;
    return (b.recorded_at || 0) - (a.recorded_at || 0);
  });

  for (const f of sortedFacts) {
    const cls = classifyFactCard(f);
    const { subject, projectKey } = resolvePublicSubject(f);
    const summary = cleanSafe(sanitizeTitle(f.summary, { maxLength: 320, redactPatterns: cfg.privacy?.redactPatterns }), cfg.privacy, 320);
    if (!summary) continue;
    rawCards.push({
      origin: 'fact',
      workKey: f.work_item_id || null,
      projectKey,
      project: subject,
      day: f.effective_day,
      sourceType: f.source_type || 'manual',
      actor: 'self',
      slot: cls.slot,
      maxStatus: cls.maxStatus,
      mustKeep: cls.mustKeep,
      summary,
      qualifier: f.qualifier ? cleanSafe(f.qualifier, cfg.privacy, 0) : null,
      nextStep: f.next_step ? cleanSafe(f.next_step, cfg.privacy, 200) : null,
    });
  }

  const sortedObs = [...activeObs].sort((a, b) => {
    const ca = classifyEvidenceCard(a);
    const cb = classifyEvidenceCard(b);
    const prio = (c) => (c.mustKeep ? 0 : c.slot === 'accepted' ? 1 : 2);
    if (prio(ca) !== prio(cb)) return prio(ca) - prio(cb);
    const kindPrio = { 'orca.item': 1, meeting: 2, 'git.commit': 3, 'orca.session': 4, 'agent.session': 5 };
    const ka = kindPrio[a.kind] ?? 6;
    const kb = kindPrio[b.kind] ?? 6;
    if (ka !== kb) return ka - kb;
    return (b.eventAt || 0) - (a.eventAt || 0);
  });

  for (const obs of sortedObs) {
    const cls = classifyEvidenceCard(obs);
    const { subject, projectKey } = resolvePublicSubject(obs);
    const label = cleanSafe(sanitizeTitle(obs.label, { maxLength: 200, redactPatterns: cfg.privacy?.redactPatterns }), cfg.privacy, 200);
    if (!label) continue;
    const detail = obs.detail
      ? cleanSafe(sanitizeTitle(obs.detail, { maxLength: 180, redactPatterns: cfg.privacy?.redactPatterns }), cfg.privacy, 180)
      : null;
    rawCards.push({
      origin: 'evidence',
      workKey: null,
      projectKey,
      project: subject,
      day: obs.eventDay || formatLocalDay(obs.eventAt),
      sourceType: obs.kind,
      actor: 'self',
      slot: cls.slot,
      maxStatus: cls.maxStatus,
      mustKeep: cls.mustKeep,
      summary: label,
      qualifier: detail && /结单备注:|超时|本地|灰度|回滚|阻塞/.test(detail) ? detail : null,
      nextStep: null,
    });
  }

  const asOf = new Date(nowMs).toISOString();
  const baseBrief = {
    v: 1,
    kind: 'company_brief',
    ruleVersion: RULE_VERSION,
    asOf,
    period,
    window: windowInfo,
    audience: safeAudience,
    reader: safeReader,
    scopeRef: safeProjectScope,
    templateRef: { id: template.id, digest: templateDigest },
    digest: '0'.repeat(64),
    cards: [],
    coverage: {
      gaps: [...live.gaps],
      truncatedCards: 0,
      excludedNonSelf: excludedNonSelfCount,
      previousSessionCount: previousSessionObs.length,
    },
    capabilities: ['compose'],
  };

  // Enforce fixed envelope budget
  if (Buffer.byteLength(JSON.stringify(baseBrief), 'utf8') + 1 > budget) {
    while (baseBrief.coverage.gaps.length > 0 && Buffer.byteLength(JSON.stringify(baseBrief), 'utf8') + 1 > budget) {
      baseBrief.coverage.gaps.pop();
    }
    const fixedBytes = Buffer.byteLength(JSON.stringify(baseBrief), 'utf8') + 1;
    if (fixedBytes > budget) {
      throw new DaytraceError('BUDGET_TOO_SMALL', `Company brief envelope (${fixedBytes}B) exceeds --max-bytes (${budget}B).`, 2);
    }
  }

  const droppedWorkKeys = new Set();
  let seq = 1;
  for (const item of rawCards) {
    if (item.workKey && droppedWorkKeys.has(item.workKey)) {
      baseBrief.coverage.truncatedCards++;
      continue;
    }
    const card = {
      ref: `c${seq}`,
      project: item.project,
      projectKey: item.projectKey,
      workKey: item.workKey,
      day: item.day,
      origin: item.origin,
      sourceType: item.sourceType,
      slot: item.slot,
      maxStatus: item.maxStatus,
      mustKeep: item.mustKeep,
      summary: item.summary,
      qualifier: item.qualifier,
      nextStep: item.nextStep,
    };
    baseBrief.cards.push(card);
    if (Buffer.byteLength(JSON.stringify(baseBrief), 'utf8') + 1 > budget) {
      baseBrief.cards.pop();
      if (item.workKey) droppedWorkKeys.add(item.workKey);
      baseBrief.coverage.truncatedCards++;
      continue;
    }
    seq++;
  }

  while (baseBrief.cards.length > 0 && Buffer.byteLength(JSON.stringify(baseBrief), 'utf8') + 1 > budget) {
    const popped = baseBrief.cards.pop();
    baseBrief.coverage.truncatedCards++;
    if (popped.workKey) {
      for (let i = baseBrief.cards.length - 1; i >= 0; i--) {
        if (baseBrief.cards[i].workKey === popped.workKey) {
          baseBrief.cards.splice(i, 1);
          baseBrief.coverage.truncatedCards++;
        }
      }
    }
  }

  // Compute deterministic digest (excludes volatile asOf only? No: binds window, scope, template, rules, cards, gaps)
  const digestPayload = {
    ruleVersion: RULE_VERSION,
    period,
    window: baseBrief.window,
    audience: safeAudience,
    reader: safeReader,
    scopeRef: safeProjectScope,
    templateRef: baseBrief.templateRef,
    cards: baseBrief.cards,
    gaps: baseBrief.coverage.gaps,
  };
  baseBrief.digest = sha256Hex(JSON.stringify(digestPayload));

  // Strip internal projectKey/workKey from model-facing output? Keep opaque hash keys for merge check while hiding raw IDs!
  const publicCards = baseBrief.cards.map((c) => ({
    ref: c.ref,
    project: c.project,
    day: c.day,
    origin: c.origin,
    sourceType: c.sourceType,
    slot: c.slot,
    maxStatus: c.maxStatus,
    mustKeep: c.mustKeep,
    summary: c.summary,
    qualifier: c.qualifier,
    nextStep: c.nextStep,
  }));

  return {
    brief: {
      ...baseBrief,
      cards: publicCards,
    },
    _internal: {
      cardsByRef: new Map(baseBrief.cards.map((c) => [c.ref, c])),
      template,
      privacy: cfg.privacy || {},
    },
  };
}

function extractNumbers(text) {
  const found = new Set();
  const str = String(text || '');
  METRIC_CLAIM_RE.lastIndex = 0;
  let m;
  while ((m = METRIC_CLAIM_RE.exec(str)) !== null) {
    found.add(`${m[1]}${m[2].toLowerCase()}`);
  }
  return found;
}

function buildNotices(brief) {
  const notices = [];
  if (brief.coverage.gaps.length > 0) {
    const srcNames = brief.coverage.gaps.map((g) => `${g.source}(${g.code})`).join('、');
    notices.push(`部分数据源暂未读到：${srcNames}，本稿仅基于已读取到的材料整理。`);
  }
  if (brief.coverage.truncatedCards > 0) {
    notices.push(`另有 ${brief.coverage.truncatedCards} 条次要记录因篇幅预算折起。`);
  }
  if (brief.coverage.previousSessionCount > 0) {
    notices.push(`另有 ${brief.coverage.previousSessionCount} 条昨晚深夜收尾记录已自动隔开，如需捎带可另行补入。`);
  }
  return notices;
}

function renderTemplateSections({ groupedBySlot, template, audience, period }) {
  const totalItems =
    groupedBySlot.accepted.length + groupedBySlot.progress.length + groupedBySlot.riskNext.length;
  if (totalItems === 0) {
    return '目前授权范围内没有查到可汇报记录。';
  }

  const maxTotal = Math.min(template.maxItems, period === 'day' ? 5 : template.maxItems);
  // Priority allocation: riskNext first, then accepted, then progress
  const kept = { accepted: [], progress: [], riskNext: [] };
  let remaining = maxTotal;
  for (const slot of ['riskNext', 'accepted', 'progress']) {
    for (const line of groupedBySlot[slot]) {
      if (remaining <= 0) break;
      kept[slot].push(line);
      remaining--;
    }
  }

  const emptyPlaceholder = {
    accepted: '暂无验收记录。',
    progress: '暂无其他推进记录。',
    riskNext: '未记录风险或下一步。',
  };

  const parts = [];
  for (const sec of template.sections) {
    const lines = kept[sec.slot];
    if (audience === 'feishu') {
      parts.push(`**${sec.title}**`);
      if (lines.length === 0) {
        parts.push(`- ${emptyPlaceholder[sec.slot]}`);
      } else {
        for (const l of lines) parts.push(`- ${l}`);
      }
    } else {
      parts.push(`【${sec.title}】`);
      if (lines.length === 0) {
        parts.push(emptyPlaceholder[sec.slot]);
      } else {
        lines.forEach((l, idx) => parts.push(`${idx + 1}. ${l}`));
      }
    }
    parts.push('');
  }

  let body = parts.join('\n').trim();
  if (body.length > template.maxChars) {
    // Drop lowest-priority progress items until within maxChars without cutting qualifiers mid-sentence
    while (kept.progress.length > 0 && body.length > template.maxChars) {
      kept.progress.pop();
      body = renderTemplateSections({
        groupedBySlot: kept,
        template: { ...template, maxChars: Number.MAX_SAFE_INTEGER },
        audience,
        period,
      });
    }
  }
  return body;
}

function stripCommitPrefix(text) {
  return String(text || '').replace(COMMIT_PREFIX_RE, '').trim();
}

export function buildDeterministicCompanyFallback(brief, template, privacy) {
  const grouped = { accepted: [], progress: [], riskNext: [] };
  const seenSummaries = new Set();

  for (const card of brief.cards) {
    const cleanObj = card.project ? `${card.project}：` : '';
    const cleanSum = cleanSafe(stripCommitPrefix(card.summary), privacy, 90);
    if (!cleanSum) continue;
    const dedupKey = `${card.slot}:${cleanObj}${cleanSum}`;
    if (seenSummaries.has(dedupKey)) continue;
    seenSummaries.add(dedupKey);

    let statusHint = '';
    if (card.slot === 'progress' && card.maxStatus === 'committed') {
      statusHint = '（已提交代码，待验证）';
    }
    const qual = card.qualifier ? `；${cleanSafe(card.qualifier, privacy, 0)}` : '';
    const next = card.nextStep ? `；下一步：${cleanSafe(card.nextStep, privacy, 100)}` : '';
    grouped[card.slot].push(`${cleanObj}${cleanSum}${statusHint}${qual}${next}`);
  }

  return renderTemplateSections({
    groupedBySlot: grouped,
    template,
    audience: brief.audience,
    period: brief.period,
  });
}

export function composeCompanyReport({
  proposal,
  bookId = 'work',
  dataRoot = getDataRoot(),
  period = 'day',
  anchorDay = null,
  startDay = null,
  endDay = null,
  audience = 'wechat',
  reader = 'general',
  project = null,
  templateId = null,
  sources = null,
  eventsFile = null,
  repos = [],
  runScan = true,
  maxBytes = DEFAULT_MAX_BYTES,
  nowMs = Date.now(),
} = {}) {
  checkSafeModeGuard(dataRoot, false);

  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) {
    throw new DaytraceError('INVALID_PROPOSAL', 'Proposal input must be a JSON object.', 2);
  }
  if (proposal.v !== 1) {
    throw new DaytraceError('INVALID_PROPOSAL', `Unsupported proposal version "${proposal.v}". Expected 1.`, 2);
  }

  const propAsOfMs = Date.parse(String(proposal.asOf || ''));
  if (!Number.isFinite(propAsOfMs)) {
    throw new DaytraceError('INVALID_PROPOSAL', 'Proposal is missing a valid ISO "asOf" timestamp.', 2);
  }
  if (propAsOfMs > nowMs + 60 * 1000) {
    throw new DaytraceError('STALE_PROPOSAL', 'Proposal "asOf" timestamp is in the future.', 4);
  }
  if (nowMs - propAsOfMs > MAX_PROPOSAL_AGE_MS) {
    throw new DaytraceError('STALE_PROPOSAL', 'Proposal is older than 10 minutes; regenerate brief first.', 4);
  }

  // Re-run read-only company brief at proposal.asOf to verify zero drift/retraction/permission change
  const { brief, _internal } = buildCompanyBrief({
    bookId,
    dataRoot,
    period,
    anchorDay,
    startDay,
    endDay,
    audience,
    reader,
    project,
    templateId,
    sources,
    eventsFile,
    repos,
    runScan,
    maxBytes,
    nowMs: propAsOfMs,
  });

  if (proposal.digest !== brief.digest) {
    throw new DaytraceError(
      'DIGEST_MISMATCH',
      'Underlying facts, permissions, or template changed since brief was generated; re-run brief before composing.',
      4
    );
  }

  const notices = buildNotices(brief);
  const fallbackBody = buildDeterministicCompanyFallback(brief, _internal.template, _internal.privacy);

  if (!Array.isArray(proposal.items)) {
    throw new DaytraceError('INVALID_PROPOSAL', 'Proposal "items" must be an array.', 2);
  }

  if (brief.cards.length === 0) {
    return {
      status: 'approved',
      body: '目前授权范围内没有查到可汇报记录。',
      notices,
      issues: [],
      capabilities: ['done'],
    };
  }

  const issues = [];
  const coveredRefs = new Set();
  const grouped = { accepted: [], progress: [], riskNext: [] };

  for (let i = 0; i < proposal.items.length; i++) {
    const item = proposal.items[i];
    if (!item || typeof item !== 'object') {
      issues.push({ index: i, code: 'INVALID_ITEM', message: 'Item must be an object.' });
      continue;
    }
    const refs = Array.isArray(item.refs) ? item.refs.map((r) => String(r).trim()).filter(Boolean) : [];
    if (refs.length === 0) {
      issues.push({ index: i, code: 'MISSING_REFS', message: 'Every item must cite at least one brief card ref.' });
      continue;
    }

    const cards = [];
    let invalidRef = false;
    for (const r of refs) {
      const c = _internal.cardsByRef.get(r);
      if (!c) {
        issues.push({ index: i, code: 'INVALID_REF', message: `Unknown card reference "${r}".` });
        invalidRef = true;
        break;
      }
      cards.push(c);
    }
    if (invalidRef) continue;

    // Cross-project merge guard
    const projectKeys = new Set(cards.map((c) => c.projectKey).filter(Boolean));
    if (projectKeys.size > 1) {
      issues.push({ index: i, code: 'CROSS_PROJECT_MERGE', message: 'Cannot merge cards from different projects.' });
      continue;
    }

    // Incompatible slot merge guard (cannot merge accepted with riskNext or progress)
    const slots = new Set(cards.map((c) => c.slot));
    if (slots.size > 1 && !(slots.size === 2 && slots.has('progress') && slots.has('riskNext'))) {
      issues.push({
        index: i,
        code: 'INCOMPATIBLE_STATUS_MERGE',
        message: 'Cannot merge accepted deliverables with unaccepted or rolled-back items.',
      });
      continue;
    }
    // If progress + riskNext merged together (e.g. same work item committed then rolled back), slot is ALWAYS riskNext!
    const finalSlot = slots.has('riskNext') ? 'riskNext' : slots.has('accepted') ? 'accepted' : 'progress';

    const rawObj = String(item.object || '').trim();
    const rawChange = String(item.change || '').trim();
    if (/[\r\n]/.test(rawObj) || /[\r\n]/.test(rawChange)) {
      issues.push({ index: i, code: 'MULTILINE_DISALLOWED', message: 'object and change must be single-line phrases.' });
      continue;
    }
    if (rawObj.length < 2 || rawObj.length > 24) {
      issues.push({ index: i, code: 'BAD_OBJECT_LENGTH', message: 'object phrase must be 2-24 characters.' });
      continue;
    }
    if (rawChange.length < 2 || rawChange.length > 60) {
      issues.push({ index: i, code: 'BAD_CHANGE_LENGTH', message: 'change phrase must be 2-60 characters.' });
      continue;
    }

    const combinedProposal = `${rawObj} ${rawChange}`;
    if (COMMIT_PREFIX_RE.test(rawChange) || COMMIT_PREFIX_RE.test(rawObj)) {
      issues.push({ index: i, code: 'RAW_COMMIT_PREFIX', message: 'Translate commit prefixes into plain language.' });
      continue;
    }
    if (INTERNAL_ID_RE.test(combinedProposal)) {
      issues.push({ index: i, code: 'INTERNAL_ID_LEAK', message: 'Do not include internal IDs or refs in report text.' });
      continue;
    }
    if (FILLER_PHRASE_RE.test(rawChange)) {
      issues.push({ index: i, code: 'EMPTY_FILLER', message: 'Avoid generic filler phrases; state the concrete change.' });
      continue;
    }

    // Privacy & path check: ensure cleaning doesn't reveal stripped paths/secrets
    const objSan = sanitizeText(rawObj, {
      maxLength: 40,
      redactPatterns: _internal.privacy.redactPatterns || [],
      redactPrivateIps: true,
      stripPaths: true,
    });
    const chgSan = sanitizeText(rawChange, {
      maxLength: 80,
      redactPatterns: _internal.privacy.redactPatterns || [],
      redactPrivateIps: true,
      stripPaths: true,
    });
    if (objSan.redacted || chgSan.redacted || objSan.dropped || chgSan.dropped) {
      issues.push({ index: i, code: 'PRIVACY_VIOLATION', message: 'Proposal text contained local path, secret, or redacted pattern.' });
      continue;
    }

    // Status inflation guard: cannot claim accepted/shipped unless slot === 'accepted'
    if (finalSlot !== 'accepted' && UNBACKED_ACCEPTED_RE.test(combinedProposal)) {
      issues.push({
        index: i,
        code: 'UNBACKED_STATUS_CLAIM',
        message: 'Cannot claim production acceptance/launch for unaccepted evidence.',
      });
      continue;
    }

    // Metric fabrication guard: any %/倍/小时 number in proposal must appear in cited cards
    const citedText = cards.map((c) => `${c.summary} ${c.qualifier || ''} ${c.nextStep || ''}`).join(' ');
    const citedNums = extractNumbers(citedText);
    const propNums = extractNumbers(combinedProposal);
    let fabricatedMetric = null;
    for (const num of propNums) {
      if (!citedNums.has(num)) {
        fabricatedMetric = num;
        break;
      }
    }
    if (fabricatedMetric) {
      issues.push({
        index: i,
        code: 'UNBACKED_METRIC',
        message: `Metric "${fabricatedMetric}" is not supported by cited evidence.`,
      });
      continue;
    }

    for (const r of refs) coveredRefs.add(r);

    // Program deterministically appends mandatory qualifiers & nextSteps from cited cards so model cannot drop them
    const qualifiers = [...new Set(cards.map((c) => c.qualifier).filter(Boolean))];
    const nextSteps = [...new Set(cards.map((c) => c.nextStep).filter(Boolean))];
    let line = `${objSan.text}：${chgSan.text}`;
    for (const q of qualifiers) {
      if (!line.includes(q)) {
        line += `（${q}）`;
      }
    }
    for (const n of nextSteps) {
      if (!line.includes(n)) {
        line += `；下一步：${n}`;
      }
    }
    grouped[finalSlot].push(line);
  }

  // Must-keep guard: every rollback / blocker card MUST be covered by the proposal
  for (const card of brief.cards) {
    if (card.mustKeep && !coveredRefs.has(card.ref)) {
      issues.push({
        index: -1,
        code: 'MISSING_RISK_ITEM',
        message: `High-risk/rollback card "${card.ref}" must not be omitted from the report.`,
      });
    }
  }

  if (issues.length > 0) {
    return {
      status: 'rejected',
      body: null,
      fallbackBody,
      notices,
      issues,
      capabilities: ['retry', 'use_fallback'],
    };
  }

  const body = renderTemplateSections({
    groupedBySlot: grouped,
    template: _internal.template,
    audience: brief.audience,
    period: brief.period,
  });

  return {
    status: 'approved',
    body,
    notices,
    issues: [],
    capabilities: ['done'],
  };
}

export function previewCompanyCoverage(options = {}) {
  const { brief } = buildCompanyBrief({ ...options, allowInSafeMode: true });
  const counts = { accepted: 0, progress: 0, riskNext: 0 };
  const projects = new Set();
  for (const c of brief.cards) {
    counts[c.slot] = (counts[c.slot] || 0) + 1;
    if (c.project) projects.add(c.project);
  }
  return {
    period: brief.period,
    window: brief.window,
    projectCount: projects.size,
    cardCount: brief.cards.length,
    bySlot: counts,
    coverage: brief.coverage,
  };
}
