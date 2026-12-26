import { sanitizeText } from './privacy.mjs';

const STAGE_LABELS = {
  explored: '调研/探索',
  committed: '已提交代码',
  verified: '已验证',
  blocked: '阻塞/等待',
  decided: '已定结论',
  rolled_back: '已回滚',
  note: '进展',
};

function displayProject(row, audience, privacy = {}) {
  const raw =
    audience === 'personal'
      ? row.project_name || '通用'
      : row.project_alias || row.project_name || '通用';
  return audience === 'personal' ? raw : cleanExternalLine(raw, privacy) || '通用';
}

function cleanExternalLine(text, privacy = {}) {
  return sanitizeText(text || '', {
    maxLength: 240,
    redactPatterns: privacy.redactPatterns,
    redactPrivateIps: privacy.redactPrivateIps !== false,
    stripPaths: true,
  }).text;
}

function formatFactSentence(row, audience, privacy) {
  const summary =
    audience === 'personal' ? row.summary : cleanExternalLine(row.summary, privacy);
  const qualifier = row.qualifier
    ? audience === 'personal'
      ? row.qualifier
      : cleanExternalLine(row.qualifier, privacy)
    : '';
  const nextStep = row.next_step
    ? audience === 'personal'
      ? row.next_step
      : cleanExternalLine(row.next_step, privacy)
    : '';

  let line = summary;
  if (qualifier) line += `（${qualifier}）`;
  if (nextStep) line += `；后续：${nextStep}`;
  if (audience === 'personal' && row.personal_note) {
    line += ` [备注: ${row.personal_note}]`;
  }
  return line;
}

/**
 * Group facts by project and work item so weekly/monthly reports show
 * real state progression (including rollbacks & corrections) instead of
 * lossy summary-of-summaries.
 */
function groupByProjectAndWork(facts, audience, privacy = {}) {
  const byProject = new Map();
  for (const row of facts) {
    const pName = displayProject(row, audience, privacy);
    if (!byProject.has(pName)) byProject.set(pName, new Map());
    const works = byProject.get(pName);
    const wKey = row.work_item_id || row.fact_id;
    if (!works.has(wKey)) {
      works.set(wKey, {
        workId: wKey,
        title: row.work_title || row.summary,
        workStatus: row.work_status || 'active',
        priorBaseline: row.prior_baseline || null,
        facts: [],
      });
    }
    works.get(wKey).facts.push(row);
  }
  return byProject;
}

export function renderOfflineReport({ period, rangeStart, rangeEnd, audience, facts, privacy = {} }) {
  if (!facts || facts.length === 0) {
    const label = period === 'day' ? rangeStart : `${rangeStart} ~ ${rangeEnd}`;
    return `【${label}】暂无已确认的可汇报事项。`;
  }

  const grouped = groupByProjectAndWork(facts, audience, privacy);
  const lines = [];

  if (audience === 'wechat') {
    const header = period === 'day' ? `${rangeStart} 日报` : `${rangeStart} ~ ${rangeEnd} 汇报`;
    lines.push(header);
    let idx = 1;
    for (const [projectName, works] of grouped.entries()) {
      for (const work of works.values()) {
        if (period === 'day') {
          for (const f of work.facts) {
            const prefix = projectName !== '通用' ? `[${projectName}] ` : '';
            lines.push(`${idx++}. ${prefix}${formatFactSentence(f, audience, privacy)}`);
          }
        } else {
          const latest = work.facts[work.facts.length - 1];
          const stages = [...new Set(work.facts.map((f) => STAGE_LABELS[f.stage] || f.stage))];
          const prefix = projectName !== '通用' ? `[${projectName}] ` : '';
          const progression = stages.length > 1 ? `（历程：${stages.join(' → ')}）` : '';
          lines.push(
            `${idx++}. ${prefix}${formatFactSentence(latest, audience, privacy)}${progression}`
          );
        }
      }
    }
    return lines.join('\n');
  }

  if (audience === 'feishu') {
    const title =
      period === 'day'
        ? `## 工作日报（${rangeStart}）`
        : period === 'week'
          ? `## 工作周报（${rangeStart} ~ ${rangeEnd}）`
          : `## 月度总结（${rangeStart} ~ ${rangeEnd}）`;
    lines.push(title, '');

    const nextSteps = [];
    for (const [projectName, works] of grouped.entries()) {
      lines.push(`### ${projectName}`);
      for (const work of works.values()) {
        if (period === 'day') {
          for (const f of work.facts) {
            const stageTag = STAGE_LABELS[f.stage] || f.stage;
            lines.push(`- [${stageTag}] ${formatFactSentence(f, audience, privacy)}`);
            if (f.next_step) nextSteps.push(`${projectName}: ${cleanExternalLine(f.next_step, privacy)}`);
          }
        } else {
          const latest = work.facts[work.facts.length - 1];
          const base = work.priorBaseline
            ? `期初：${STAGE_LABELS[work.priorBaseline.stage] || work.priorBaseline.stage} → `
            : '';
          const timeline = work.facts
            .map((f) => `${f.effective_day.slice(5)} ${STAGE_LABELS[f.stage] || f.stage}`)
            .join(' → ');
          lines.push(`- **${cleanExternalLine(work.title, privacy)}**（${base}${timeline}）`);
          lines.push(`  - 最新进展：${formatFactSentence(latest, audience, privacy)}`);
          if (latest.next_step) {
            nextSteps.push(`${projectName}: ${cleanExternalLine(latest.next_step, privacy)}`);
          }
        }
      }
      lines.push('');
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
  lines.push(`# 个人工作账本（${rangeStart}${rangeEnd !== rangeStart ? ` ~ ${rangeEnd}` : ''}）`, '');
  for (const [projectName, works] of grouped.entries()) {
    lines.push(`## ${projectName}`);
    for (const work of works.values()) {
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
 * Never includes local paths, private notes, raw code, or unapproved facts.
 */
export function buildSanitizedModelPack({ period, rangeStart, rangeEnd, audience, facts, privacy = {} }) {
  const items = [];
  let seq = 1;
  for (const f of facts || []) {
    const shortId = `f${seq++}`;
    items.push({
      id: shortId,
      day: f.effective_day,
      project: displayProject(f, audience, privacy),
      stage: f.stage,
      stageLabel: STAGE_LABELS[f.stage] || f.stage,
      summary: cleanExternalLine(f.summary, privacy),
      qualifier: f.qualifier ? cleanExternalLine(f.qualifier, privacy) : null,
      nextStep: f.next_step ? cleanExternalLine(f.next_step, privacy) : null,
      priorStage: f.prior_baseline ? f.prior_baseline.stage : null,
    });
  }

  return {
    v: 1,
    period,
    range: { start: rangeStart, end: rangeEnd },
    audience,
    constraints: [
      '只能基于 facts 中的已确认条目进行改写，禁止编造未出现的工作或升级完成状态（例如不得把 committed 写成已上线/已验收）。',
      '必须保留每条 fact 的 qualifier（限定条件/阻塞原因/否定结论）与回滚状态。',
      '输出禁止包含任何本地文件路径或凭据。',
    ],
    facts: items,
  };
}
