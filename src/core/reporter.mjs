import { sanitizeText } from './privacy.mjs';

const STAGE_LABELS = {
  rolled_back: '已回滚',
  blocked: '阻塞/等待',
  verified: '已验证',
  committed: '已提交代码',
  decided: '已定方案',
  note: '推进中',
  explored: '调研/探索',
};

const HANDOFF_STAGE_LABELS = {
  rolled_back: '已回滚',
  blocked: '阻塞/等待',
  verified: '已验证',
  committed: '已提交待验',
  decided: '开发准备/已定结论',
  note: '实施中',
  explored: '方案讨论',
};

const STAGE_PRIORITY = {
  rolled_back: 1,
  blocked: 2,
  verified: 3,
  committed: 4,
  decided: 5,
  note: 6,
  explored: 7,
};

const GENERIC_PROJECT_NAMES = new Set([
  '',
  'general',
  '通用',
  'orca',
  'default',
  'misc',
  '架构与联调',
  '联调',
  '调研',
  '日常',
]);

const VAGUE_LEADING_VERB_RE =
  /^(?:继续|持续|推进|跟进|进行|开展|处理|安排|协助|配合|做|完成|今日|今天)+\s*/;
const VAGUE_TRAILING_STAGE_RE =
  /(?:\s*[（(](?:第[一二三四五六七八九十\d]+阶段|阶段[一二三四五六七八九十\d]+|[一二三四]期|phase\s*\d+|v\d+(?:\.\d+)?|wip|进行中|待定)[）)])+\s*$/i;
const VAGUE_ACTIVITY_ATOM =
  '(?:前后端|后端|前端|接口|系统|服务|联调)?(?:联调(?:测试)?|测试|模块框架评估|框架评估|模块评估|架构评估|架构与联调|代码审查|代码走查|代码评审|排查问题|问题排查|故障排查|排障|修\\s*bug|修复问题|开会|例会|对齐|沟通|讨论|调研|整理文档|文档整理|日常维护|技术支持)';
const VAGUE_ACTIVITY_ONLY_RE = new RegExp(
  `^${VAGUE_ACTIVITY_ATOM}(?:\\s*(?:与|和|及|、|\/)\\s*${VAGUE_ACTIVITY_ATOM})*\\s*[。.]?$`,
  'i'
);

export function normalizeReader(reader) {
  const r = String(reader || 'general').trim().toLowerCase();
  if (r !== 'general' && r !== 'handoff') {
    throw new Error(`Invalid reader "${reader}". Expected "general" or "handoff".`);
  }
  return r;
}

export function normalizeAudience(audience) {
  const a = String(audience || 'wechat').trim().toLowerCase();
  if (a !== 'wechat' && a !== 'feishu' && a !== 'personal') {
    throw new Error(`Invalid audience "${audience}". Expected "wechat", "feishu", or "personal".`);
  }
  return a;
}

function stageRank(stage) {
  return STAGE_PRIORITY[stage] ?? 9;
}

function cleanExternalLine(text, privacy = {}, { maxLength = 240 } = {}) {
  return sanitizeText(text || '', {
    maxLength,
    redactPatterns: privacy.redactPatterns,
    redactPrivateIps: privacy.redactPrivateIps !== false,
    stripPaths: true,
  }).text;
}

function isGenericProjectName(name) {
  const n = String(name || '').trim().toLowerCase();
  if (GENERIC_PROJECT_NAMES.has(n)) return true;
  if (n.startsWith('orca:')) return true;
  return false;
}

/**
 * Determine if an external-bound fact lacks both a concrete project identity
 * and a concrete work subject (e.g., "后端联调测试" under "general").
 * Such facts are held back for author verification instead of being guessed into external reports.
 */
