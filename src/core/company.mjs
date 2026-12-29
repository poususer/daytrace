import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  cleanSafe,
  collectBriefSnapshot,
  DaytraceError,
  resolvePublicSubject,
  stripUtf8Bom,
} from './brief.mjs';
import { readBookConfig, readSettings, writeBookConfig } from './ledger.mjs';
import {
  canonicalPathKey,
  ensurePrivateDir,
  getDataRoot,
  getTemplatesDir,
  normalizeFsPath,
} from './paths.mjs';
import { sanitizeText, sanitizeTitle } from './privacy.mjs';
import { formatLocalDay } from './time.mjs';

export { DaytraceError };

const DEFAULT_MAX_BYTES = 12288;
const MAX_PROPOSAL_AGE_MS = 10 * 60 * 1000;
const RULE_VERSION = 'company/1';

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
  /(?:<script|javascript:|https?:\/\/|file:\/\/|[A-Za-z]:[\\/]|\{\{|\$\{)/i;

// Deterministic structural syntax hygiene (ASCII prefixes, internal IDs, source paths) — NOT Chinese semantic censorship
const COMMIT_PREFIX_ANYWHERE_RE =
  /(?<![A-Za-z0-9_])(?:feat|fix|chore|refactor|docs|test|style|perf|ci|build|revert)(?:\s*\([^)]*\))?\s*!?:\s*/i;
const INTERNAL_ID_RE =
  /\b(?:obs|fct|rev|wrk|chk|rep)_[a-z0-9]{4,}\b|\b[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+\b|#\d+\b|\bc\d{1,3}\b/i;
const RELATIVE_CODE_PATH_RE =
  /(?<![A-Za-z0-9_])(?:[A-Za-z0-9._-]+[\\/])+[A-Za-z0-9._-]+\.(?:m?js|cjs|tsx?|jsx?|py|go|rs|java|kt|sql|json|yaml|yml|toml|sh|ps1|md|css|scss|html|vue|svelte|c|cpp|h|hpp|rb|php|swift|dart)(?![A-Za-z0-9_])/i;
const GIT_REVERT_COMMIT_RE = /^revert(?:\([^)]*\))?[:\s]/i;

// Pragmatic hint for Orca (done) closure notes with explicit online/production smoke pass (cooperative signal, not an NLP firewall)
const ORCA_ONLINE_ACCEPT_HINT_RE = /(?:线上|生产|公网|真机).*(?:验收通过|已验收|验证通过|冒烟.*(?:PASS|通过))/i;
const ORCA_FAIL_HINT_RE = /(?:未通过|没通过|失败|待修复|\b(?:fail|failed|not\s+pass)\b)/i;

const EVIDENCE_KIND_PRIO = {
  'orca.item': 1,
  meeting: 2,
  'git.commit': 3,
  'external.event': 3,
  'orca.session': 4,
  'agent.session': 5,
};

function normalizeForCheck(str) {
  return String(str || '').normalize('NFKC');
}

function stripInternalMetaPhrases(text) {
  return normalizeForCheck(text || '')
    .replace(/Orca\s*事项\s*#\d+\s*\([^)]*\)\s*(?:·\s*)?/gi, '')
    .replace(/PR\s*:\s*[^·\n]+?(?=\s*·|\s*结单备注\s*:|$)\s*(?:·\s*)?/gi, '')
    .replace(/\b[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+\b/g, '')
    .replace(/\d+\s*次子派单\s*(?:·\s*)?/g, '')
    .replace(/结单备注\s*:\s*/g, '')
    .replace(/#\d+\b/g, '')
    .replace(/\b(?:obs|fct|rev|wrk|chk|rep)_[a-z0-9]{4,}\b/gi, '')
    .replace(/\bc\d{1,3}\b/gi, '')
    .replace(/(?:\s*·\s*){2,}/g, ' · ')
    .replace(/^[\s·,，;；]+|[\s·,，;；]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function sha256Hex(str) {
  return crypto.createHash('sha256').update(String(str), 'utf8').digest('hex');
}

function checkSafeModeGuard(dataRoot, allowInSafeMode = false) {
  const settings = readSettings(dataRoot);
  if (settings.safeMode && !allowInSafeMode) {
    throw new DaytraceError(
      'SAFE_MODE_ACTIVE',
      'Safe mode is active (mode safe). Model drafting, template changes, and archive writes are paused; run "mode normal" to re-enable.',
      3
    );
  }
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
  if (typeof raw.id !== 'string') {
    throw new DaytraceError('INVALID_TEMPLATE', 'Template id must be a string.', 2);
  }
  const id = raw.id.trim();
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
    if (typeof sec.slot !== 'string' || typeof sec.title !== 'string') {
      throw new DaytraceError('INVALID_TEMPLATE', 'Template section slot and title must be strings.', 2);
    }
    const slot = sec.slot.trim();
    if (!REQUIRED_SLOTS.includes(slot) || seenSlots.has(slot)) {
      throw new DaytraceError('INVALID_TEMPLATE', `Invalid or duplicate section slot "${sec.slot}".`, 2);
    }
    seenSlots.add(slot);
    const title = sec.title.trim();
    const normTitleCollapsed = normalizeForCheck(title).replace(/\s+/g, '');
    if (!title || title.length > 24 || /[\r\n]/.test(title) || FORBIDDEN_TEMPLATE_TITLE_RE.test(normTitleCollapsed)) {
      throw new DaytraceError('INVALID_TEMPLATE', `Invalid or unsafe section title "${sec.title}".`, 2);
    }
    normalizedSections.push({ slot, title });
  }
  if (raw.maxItems !== undefined && typeof raw.maxItems !== 'number') {
    throw new DaytraceError('INVALID_TEMPLATE', 'Template maxItems must be an integer number.', 2);
  }
  if (raw.maxChars !== undefined && typeof raw.maxChars !== 'number') {
    throw new DaytraceError('INVALID_TEMPLATE', 'Template maxChars must be an integer number.', 2);
  }
  const maxItems = raw.maxItems !== undefined ? raw.maxItems : 8;
  const maxChars = raw.maxChars !== undefined ? raw.maxChars : 1200;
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
        const raw = JSON.parse(stripUtf8Bom(fs.readFileSync(fullPath, 'utf8')));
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
    raw = JSON.parse(stripUtf8Bom(fs.readFileSync(filePath, 'utf8')));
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
    raw = JSON.parse(stripUtf8Bom(fs.readFileSync(resolved, 'utf8')));
  } catch (err) {
    throw new DaytraceError('INVALID_TEMPLATE', `Invalid JSON in template file: ${err.message}`, 2);
  }
  return validateTemplate(raw);
}

export function importTemplateFile(filePath, dataRoot = getDataRoot()) {
  checkSafeModeGuard(dataRoot, false);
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
  checkSafeModeGuard(dataRoot, false);
  const targetId = templateId === 'reset' || !templateId ? DEFAULT_TEMPLATE.id : String(templateId).trim();
  const { template, digest } = loadTemplate(targetId, dataRoot);
  const cfg = readBookConfig(bookId, dataRoot);
  cfg.company = { ...(cfg.company || {}), defaultTemplate: template.id };
  writeBookConfig(cfg, bookId, dataRoot);
  return { bookId, defaultTemplate: template.id, digest };
}

export function updateCompanyRepoAllowlist({ bookId, dataRoot = getDataRoot(), repoPath, action }) {
  checkSafeModeGuard(dataRoot, false);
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
  if (fact.stage === 'rolled_back') {
    return { slot: 'riskNext', maxStatus: 'rolled_back', mustKeep: true };
  }
  if (fact.stage === 'blocked') {
    return { slot: 'riskNext', maxStatus: 'blocked', mustKeep: true };
  }
  if (fact.source_type === 'manual_accept_v1') {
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
  if (obs.status === 'rolled_back') {
    return { slot: 'riskNext', maxStatus: 'rolled_back', mustKeep: true };
  }
  if (obs.status === 'blocked') {
    return { slot: 'riskNext', maxStatus: 'blocked', mustKeep: true };
  }
  if (obs.status === 'accepted') {
    return { slot: 'accepted', maxStatus: 'accepted', mustKeep: false };
  }
  if (obs.kind === 'git.commit') {
    if (GIT_REVERT_COMMIT_RE.test(normalizeForCheck(obs.label || ''))) {
      return { slot: 'riskNext', maxStatus: 'rolled_back', mustKeep: true };
    }
    return { slot: 'progress', maxStatus: 'committed', mustKeep: false };
  }
  // Pragmatic acceptance hint for Orca (done) items carrying explicit online/production smoke pass remarks
  const normDetail = normalizeForCheck(obs.detail || '');
  if (
    obs.kind === 'orca.item' &&
    /\(done\)/i.test(normDetail) &&
    ORCA_ONLINE_ACCEPT_HINT_RE.test(normDetail) &&
    !ORCA_FAIL_HINT_RE.test(normDetail)
  ) {
    return { slot: 'accepted', maxStatus: 'accepted', mustKeep: false };
  }
  if (obs.kind === 'meeting') {
    return { slot: 'progress', maxStatus: 'decided', mustKeep: false };
  }
  return { slot: 'progress', maxStatus: 'in_progress', mustKeep: false };
}

/**
 * Pure structural rule: confirmed fact qualifiers (including --accept scope/version/env and local-only caveats)
 * and non-accepted evidence caveats MUST always appear in the rendered manager report.
 * Purely positive acceptance close notes on `accepted` evidence cards (e.g., Orca "CD Run ... PASS (sha-...)")
 * remain visible in `brief` for LLM verification, but are NOT force-glued onto the final WeChat/Feishu bullet.
 */
function shouldForceAttachQualifier(card) {
  return Boolean(card.qualifier) && (card.origin === 'fact' || card.slot !== 'accepted');
}

function compareEvidenceItems(a, b) {
  const ka = EVIDENCE_KIND_PRIO[a.obs.kind] ?? 6;
  const kb = EVIDENCE_KIND_PRIO[b.obs.kind] ?? 6;
  if (ka !== kb) return ka - kb;
  return (b.obs.eventAt || 0) - (a.obs.eventAt || 0);
}

/**
 * Unify unrooted name-based keys (e.g., Orca PR items or manual notes with `name:gem-trade`)
 * with a unique rooted project key sharing the exact same display name, while keeping
 * multiple distinct same-name repositories strictly isolated.
 */
function canonicalizeCardProjectKeys(items) {
  const rootsByLowerName = new Map();
  for (const item of items) {
    if (!item.project || !item.projectKey || !item.hasRoot) continue;
    const lower = item.project.toLowerCase();
    if (!rootsByLowerName.has(lower)) rootsByLowerName.set(lower, new Set());
    rootsByLowerName.get(lower).add(item.projectKey);
  }
  for (const item of items) {
    if (!item.project || !item.projectKey || item.hasRoot) continue;
    const lower = item.project.toLowerCase();
    const candidates = rootsByLowerName.get(lower);
    if (candidates && candidates.size === 1) {
      item.projectKey = [...candidates][0];
    }
  }
}

function roundRobinBuckets(items) {
  const buckets = new Map();
  for (const wrapped of items) {
    const bucketKey = wrapped.subj.projectKey || '__unlinked__';
    if (!buckets.has(bucketKey)) buckets.set(bucketKey, []);
    buckets.get(bucketKey).push(wrapped);
  }
  const orderedBuckets = [];
  for (const [key, list] of buckets.entries()) {
    list.sort(compareEvidenceItems);
    orderedBuckets.push({ key, unlinked: key === '__unlinked__', list });
  }
  orderedBuckets.sort((a, b) => {
    if (a.unlinked !== b.unlinked) return a.unlinked ? 1 : -1;
    return compareEvidenceItems(a.list[0], b.list[0]);
  });
  const interleaved = [];
  let round = 0;
  let added = true;
  while (added) {
    added = false;
    for (const bucket of orderedBuckets) {
      if (round < bucket.list.length) {
        interleaved.push(bucket.list[round]);
        added = true;
      }
    }
    round++;
  }
  return interleaved;
}

/**
 * Order evidence by signal tier:
 * 1) mustKeep / accepted items first
 * 2) concrete progress deliverables (orca.item, meeting, git.commit, external.event) round-robin by project
 * 3) lower-signal chat sessions (orca.session, agent.session) round-robin by project last
 */
function orderEvidenceCardsFairly(activeObs, ledgerMaps, privacy) {
  const priorityItems = [];
  const concreteProgress = [];
  const sessionProgress = [];

  // Pre-resolve subjects so unrooted items unify with their unique rooted repo before bucketing
  const resolved = activeObs.map((obs) => {
    const cls = classifyEvidenceCard(obs);
    const subj = resolvePublicSubject(obs, ledgerMaps, privacy);
    return { obs, cls, subj, project: subj.subject, projectKey: subj.projectKey, hasRoot: subj.hasRoot };
  });
  canonicalizeCardProjectKeys(resolved);
  for (const item of resolved) {
    item.subj = { ...item.subj, projectKey: item.projectKey };
    if (item.cls.mustKeep || item.cls.slot === 'accepted') {
      priorityItems.push(item);
    } else if ((EVIDENCE_KIND_PRIO[item.obs.kind] ?? 3) <= 3) {
      concreteProgress.push(item);
    } else {
      sessionProgress.push(item);
    }
  }

  priorityItems.sort((a, b) => {
    const pa = a.cls.mustKeep ? 0 : 1;
    const pb = b.cls.mustKeep ? 0 : 1;
    if (pa !== pb) return pa - pb;
    return compareEvidenceItems(a, b);
  });

  return [...priorityItems, ...roundRobinBuckets(concreteProgress), ...roundRobinBuckets(sessionProgress)];
}

function toPublicCard(ref, item) {
  const card = { ref };
  if (item.project) card.project = item.project;
  card.day = item.day;
  card.origin = item.origin;
  card.sourceType = item.sourceType;
  card.slot = item.slot;
  card.maxStatus = item.maxStatus;
  if (item.mustKeep) card.mustKeep = true;
  card.summary = item.summary;
  if (item.qualifier) card.qualifier = item.qualifier;
  if (item.nextStep) card.nextStep = item.nextStep;
  return card;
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
  const snap = collectBriefSnapshot({
    bookId,
    dataRoot,
    period,
    anchorDay,
    startDay,
    endDay,
    audience,
    reader,
    project,
    sources,
    eventsFile,
    repos,
    runScan,
    maxBytes,
    nowMs,
    allowInSafeMode,
    failClosedOnLedgerError: true,
    excludeNonSelf: true,
    excludeGitDirty: true,
    enforceRepoAllowlist: true,
  });

  const {
    cfg,
    budget,
    safeAudience,
    safeReader,
    windowInfo,
    confirmedFacts,
    activeObs,
    previousSessionObs,
    excludedNonSelfCount,
    gaps,
    safeProjectScope,
    ledgerMaps,
  } = snap;

  const resolvedTemplateId = templateId || cfg.company?.defaultTemplate || DEFAULT_TEMPLATE.id;
  const { template, digest: templateDigest } = loadTemplate(resolvedTemplateId, dataRoot);
  const effectiveMaxItems = Math.min(template.maxItems, period === 'day' ? 5 : template.maxItems);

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
    const { subject, projectKey, hasRoot } = resolvePublicSubject(f, ledgerMaps, cfg.privacy);
    const summary = cleanSafe(
      stripInternalMetaPhrases(sanitizeTitle(f.summary, { maxLength: 320, redactPatterns: cfg.privacy?.redactPatterns })),
      cfg.privacy,
      320
    );
    if (!summary) continue;
    const rawQual = f.qualifier ? stripInternalMetaPhrases(cleanSafe(f.qualifier, cfg.privacy, 0)) : null;
    const rawNext = f.next_step ? stripInternalMetaPhrases(cleanSafe(f.next_step, cfg.privacy, 200)) : null;
    rawCards.push({
      origin: 'fact',
      workKey: f.work_item_id || null,
      projectKey,
      hasRoot,
      project: subject,
      day: f.effective_day,
      sourceType: f.source_type || 'manual',
      actor: 'self',
      slot: cls.slot,
      maxStatus: cls.maxStatus,
      mustKeep: cls.mustKeep,
      summary,
      qualifier: rawQual || null,
      nextStep: rawNext || null,
    });
  }

  const orderedEvidence = orderEvidenceCardsFairly(activeObs, ledgerMaps, cfg.privacy);
  for (const { obs, cls, subj } of orderedEvidence) {
    const label = cleanSafe(
      stripInternalMetaPhrases(sanitizeTitle(obs.label, { maxLength: 200, redactPatterns: cfg.privacy?.redactPatterns })),
      cfg.privacy,
      200
    );
    if (!label) continue;
    let safeQual = null;
    if (obs.detail && /结单备注\s*[:：]|超时|本地|灰度|回滚|阻塞|未通过|失败/.test(obs.detail)) {
      const cleanedDetail = stripInternalMetaPhrases(
        cleanSafe(sanitizeTitle(obs.detail, { maxLength: 180, redactPatterns: cfg.privacy?.redactPatterns }), cfg.privacy, 180)
      );
      if (cleanedDetail) safeQual = cleanedDetail;
    }
    rawCards.push({
      origin: 'evidence',
      workKey: null,
      projectKey: subj.projectKey,
      hasRoot: subj.hasRoot,
      project: subj.subject,
      day: obs.eventDay || formatLocalDay(obs.eventAt),
      sourceType: obs.kind,
      actor: 'self',
      slot: cls.slot,
      maxStatus: cls.maxStatus,
      mustKeep: cls.mustKeep,
      summary: label,
      qualifier: safeQual,
      nextStep: null,
    });
  }

  // Unify unrooted fact/evidence project keys with unique rooted project keys of the same display name
  canonicalizeCardProjectKeys(rawCards);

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
    templateRef: {
      id: template.id,
      digest: templateDigest,
      maxItems: effectiveMaxItems,
      maxChars: template.maxChars,
    },
    digest: '0'.repeat(64),
    cards: [],
    coverage: {
      gaps: [...gaps],
      truncatedCards: 0,
      excludedNonSelf: excludedNonSelfCount,
      previousSessionCount: previousSessionObs.length,
    },
    capabilities: ['compose'],
  };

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
  const internalCards = [];
  let seq = 1;
  for (const item of rawCards) {
    if (item.workKey && droppedWorkKeys.has(item.workKey)) {
      baseBrief.coverage.truncatedCards++;
      continue;
    }
    const ref = `c${seq}`;
    const publicCard = toPublicCard(ref, item);
    baseBrief.cards.push(publicCard);
    if (Buffer.byteLength(JSON.stringify(baseBrief), 'utf8') + 1 > budget) {
      baseBrief.cards.pop();
      // NEVER silently drop a mustKeep rollback/blocker card — fail closed so risks cannot vanish
      if (item.mustKeep) {
        throw new DaytraceError(
          'MUST_KEEP_BUDGET_OVERFLOW',
          `High-risk/rollback card "${item.summary.slice(0, 40)}" does not fit inside --max-bytes (${budget}B); increase --max-bytes so risks are never hidden.`,
          2
        );
      }
      if (item.workKey) droppedWorkKeys.add(item.workKey);
      baseBrief.coverage.truncatedCards++;
      continue;
    }
    internalCards.push({ ref, ...item });
    seq++;
  }

  while (baseBrief.cards.length > 0 && Buffer.byteLength(JSON.stringify(baseBrief), 'utf8') + 1 > budget) {
    baseBrief.cards.pop();
    const popped = internalCards.pop();
    if (popped.mustKeep) {
      throw new DaytraceError(
        'MUST_KEEP_BUDGET_OVERFLOW',
        `High-risk/rollback items exceed --max-bytes (${budget}B); increase --max-bytes.`,
        2
      );
    }
    baseBrief.coverage.truncatedCards++;
    if (popped.workKey) {
      for (let i = internalCards.length - 1; i >= 0; i--) {
        if (internalCards[i].workKey === popped.workKey) {
          internalCards.splice(i, 1);
          baseBrief.cards.splice(i, 1);
          baseBrief.coverage.truncatedCards++;
        }
      }
    }
  }

  const digestPayload = {
    ruleVersion: RULE_VERSION,
    period,
    window: baseBrief.window,
    audience: safeAudience,
    reader: safeReader,
    scopeRef: safeProjectScope,
    templateRef: baseBrief.templateRef,
    cards: internalCards,
    gaps: baseBrief.coverage.gaps,
  };
  baseBrief.digest = sha256Hex(JSON.stringify(digestPayload));

  return {
    brief: baseBrief,
    _internal: {
      cardsByRef: new Map(internalCards.map((c) => [c.ref, c])),
      template,
      privacy: cfg.privacy || {},
    },
  };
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

function formatSectionsText(kept, template, audience) {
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
  return parts.join('\n').trim();
}

function renderTemplateSections({ groupedBySlot, template, audience, period, strict = true }) {
  const totalItems =
    groupedBySlot.accepted.length + groupedBySlot.progress.length + groupedBySlot.riskNext.length;
  if (totalItems === 0) {
    return { ok: true, body: '目前授权范围内没有查到可汇报记录。' };
  }

  const maxTotal = Math.min(template.maxItems, period === 'day' ? 5 : template.maxItems);
  // NEVER silently drop riskNext items when maxItems is too small
  if (groupedBySlot.riskNext.length > maxTotal && strict) {
    return {
      ok: false,
      code: 'TEMPLATE_MAX_ITEMS_EXCEEDED',
      message: `Risk/rollback items (${groupedBySlot.riskNext.length}) exceed template maxItems (${maxTotal}); refusing to hide risks.`,
    };
  }

  const kept = { accepted: [], progress: [], riskNext: [] };
  // In non-strict safety fallback, ALWAYS retain EVERY riskNext item even if it exceeds maxTotal
  for (const line of groupedBySlot.riskNext) {
    kept.riskNext.push(line);
  }
  let remaining = Math.max(0, maxTotal - kept.riskNext.length);
  for (const slot of ['accepted', 'progress']) {
    for (const line of groupedBySlot[slot]) {
      if (remaining <= 0) break;
      kept[slot].push(line);
      remaining--;
    }
  }

  let body = formatSectionsText(kept, template, audience);

  // Enforce hard maxChars ceiling: drop optional progress first, then accepted, NEVER drop or truncate riskNext
  while (kept.progress.length > 0 && body.length > template.maxChars) {
    kept.progress.pop();
    body = formatSectionsText(kept, template, audience);
  }
  while (kept.accepted.length > 0 && body.length > template.maxChars) {
    kept.accepted.pop();
    body = formatSectionsText(kept, template, audience);
  }

  if (body.length > template.maxChars) {
    if (strict) {
      return {
        ok: false,
        code: 'TEMPLATE_MAX_CHARS_EXCEEDED',
        message: `Rendered body (${body.length} chars) exceeds template maxChars (${template.maxChars}) even after dropping optional items.`,
      };
    }
    // Non-strict safety fallback: NEVER slice/truncate riskNext or mandatory qualifiers; return full safety body intact
    return { ok: true, body, overflowPreservedRisks: true };
  }

  return { ok: true, body, overflowPreservedRisks: kept.riskNext.length > maxTotal };
}

function stripCommitPrefix(text) {
  return String(text || '').replace(COMMIT_PREFIX_ANYWHERE_RE, '').trim();
}

function buildDeterministicCompanyFallbackWithMeta(brief, template, privacy) {
  const grouped = { accepted: [], progress: [], riskNext: [] };
  const seenSummaries = new Set();

  for (const card of brief.cards) {
    const cleanObj = card.project ? `${card.project}：` : '';
    const sumMaxLen = card.mustKeep ? 0 : 90;
    const cleanSum = cleanSafe(stripInternalMetaPhrases(stripCommitPrefix(card.summary)), privacy, sumMaxLen);
    if (!cleanSum) continue;
    // Never collapse distinct mustKeep high-risk/rollback cards even if they share a summary
    const dedupKey = card.mustKeep ? `must:${card.ref}` : `${card.slot}:${cleanObj}${cleanSum}`;
    if (seenSummaries.has(dedupKey)) continue;
    seenSummaries.add(dedupKey);

    let statusHint = '';
    if (card.slot === 'progress' && card.maxStatus === 'committed') {
      statusHint = '（已提交代码，待验证）';
    }
    const riskTag =
      card.mustKeep && card.maxStatus === 'rolled_back'
        ? '[已回滚] '
        : card.mustKeep && card.maxStatus === 'blocked'
          ? '[风险/阻塞] '
          : '';
    const qual = shouldForceAttachQualifier(card)
      ? `；${cleanSafe(stripInternalMetaPhrases(card.qualifier), privacy, 0)}`
      : '';
    const nextMaxLen = card.mustKeep ? 0 : 100;
    const next = card.nextStep ? `；下一步：${cleanSafe(stripInternalMetaPhrases(card.nextStep), privacy, nextMaxLen)}` : '';
    grouped[card.slot].push(`${riskTag}${cleanObj}${cleanSum}${statusHint}${qual}${next}`);
  }

  return renderTemplateSections({
    groupedBySlot: grouped,
    template,
    audience: brief.audience,
    period: brief.period,
    strict: false,
  });
}

export function buildDeterministicCompanyFallback(brief, template, privacy) {
  return buildDeterministicCompanyFallbackWithMeta(brief, template, privacy).body;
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
  if (propAsOfMs > nowMs) {
    throw new DaytraceError('STALE_PROPOSAL', 'Proposal "asOf" timestamp is in the future.', 4);
  }
  if (nowMs - propAsOfMs > MAX_PROPOSAL_AGE_MS) {
    throw new DaytraceError('STALE_PROPOSAL', 'Proposal is older than 10 minutes; regenerate brief first.', 4);
  }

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
  const fallbackRes = buildDeterministicCompanyFallbackWithMeta(brief, _internal.template, _internal.privacy);
  const fallbackBody = fallbackRes.body;
  const fallbackNotices = fallbackRes.overflowPreservedRisks
    ? [
        ...notices,
        '当前模板篇幅或条数上限小于高风险与回滚事项所需长度，兜底稿已完整保留全部高风险项且不做截断，请调大模板上限后重试。',
      ]
    : notices;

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

  // Non-empty brief with empty proposal MUST be rejected (cannot report "no records" when reportable cards exist)
  if (proposal.items.length === 0) {
    return {
      status: 'rejected',
      body: null,
      fallbackBody,
      notices: fallbackNotices,
      issues: [
        {
          index: -1,
          code: 'EMPTY_PROPOSAL',
          message: 'Brief contains reportable cards; proposal items cannot be empty.',
        },
      ],
      capabilities: ['retry', 'use_fallback'],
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

    const projectKeys = new Set(cards.map((c) => c.projectKey).filter(Boolean));
    if (projectKeys.size > 1) {
      issues.push({ index: i, code: 'CROSS_PROJECT_MERGE', message: 'Cannot merge cards from different projects.' });
      continue;
    }

    const slots = new Set(cards.map((c) => c.slot));
    if (slots.size > 1 && !(slots.size === 2 && slots.has('progress') && slots.has('riskNext'))) {
      issues.push({
        index: i,
        code: 'INCOMPATIBLE_STATUS_MERGE',
        message: 'Cannot merge accepted deliverables with unaccepted or rolled-back items.',
      });
      continue;
    }
    const finalSlot = slots.has('riskNext') ? 'riskNext' : slots.has('accepted') ? 'accepted' : 'progress';

    if (typeof item.object !== 'string' || typeof item.change !== 'string') {
      issues.push({ index: i, code: 'INVALID_ITEM', message: 'object and change must be strings.' });
      continue;
    }
    const rawObj = item.object.trim();
    const rawChange = item.change.trim();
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

    const normObj = normalizeForCheck(rawObj);
    const normChange = normalizeForCheck(rawChange);
    const normCombined = `${normObj} ${normChange}`;

    if (COMMIT_PREFIX_ANYWHERE_RE.test(normChange) || COMMIT_PREFIX_ANYWHERE_RE.test(normObj)) {
      issues.push({ index: i, code: 'RAW_COMMIT_PREFIX', message: 'Translate commit prefixes into plain language.' });
      continue;
    }
    if (INTERNAL_ID_RE.test(normCombined)) {
      issues.push({ index: i, code: 'INTERNAL_ID_LEAK', message: 'Do not include internal IDs or refs in report text.' });
      continue;
    }
    if (RELATIVE_CODE_PATH_RE.test(normCombined)) {
      issues.push({
        index: i,
        code: 'PRIVACY_VIOLATION',
        message: 'Do not expose source code file paths in manager reports.',
      });
      continue;
    }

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

    // Deterministic risk anchoring: mustKeep cards ALWAYS carry ground-truth status tag and mandatory qualifiers
    const hasRollbackCard = cards.some((c) => c.maxStatus === 'rolled_back');
    const hasBlockerCard = cards.some((c) => c.mustKeep && c.maxStatus === 'blocked');

    for (const r of refs) coveredRefs.add(r);

    const qualifiers = [
      ...new Set(
        cards
          .filter((c) => shouldForceAttachQualifier(c))
          .map((c) => stripInternalMetaPhrases(c.qualifier))
          .filter(Boolean)
      ),
    ];
    const nextSteps = [...new Set(cards.map((c) => stripInternalMetaPhrases(c.nextStep)).filter(Boolean))];
    const anchors = [];
    if (hasRollbackCard) anchors.push('[已回滚]');
    if (hasBlockerCard) anchors.push('[风险/阻塞]');
    const riskAnchor = anchors.length > 0 ? `${anchors.join('')} ` : '';
    let line = `${riskAnchor}${objSan.text}：${chgSan.text}`;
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
    if (INTERNAL_ID_RE.test(normalizeForCheck(line))) {
      line = stripInternalMetaPhrases(line);
    }
    if (INTERNAL_ID_RE.test(normalizeForCheck(line))) {
      issues.push({
        index: i,
        code: 'INTERNAL_ID_LEAK',
        message: 'Final rendered line still contained an internal ID or repository reference.',
      });
      continue;
    }
    grouped[finalSlot].push(line);
  }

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
      notices: fallbackNotices,
      issues,
      capabilities: ['retry', 'use_fallback'],
    };
  }

  const rendered = renderTemplateSections({
    groupedBySlot: grouped,
    template: _internal.template,
    audience: brief.audience,
    period: brief.period,
    strict: true,
  });

  if (!rendered.ok) {
    return {
      status: 'rejected',
      body: null,
      fallbackBody,
      notices: fallbackNotices,
      issues: [{ index: -1, code: rendered.code, message: rendered.message }],
      capabilities: ['retry', 'use_fallback'],
    };
  }

  return {
    status: 'approved',
    body: rendered.body,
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