export function isAmbiguousForExternal(row) {
  const hasApprovedSubject = Boolean(
    (row.project_context_phrase && String(row.project_context_phrase).trim()) ||
      (row.project_alias && String(row.project_alias).trim())
  );
  if (hasApprovedSubject) return false;
  if (!isGenericProjectName(row.project_name)) return false;

  const summary = String(row.summary || '').trim();
  if (!summary) return true;
  let normalized = summary.replace(VAGUE_TRAILING_STAGE_RE, '').trim();
  // Strip chained action prefixes like "继续跟进接口联调" -> "接口联调"
  let prev;
  do {
    prev = normalized;
    normalized = normalized.replace(VAGUE_LEADING_VERB_RE, '').trim();
  } while (normalized !== prev);
  if (!normalized) return true;
  return VAGUE_ACTIVITY_ONLY_RE.test(normalized);
}

function resolveProjectSubject(row, audience, privacy = {}) {
  if (audience === 'personal') {
    if (row.project_context_phrase) {
      return `${row.project_name || '通用'}（${row.project_context_phrase}）`;
    }
    return row.project_name || '通用';
  }

  if (row.project_context_phrase) {
    const clean = cleanExternalLine(row.project_context_phrase, privacy, { maxLength: 100 });
    if (clean) return clean;
  }
  if (row.project_alias) {
    const clean = cleanExternalLine(row.project_alias, privacy, { maxLength: 100 });
    if (clean) return clean;
  }
  if (row.project_name && !isGenericProjectName(row.project_name)) {
    const clean = cleanExternalLine(row.project_name, privacy, { maxLength: 100 });
    if (clean) return clean;
  }
  return null;
}

function formatFactSentence(row, audience, privacy) {
  const isPersonal = audience === 'personal';
  const summary = isPersonal ? row.summary : cleanExternalLine(row.summary, privacy, { maxLength: 320 });
  // Never truncate qualifier silently so trailing negations ("但未通过/仅本机") are always preserved
  const qualifier = row.qualifier
    ? isPersonal
      ? row.qualifier
      : cleanExternalLine(row.qualifier, privacy, { maxLength: 0 })
    : '';
  const nextStep = row.next_step
    ? isPersonal
      ? row.next_step
      : cleanExternalLine(row.next_step, privacy, { maxLength: 240 })
    : '';

  let line = summary;
  if (qualifier) line += `（${qualifier}）`;
  if (nextStep) line += `；后续：${nextStep}`;
  if (isPersonal && row.personal_note) {
    line += ` [备注: ${row.personal_note}]`;
  }
  return line;
}

/**
 * Single orchestration pipeline shared by offline templates and sanitized model packs.
 * Separates publishable facts from ambiguous author-check items, groups by internal project/work IDs
 * (never merging distinct projects that share a display label), and orders by reader priority.
 */
export function prepareReportPlan({
  period,
  rangeStart,
  rangeEnd,
  audience = 'wechat',
  reader = 'general',
  facts = [],
  privacy = {},
}) {
  const safeAudience = normalizeAudience(audience);
  const safeReader = normalizeReader(reader);
  const publishableFacts = [];
  const authorCheckItems = [];

  for (const row of facts || []) {
    if (safeAudience !== 'personal' && isAmbiguousForExternal(row)) {
      authorCheckItems.push({
        factId: row.fact_id,
        projectId: row.project_id || null,
        workItemId: row.work_item_id || null,
        day: row.effective_day,
        project: row.project_name || 'general',
        summary: row.summary,
        reason: 'missing_subject',
        prompt: `「${row.summary}」缺少明确归属对象，请补充所属项目或本次先略过。`,
      });
      continue;
    }
    publishableFacts.push(row);
  }

  // Group strictly by internal project_id + active context version (so mid-week context changes segment cleanly)
  const groupMap = new Map();
  for (const row of publishableFacts) {
    const ctxVer = safeAudience === 'personal' ? '' : row.project_context_id || '';
    const gKey = `${row.project_id || 'no-proj'}::${ctxVer}`;
    if (!groupMap.has(gKey)) {
      groupMap.set(gKey, {
        groupKey: gKey,
        projectId: row.project_id || null,
        subject: resolveProjectSubject(row, safeAudience, privacy),
        contextId: row.project_context_id || null,
        worksMap: new Map(),
        bestRank: 99,
        firstDay: row.effective_day,
      });
    }
    const group = groupMap.get(gKey);
    const rank = stageRank(row.stage);
    if (rank < group.bestRank) group.bestRank = rank;
    if (row.effective_day < group.firstDay) group.firstDay = row.effective_day;

    const wKey = row.work_item_id || row.fact_id;
    if (!group.worksMap.has(wKey)) {
      // SECURITY: Never expose work_items.title in external reports because the work item may have been
      // originally created by a private fact. Derive external work titles strictly from reportable facts.
      const safeWorkTitle =
        safeAudience === 'personal'
          ? row.work_title || row.summary
          : cleanExternalLine(row.summary, privacy, { maxLength: 80 });
      group.worksMap.set(wKey, {
        workId: wKey,
        title: safeWorkTitle,
        workStatus: row.work_status || 'active',
        priorBaseline: row.prior_baseline || null,
        facts: [],
        bestRank: 99,
        firstDay: row.effective_day,
      });
    }
    const work = group.worksMap.get(wKey);
    work.facts.push(row);
    if (safeAudience !== 'personal') {
      // Prefer the latest reportable fact summary as the work heading
      work.title = cleanExternalLine(row.summary, privacy, { maxLength: 80 });
    }
    if (rank < work.bestRank) work.bestRank = rank;
    if (row.effective_day < work.firstDay) work.firstDay = row.effective_day;
  }

  const groups = [...groupMap.values()]
    .map((g) => ({
      ...g,
      works: [...g.worksMap.values()].sort(
        (a, b) => a.bestRank - b.bestRank || a.firstDay.localeCompare(b.firstDay) || a.workId.localeCompare(b.workId)
      ),
    }))
    .sort(
      (a, b) =>
        a.bestRank - b.bestRank ||
        a.firstDay.localeCompare(b.firstDay) ||
        String(a.projectId || '').localeCompare(String(b.projectId || ''))
    );

  // Collect all fact_revision IDs (including prior baselines actually used!) for stale tracking
  const inputFactRevIds = [];
  const seenRevIds = new Set();
  const projectIds = new Set();
  const workItemIds = new Set();

  for (const row of publishableFacts) {
    if (row.rev_id && !seenRevIds.has(row.rev_id)) {
      seenRevIds.add(row.rev_id);
      inputFactRevIds.push(row.rev_id);
    }
    if (row.prior_baseline?.rev_id && !seenRevIds.has(row.prior_baseline.rev_id)) {
      seenRevIds.add(row.prior_baseline.rev_id);
      inputFactRevIds.push(row.prior_baseline.rev_id);
    }
    if (row.project_id) projectIds.add(row.project_id);
    if (row.work_item_id) workItemIds.add(row.work_item_id);
  }
  // Also record project/work IDs of held-back authorCheckItems so later context registration marks reports stale
  for (const item of authorCheckItems) {
    if (item.projectId) projectIds.add(item.projectId);
    if (item.workItemId) workItemIds.add(item.workItemId);
  }

  return {
    period,
    rangeStart,
    rangeEnd,
    audience: safeAudience,
    reader: safeReader,
    publishableFacts,
    authorCheckItems,
    groups,
    inputFactRevIds,
    projectIds: [...projectIds],
    workItemIds: [...workItemIds],
  };
}

function buildLeadLine(plan, privacy = {}) {
  const highlights = [];
  for (const g of plan.groups) {
    for (const w of g.works) {
      const latest = w.facts[w.facts.length - 1];
      const stageLabel = STAGE_LABELS[latest.stage] || latest.stage;
      const prefix = g.subject ? `${g.subject}` : '';
      const shortSummary = cleanExternalLine(latest.summary, privacy, { maxLength: 36 });
      highlights.push(prefix ? `${prefix} ${stageLabel}（${shortSummary}）` : `${shortSummary}（${stageLabel}）`);
      if (highlights.length >= 2) break;
    }
    if (highlights.length >= 2) break;
  }
  const dateLabel = plan.period === 'day' ? plan.rangeStart : `${plan.rangeStart} ~ ${plan.rangeEnd}`;
  if (highlights.length === 0) return dateLabel;
  return `${dateLabel}｜${highlights.join('；')}`;
}

export function renderOfflineReport({
  period,
  rangeStart,
  rangeEnd,
  audience = 'wechat',
  reader = 'general',
  facts = [],
  privacy = {},
  plan = null,
}) {
  const p =
    plan ||
    prepareReportPlan({
      period,
      rangeStart,
      rangeEnd,
      audience,
      reader,
      facts,
      privacy,
    });

  if (p.publishableFacts.length === 0) {
    const label = p.period === 'day' ? p.rangeStart : `${p.rangeStart} ~ ${p.rangeEnd}`;
    return `【${label}】暂无已确认的可汇报事项。`;
  }

  const stageMap = p.reader === 'handoff' ? HANDOFF_STAGE_LABELS : STAGE_LABELS;
  const lines = [];

  if (p.audience === 'wechat') {
    const header =
      p.reader === 'general' && p.publishableFacts.length >= 2
        ? buildLeadLine(p, privacy)
        : p.period === 'day'
          ? `${p.rangeStart} 日报`
          : `${p.rangeStart} ~ ${p.rangeEnd} 汇报`;
    lines.push(header);

    for (const group of p.groups) {
      for (const work of group.works) {
        if (p.period === 'day') {
          for (const f of work.facts) {
            const st = stageMap[f.stage] || f.stage;
            const head = group.subject
              ? p.reader === 'handoff'
                ? `【${st}｜${group.subject}】`
                : `${group.subject}：`
              : p.reader === 'handoff'
                ? `【${st}】`
                : '';
            const suffix = p.reader === 'general' ? `（状态：${st}）` : '';
            lines.push(`- ${head}${formatFactSentence(f, p.audience, privacy)}${suffix}`);
          }
        } else {
          const latest = work.facts[work.facts.length - 1];
          const st = stageMap[latest.stage] || latest.stage;
          const base = work.priorBaseline
            ? `此前${STAGE_LABELS[work.priorBaseline.stage] || work.priorBaseline.stage} → `
            : '';
          const stages = [...new Set(work.facts.map((f) => STAGE_LABELS[f.stage] || f.stage))];
          const progress = base || stages.length > 1 ? `（历程：${base}${stages.join(' → ')}）` : '';
          const head = group.subject ? `${group.subject}：` : '';
          lines.push(`- ${head}${formatFactSentence(latest, p.audience, privacy)}${progress || `（${st}）`}`);
        }
      }
    }
    return lines.join('\n');
  }

  if (p.audience === 'feishu') {
    const baseTitle =
      p.period === 'day'
        ? p.reader === 'handoff'
          ? `## 工作交接（${p.rangeStart}）`
          : `## 工作日报（${p.rangeStart}）`
        : p.period === 'week'
          ? `## 工作周报（${p.rangeStart} ~ ${p.rangeEnd}）`
          : `## 月度总结（${p.rangeStart} ~ ${p.rangeEnd}）`;
    lines.push(baseTitle);
    if (p.reader === 'general' && p.publishableFacts.length >= 2) {
      lines.push(`> ${buildLeadLine(p, privacy)}`);
    }
    lines.push('');

    const nextSteps = [];
    for (const group of p.groups) {
      if (p.reader === 'handoff') {
        for (const work of group.works) {
          if (p.period === 'day') {
            for (const f of work.facts) {
              const st = stageMap[f.stage] || f.stage;
              const title = group.subject ? `**${st}｜${group.subject}**` : `**${st}**`;
              lines.push(title);
              lines.push(`- ${formatFactSentence(f, p.audience, privacy)}`);
              lines.push('');
              if (f.next_step) {
                nextSteps.push(
                  `${group.subject ? `${group.subject}: ` : ''}${cleanExternalLine(f.next_step, privacy)}`
                );
              }
            }
          } else {
            const latest = work.facts[work.facts.length - 1];
            const st = stageMap[latest.stage] || latest.stage;
            const base = work.priorBaseline
              ? `期初：${STAGE_LABELS[work.priorBaseline.stage] || work.priorBaseline.stage} → `
              : '';
            const timeline = work.facts
              .map((f) => `${f.effective_day.slice(5)} ${STAGE_LABELS[f.stage] || f.stage}`)
              .join(' → ');
            lines.push(`**${st}｜${group.subject ? `${group.subject} · ` : ''}${work.title}**`);
            lines.push(`- 历程：${base}${timeline}`);
            lines.push(`- 当前陈述：${formatFactSentence(latest, p.audience, privacy)}`);
            lines.push('');
            if (latest.next_step) {
              nextSteps.push(
                `${group.subject ? `${group.subject}: ` : ''}${cleanExternalLine(latest.next_step, privacy)}`
              );
            }
          }
        }
      } else {
        if (group.subject) lines.push(`### ${group.subject}`);
        for (const work of group.works) {
          if (p.period === 'day') {
            for (const f of work.facts) {
              const st = stageMap[f.stage] || f.stage;
              lines.push(`- [${st}] ${formatFactSentence(f, p.audience, privacy)}`);
              if (f.next_step) {
                nextSteps.push(
                  `${group.subject ? `${group.subject}: ` : ''}${cleanExternalLine(f.next_step, privacy)}`
                );
              }
            }
          } else {
            const latest = work.facts[work.facts.length - 1];
            const base = work.priorBaseline
              ? `期初：${STAGE_LABELS[work.priorBaseline.stage] || work.priorBaseline.stage} → `
              : '';
            const timeline = work.facts
              .map((f) => `${f.effective_day.slice(5)} ${STAGE_LABELS[f.stage] || f.stage}`)
              .join(' → ');
            lines.push(`- **${work.title}**（${base}${timeline}）`);
            lines.push(`  - 当前状态：${formatFactSentence(latest, p.audience, privacy)}`);
            if (latest.next_step) {
              nextSteps.push(
                `${group.subject ? `${group.subject}: ` : ''}${cleanExternalLine(latest.next_step, privacy)}`
              );
            }
          }
        }
        lines.push('');
      }
    }

    if (nextSteps.length > 0) {
      lines.push('### 下一步计划 / 待协调');
      for (const ns of [...new Set(nextSteps)]) {
        lines.push(`- ${ns}`);
      }
    }
    return lines.join('\n').trim();
  }

  // personal archive / retrospective format
  lines.push(`# 个人工作账本（${p.rangeStart}${p.rangeEnd !== p.rangeStart ? ` ~ ${p.rangeEnd}` : ''}）`, '');
  for (const group of p.groups) {
    lines.push(`## ${group.subject || '通用'}`);
    for (const work of group.works) {
      lines.push(`### ${work.title} (${work.workStatus})`);
      if (work.priorBaseline) {
        lines.push(
          `> 期初基线（${work.priorBaseline.effective_day}）：[${STAGE_LABELS[work.priorBaseline.stage] || work.priorBaseline.stage}] ${work.priorBaseline.summary}`
        );
      }
      for (const f of work.facts) {
        const tag = STAGE_LABELS[f.stage] || f.stage;
        const vis = f.visibility === 'reportable' ? '可汇报' : '仅个人';
        lines.push(`- ${f.effective_day} [${tag} | ${vis} | ${f.fact_id}] ${formatFactSentence(f, 'personal', privacy)}`);
      }
      lines.push('');
    }
  }
  return lines.join('\n').trim();
}

/**
 * Minimal sanitized pack handed to an external LLM / host Agent for polishing.
 * Strictly forbids personal/private facts, local paths, private notes, and ambiguous unverified items.
 */
export function buildSanitizedModelPack({
  period,
  rangeStart,
  rangeEnd,
  audience = 'wechat',
  reader = 'general',
  packVersion = 1,
  facts = [],
  privacy = {},
  plan = null,
}) {
  const safeAudience = normalizeAudience(plan?.audience || audience);
  if (safeAudience === 'personal' || plan?.audience === 'personal') {
    throw new Error(
      'Refusing to export "personal" audience as a model pack (privacy guard). Use offline "--format text" or "export" instead.'
    );
  }
  const version = Number(packVersion);
  if (version !== 1 && version !== 2) {
    throw new Error(`Unsupported pack version "${packVersion}". Expected 1 or 2.`);
  }
  const p =
    plan ||
    prepareReportPlan({
      period,
      rangeStart,
      rangeEnd,
      audience: safeAudience,
      reader,
      facts,
      privacy,
    });
  if (p.audience === 'personal') {
    throw new Error(
      'Refusing to export "personal" audience as a model pack (privacy guard). Use offline "--format text" or "export" instead.'
    );
  }

  const constraints = [
    '只能基于 facts 中的已确认条目进行改写，禁止编造未出现的工作、收益、部门归属或升级完成状态（例如不得把 committed 写成已验收/已上线）。',
    '必须保留每条 fact 的 qualifier（限定条件/阻塞原因/否定结论）与回滚状态；不同验证阶段的事不得共用同一个完成动词。',
    p.reader === 'general'
      ? '面向可能不熟悉项目代号的通读读者：让对象与变化自然成句，首行点明最关键的 1-2 件事，删掉方括号代号后每条仍应独立可读。'
      : '面向参与交接的研发同事：按交付阶段组织并保留实现与验证边界，不夸大覆盖范围。',
    '输出禁止包含任何本地文件路径、凭据或内部项目编号。',
  ];

  if (version === 2) {
    const projects = [];
    const projIdToShort = new Map();
    const workIdToShort = new Map();
    const factItems = [];
    let pSeq = 1;
    let wSeq = 1;
    let fSeq = 1;

    for (const group of p.groups) {
      let projectRef = null;
      if (group.subject) {
        if (!projIdToShort.has(group.groupKey)) {
          const shortPid = `p${pSeq++}`;
          projIdToShort.set(group.groupKey, shortPid);
          projects.push({ id: shortPid, subject: group.subject });
        }
        projectRef = projIdToShort.get(group.groupKey);
      }

      for (const work of group.works) {
        if (!workIdToShort.has(work.workId)) {
          workIdToShort.set(work.workId, `w${wSeq++}`);
        }
        const workRef = workIdToShort.get(work.workId);
        for (const f of work.facts) {
          factItems.push({
            id: `f${fSeq++}`,
            projectRef,
            workRef,
            day: f.effective_day,
            stage: f.stage,
            stageLabel: (p.reader === 'handoff' ? HANDOFF_STAGE_LABELS : STAGE_LABELS)[f.stage] || f.stage,
            summary: cleanExternalLine(f.summary, privacy, { maxLength: 320 }),
            qualifier: f.qualifier ? cleanExternalLine(f.qualifier, privacy, { maxLength: 0 }) : null,
            nextStep: f.next_step ? cleanExternalLine(f.next_step, privacy, { maxLength: 240 }) : null,
            priorStage: f.prior_baseline ? f.prior_baseline.stage : null,
          });
        }
      }
    }

    return {
      v: 2,
      period: p.period,
      range: { start: p.rangeStart, end: p.rangeEnd },
      audience: p.audience,
      reader: p.reader,
      projects,
      facts: factItems,
      authorCheckCount: p.authorCheckItems.length,
      constraints,
    };
  }

  // v1 backward-compatible flat format
  const items = [];
  let seq = 1;
  for (const group of p.groups) {
    for (const work of group.works) {
      for (const f of work.facts) {
        items.push({
          id: `f${seq++}`,
          day: f.effective_day,
          project: group.subject || '通用',
          stage: f.stage,
          stageLabel: STAGE_LABELS[f.stage] || f.stage,
          summary: cleanExternalLine(f.summary, privacy, { maxLength: 320 }),
          qualifier: f.qualifier ? cleanExternalLine(f.qualifier, privacy, { maxLength: 0 }) : null,
          nextStep: f.next_step ? cleanExternalLine(f.next_step, privacy, { maxLength: 240 }) : null,
          priorStage: f.prior_baseline ? f.prior_baseline.stage : null,
        });
      }
    }
  }

  return {
    v: 1,
    period: p.period,
    range: { start: p.rangeStart, end: p.rangeEnd },
    audience: p.audience,
    reader: p.reader,
    facts: items,
    authorCheckCount: p.authorCheckItems.length,
    constraints,
  };
}
