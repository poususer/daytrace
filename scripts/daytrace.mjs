#!/usr/bin/env node
import fs from 'node:fs';
import {
  addNote,
  allowCompanyRepo,
  buildCompanyBrief,
  buildDraftBrief,
  checkTemplateFile,
  composeCompanyReport,
  confirmCandidate,
  correctExistingFact,
  DaytraceError,
  disableProjectContext,
  exportMarkdown,
  generateReport,
  getDayView,
  getSystemMode,
  ignoreCandidate,
  importTemplateFile,
  initBook,
  listArchives,
  listAvailableSources,
  listBooks,
  listDailyCheckpoints,
  listProjectContexts,
  listProjects,
  listTemplates,
  markDailySent,
  previewArchive,
  previewCompanyCoverage,
  revokeCompanyRepo,
  revokeProjectContext,
  scanRange,
  searchLedger,
  setArchiveRoot,
  setDefaultCompanyTemplate,
  setProjectContext,
  setSourceEnabled,
  setSystemMode,
  undoDailySent,
  writeArchive,
} from '../src/core/service.mjs';
import { formatLocalDay } from '../src/core/time.mjs';

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (!token.startsWith('--')) {
      positionals.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    let key;
    let val;
    if (eq > 0) {
      key = token.slice(2, eq);
      val = token.slice(eq + 1);
    } else {
      key = token.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        val = next;
        i++;
      } else {
        val = true;
      }
    }
    if (flags[key] === undefined) {
      flags[key] = val;
    } else if (Array.isArray(flags[key])) {
      flags[key].push(val);
    } else {
      flags[key] = [flags[key], val];
    }
  }
  return { positionals, flags };
}

function asList(val) {
  if (!val || val === true) return [];
  const arr = Array.isArray(val) ? val : [val];
  return arr.flatMap((v) => String(v).split(',')).map((s) => s.trim()).filter(Boolean);
}

function readStdinIfNeeded(val) {
  if (val && val !== '-') return String(val);
  if (!process.stdin.isTTY) {
    return fs.readFileSync(0, 'utf8').trim();
  }
  return '';
}

function printOutput(data, asJson, humanFormatter) {
  if (asJson) {
    process.stdout.write(JSON.stringify(data, null, 2) + '\n');
  } else {
    process.stdout.write(humanFormatter(data) + '\n');
  }
}

function formatTodayHuman(view) {
  if (view.view === 'shareable') {
    return JSON.stringify(view.pack, null, 2);
  }
  const lines = [`=== daytrace (${view.bookId}) · ${view.day} ===`];
  if (view.window?.label) {
    lines.push(`统计窗口: ${view.window.label}`);
  }
  if (view.scan?.sources?.length) {
    const srcText = view.scan.sources
      .map((s) => {
        const fw = s.filteredWorkers > 0 ? `,折叠worker:${s.filteredWorkers}` : '';
        return `${s.label}:${s.status}${s.gapCode ? `(${s.gapCode})` : ''}[+${s.inserted}/${s.fetched}${fw}]`;
      })
      .join(' | ');
    lines.push(`数据源: ${srcText}`);
  }

  lines.push('');
  lines.push(`【已确认事实 (${view.confirmedFacts.length})】`);
  if (view.confirmedFacts.length === 0) {
    lines.push('  (暂无)');
  } else {
    for (const f of view.confirmedFacts) {
      const qual = f.qualifier ? `（${f.qualifier}）` : '';
      const next = f.nextStep ? ` → ${f.nextStep}` : '';
      lines.push(`  - [${f.project} | ${f.stage} | ${f.visibility}] ${f.summary}${qual}${next}  (${f.factId})`);
    }
  }

  if (view.authorCheckItems?.length > 0) {
    lines.push('');
    lines.push(`【仅作者可见·待补归属核对 (${view.authorCheckItems.length})】`);
    for (const item of view.authorCheckItems) {
      lines.push(`  - (${item.factId}) ${item.prompt}`);
    }
  }

  lines.push('');
  lines.push(`【待核候选 (${view.pendingCount})】`);
  const projects = Object.keys(view.candidatesByProject);
  if (projects.length === 0) {
    lines.push('  (暂无)');
  } else {
    for (const p of projects) {
      lines.push(`  [${p}]`);
      for (const c of view.candidatesByProject[p]) {
        lines.push(`    - (${c.id}) [${c.adapter}/${c.kind}] ${c.label}${c.detail ? ` — ${c.detail}` : ''}`);
      }
    }
  }

  if (view.previousSessionCount > 0) {
    lines.push('');
    lines.push(
      `【上一轮深夜收尾·已自动隔开 (${view.previousSessionCount}，如需捎带进今日请执行 confirm <obs_id> --day ${view.day})】`
    );
    for (const p of Object.keys(view.previousSessionCandidates || {})) {
      lines.push(`  [${p}]`);
      for (const c of view.previousSessionCandidates[p]) {
        lines.push(`    - (${c.id}) [${c.adapter}/${c.kind}] ${c.label}`);
      }
    }
  }

  if (view.waitingItems.length > 0) {
    lines.push('');
    lines.push(`【持续等待中 (${view.waitingItems.length})】`);
    for (const w of view.waitingItems) {
      lines.push(`  - [${w.project}] ${w.title} (${w.workId})`);
    }
  }

  if (view.staleReports.length > 0) {
    lines.push('');
    lines.push(`【需留意：有 ${view.staleReports.length} 份历史报告受新事实/更正影响】`);
  }

  return lines.join('\n');
}

function showHelp() {
  return `daytrace - 本地优先的多 Agent 个人工作账本与日报/周报工具

用法:
  node scripts/daytrace.mjs <命令> [参数]

命令:
  brief [--profile company] [--template <id>] [--period day|week|month] [--day YYYY-MM-DD] [--from YYYY-MM-DD --to YYYY-MM-DD]
        [--audience wechat|feishu] [--reader general|handoff] [--project <项目>]
        [--sources <git,orca,...>] [--events-file <events.jsonl>] [--repo <path>]
        [--no-scan] [--max-bytes 8192]
      零确认、只读、前置脱敏起草包（加 --profile company 输出带摘要与槽位契约的公司核稿包；禁止用于 personal 账本）
  compose --profile company --input -|<file.json> [--template <id>] [--period day|week|month] [--day YYYY-MM-DD]
          [--audience wechat|feishu] [--reader general|handoff] [--project <项目>] [--sources ...] [--events-file ...] [--repo ...]
      核对模型提交的短句提案并按绑定模板排稿（硬校验引用、槽位边界、隐私脱敏、提交前缀与回滚/限定保留）
  archive list|preview|write|set-root [<dir>|--default] [--book work] [--period week|month] [--day YYYY-MM-DD] [--sources ...] [--events-file ...] [--repo ...] [--no-scan] [--json]
      管理个人周/月 Markdown 归档与存储目录（严守手改不覆盖、冲突另存候选、绝不把私密正文回传给模型）
  template list|check <file>|import <file>|default <id|reset> [--book work] [--json]
      校验、导入或切换公司汇报模板（仅允许三段语义槽与字数限制，拒绝脚本、URL 与路径注入）
  company coverage|allow-repo <path>|revoke-repo <path> [--book work] [--period day|week|month] [--json]
      预览公司出稿覆盖情况或管理可选工作仓库白名单（默认黑名单模式）
  mode [status|safe|normal] [--json]
      查看或切换全局安全模式（mode safe 一键暂停模型起草、模板与归档写入）
  sources [list | enable <id|all> | disable <id|all>] [--json]
      查看本机可用数据源或显式开启/关闭可选本地适配器（默认仅开 Git，其余按需启用）
  init [--book work] [--repo <path>] [--exclude <path>] [--author <name/email>] [--enable <id,id|all>]
      初始化工作账本（支持 work / personal 等多账本隔离）
  today [--book work] [--day YYYY-MM-DD] [--view local|shareable] [--no-scan] [--json]
      扫描入库并拉取本轮待核线索（有交稿水位线则接续其后；否则自动按睡眠空白切开昨晚收尾）
  mark-sent [--at <ISO>] [--report-id <rep_id>] [--note "<备注>"] [--undo] [--list] [--json]
      登记“本次日报已交”水位线（下次自动从这一刻接着算；加 --undo 一键撤回）
  scan [--book work] [--day YYYY-MM-DD] [--from YYYY-MM-DD --to YYYY-MM-DD] [--json]
      仅执行多源增量扫描入库
  note "<内容>" [--project <名>] [--day YYYY-MM-DD] [--stage note|explored|decided|blocked|verified|rolled_back]
       [--qualifier "<限定条件>"] [--next "<下一步>"] [--reportable] [--work "<事项标题>"] [--work-id <wrk_id>] [--json]
      一句话随手记（线下会议、失败探索、口头对齐；默认仅个人可见，加 --reportable 才进入对外汇报）
  confirm <obs_id> [--day YYYY-MM-DD] [--summary "<改写>"] [--stage committed|explored|verified|blocked|decided|rolled_back]
          [--qualifier "<限定条件>"] [--next "<下一步>"] [--private] [--work "<事项标题>"] [--work-id <wrk_id>] [--json]
      将一条扫描候选确认为正式工作事实（幂等不重复入账；捎带上一轮候选进今日时加 --day <今日>）
  ignore <obs_id> [--tombstone] [--json]
      忽略候选（加 --tombstone 彻底删除并防止重扫复活）
  correct <fact_id> [--summary "<新陈述>"] [--stage <阶段>] [--qualifier "<新限定>"] [--visibility reportable|private] [--retract] [--json]
      更正或撤回已确认事实，并自动标记受影响的历史报告
  report [--period day|week|month] [--day YYYY-MM-DD] [--from YYYY-MM-DD --to YYYY-MM-DD]
         [--audience wechat|feishu|personal] [--reader general|handoff] [--project <项目ID/别名>]
         [--format text|pack] [--pack-version 1|2] [--mark-sent] [--no-save] [--json]
      生成离线日报/周报/月报（仅基于已确认事实；--format pack 禁止与 personal 账本/受众合用）
  context set|disable|revoke|list <project> ...
      管理本人核准的项目对外称呼短语（支持按生效日演进与全时段隐私撤回）
  projects [--json]
      查看账本内项目列表及当前生效的对外称呼
  find "<关键词>" [--project <名>] [--limit 20] [--include-retracted] [--json]
      跨日回查历史决策、踩坑与进展（默认排除已撤回事实）
  export [--period month|week|day] [--day YYYY-MM-DD] [--out <file.md>]
      单向导出个人账本为整洁 Markdown
  books [--json]
      查看本机所有工作账本与存储位置`;
}

function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0] || 'help';
  const asJson = Boolean(flags.json);
  const bookId = flags.book ? String(flags.book) : undefined;

  try {
    if (cmd === 'help' || flags.help) {
      process.stdout.write(showHelp() + '\n');
      return;
    }

    if (cmd === 'brief' || cmd === 'draft-pack') {
      if (flags['max-bytes'] === true) {
        throw new Error('Missing value for --max-bytes.');
      }
      const profile = flags.profile ? String(flags.profile).trim().toLowerCase() : null;
      if (profile && profile !== 'company') {
        throw new DaytraceError('INVALID_PROFILE', `Unknown --profile "${flags.profile}". Expected "company".`, 2);
      }
      const commonOpts = {
        bookId,
        period: flags.period ? String(flags.period) : 'day',
        anchorDay: flags.day ? String(flags.day) : null,
        startDay: flags.from ? String(flags.from) : null,
        endDay: flags.to ? String(flags.to) : null,
        audience: flags.audience ? String(flags.audience) : 'wechat',
        reader: flags.reader ? String(flags.reader) : 'general',
        project: flags.project ? String(flags.project) : null,
        sources: flags.sources ? asList(flags.sources) : null,
        eventsFile: flags['events-file'] ? String(flags['events-file']) : null,
        repos: asList(flags.repo),
        runScan: !flags['no-scan'],
      };
      const res =
        profile === 'company'
          ? buildCompanyBrief({
              ...commonOpts,
              templateId: flags.template ? String(flags.template) : null,
              maxBytes: flags['max-bytes'] !== undefined ? Number(flags['max-bytes']) : 12288,
            })
          : buildDraftBrief({
              ...commonOpts,
              maxBytes: flags['max-bytes'] !== undefined ? Number(flags['max-bytes']) : 8192,
            });
      process.stdout.write(JSON.stringify(res) + '\n');
      return;
    }

    if (cmd === 'compose') {
      const profile = flags.profile ? String(flags.profile).trim().toLowerCase() : 'company';
      if (profile !== 'company') {
        throw new DaytraceError('INVALID_PROFILE', `Unknown --profile "${flags.profile}". Expected "company".`, 2);
      }
      const inputSpec = flags.input ? String(flags.input) : '-';
      let rawJson;
      if (inputSpec === '-') {
        rawJson = fs.readFileSync(0, 'utf8');
      } else {
        rawJson = fs.readFileSync(inputSpec, 'utf8');
      }
      rawJson = rawJson.replace(/^\uFEFF/, '');
      let proposal;
      try {
        proposal = JSON.parse(rawJson);
      } catch (err) {
        throw new DaytraceError('INVALID_PROPOSAL', `Failed to parse proposal JSON: ${err.message}`, 2);
      }
      const res = composeCompanyReport({
        proposal,
        bookId,
        period: flags.period ? String(flags.period) : 'day',
        anchorDay: flags.day ? String(flags.day) : null,
        startDay: flags.from ? String(flags.from) : null,
        endDay: flags.to ? String(flags.to) : null,
        audience: flags.audience ? String(flags.audience) : 'wechat',
        reader: flags.reader ? String(flags.reader) : 'general',
        project: flags.project ? String(flags.project) : null,
        templateId: flags.template ? String(flags.template) : null,
        sources: flags.sources ? asList(flags.sources) : null,
        eventsFile: flags['events-file'] ? String(flags['events-file']) : null,
        repos: asList(flags.repo),
        runScan: !flags['no-scan'],
        maxBytes: flags['max-bytes'] !== undefined ? Number(flags['max-bytes']) : 12288,
      });
      process.stdout.write(JSON.stringify(res, null, 2) + '\n');
      if (res.status !== 'approved') {
        process.exitCode = 5;
      }
      return;
    }

    if (cmd === 'archive') {
      const sub = positionals[1] || 'list';
      if (sub === 'list') {
        const res = listArchives({
          bookId,
          period: flags.period ? String(flags.period) : null,
        });
        printOutput(res, asJson, (r) => {
          const rootTag = r.archiveRootConfigured ? '已确认' : '未自定，默认';
          if (r.archives.length === 0) return `(尚无个人周期档案，目录: ${r.archiveRoot} [${rootTag}])`;
          const header = `个人档案目录: ${r.archiveRoot} [${rootTag}]`;
          const rows = r.archives
            .map(
              (a) =>
                `- [${a.period}] ${a.startDay} ~ ${a.endDay} → ${a.relPath} (${a.totalItems} 项${a.handEdited ? ', 已手改' : ''})`
            )
            .join('\n');
          return `${header}\n${rows}`;
        });
        return;
      }
      if (sub === 'set-root') {
        const useDefault = Boolean(flags.default);
        const dir = positionals[2] ? String(positionals[2]) : null;
        if (useDefault && dir) {
          throw new DaytraceError('INVALID_ARCHIVE_ROOT', '不能同时指定目录路径与 --default。', 2);
        }
        if (!useDefault && !dir) {
          throw new DaytraceError('INVALID_ARCHIVE_ROOT', '请提供归档目录路径，或传 --default 确认使用默认目录。', 2);
        }
        const res = setArchiveRoot({
          bookId,
          rootPath: dir,
          useDefault,
        });
        printOutput(
          res,
          asJson,
          (r) => `已保存个人档案目录 (${r.bookId}): ${r.archiveRoot}${r.isDefault ? ' (默认目录)' : ''}`
        );
        return;
      }
      const archOpts = {
        bookId,
        period: flags.period ? String(flags.period) : 'week',
        anchorDay: flags.day ? String(flags.day) : null,
        sources: flags.sources ? asList(flags.sources) : null,
        eventsFile: flags['events-file'] ? String(flags['events-file']) : null,
        repos: asList(flags.repo),
        runScan: !flags['no-scan'],
      };
      if (sub === 'preview') {
        const res = previewArchive(archOpts);
        printOutput(res, asJson, (r) =>
          `归档预览 (${r.bookId} · ${r.period} ${r.startDay}~${r.endDay}): ${r.relPath} | 事实 ${r.factCount} + 线索 ${r.observationCount}${
            r.handEdited ? ' | 原件已手改（写入将另存候选）' : ''
          }`
        );
        return;
      }
      if (sub === 'write') {
        const res = writeArchive(archOpts);
        printOutput(res, asJson, (r) => {
          if (r.status === 'conflict') {
            return `原件受保护未覆盖 (${r.reason}): ${r.relPath}\n已生成候选文件: ${r.candidateRelPath}`;
          }
          return `个人档案 [${r.status}]: ${r.relPath} (事实 ${r.factCount} + 线索 ${r.observationCount})`;
        });
        if (res.status === 'conflict') process.exitCode = 4;
        return;
      }
      throw new DaytraceError('INVALID_COMMAND', `未知 archive 子命令: ${sub}。支持 list / preview / write / set-root。`, 2);
    }

    if (cmd === 'template') {
      const sub = positionals[1] || 'list';
      if (sub === 'list') {
        const res = listTemplates();
        printOutput(res, asJson, (r) =>
          r.templates
            .map((t) => `- ${t.id}${t.builtin ? ' (内置)' : ''} | 栏目: ${t.sections.map((s) => s.title).join(' / ')} | digest=${t.digest}`)
            .join('\n')
        );
        return;
      }
      if (sub === 'check') {
        const filePath = positionals[2];
        if (!filePath) throw new DaytraceError('INVALID_ARGUMENT', '请提供模板 JSON 文件路径。', 2);
        const res = checkTemplateFile(filePath);
        printOutput(res, asJson, (r) => `模板校验通过: ${r.template.id} (digest=${r.digest})`);
        return;
      }
      if (sub === 'import') {
        const filePath = positionals[2];
        if (!filePath) throw new DaytraceError('INVALID_ARGUMENT', '请提供模板 JSON 文件路径。', 2);
        const res = importTemplateFile(filePath);
        printOutput(res, asJson, (r) => `已导入模板: ${r.id} (digest=${r.digest})`);
        return;
      }
      if (sub === 'default') {
        const targetId = positionals[2];
        if (!targetId) throw new DaytraceError('INVALID_ARGUMENT', '请提供模板 ID 或 reset。', 2);
        const res = setDefaultCompanyTemplate({ bookId, templateId: targetId });
        printOutput(res, asJson, (r) => `账本 "${r.bookId}" 默认公司模板已设为: ${r.defaultTemplate} (digest=${r.digest})`);
        return;
      }
      throw new DaytraceError('INVALID_COMMAND', `未知 template 子命令: ${sub}。支持 list / check / import / default。`, 2);
    }

    if (cmd === 'company') {
      const sub = positionals[1] || 'coverage';
      if (sub === 'coverage') {
        const res = previewCompanyCoverage({
          bookId,
          period: flags.period ? String(flags.period) : 'day',
          anchorDay: flags.day ? String(flags.day) : null,
          sources: flags.sources ? asList(flags.sources) : null,
          eventsFile: flags['events-file'] ? String(flags['events-file']) : null,
          repos: asList(flags.repo),
          runScan: !flags['no-scan'],
        });
        printOutput(res, asJson, (r) =>
          `公司出稿覆盖预览 (${r.period}): ${r.projectCount} 个项目, ${r.cardCount} 条材料 (已验收 ${r.bySlot.accepted} / 推进中 ${r.bySlot.progress} / 风险与下步 ${r.bySlot.riskNext})`
        );
        return;
      }
      if (sub === 'allow-repo' || sub === 'revoke-repo') {
        const repoPath = positionals[2];
        if (!repoPath) throw new DaytraceError('INVALID_ARGUMENT', '请提供仓库路径。', 2);
        const res =
          sub === 'allow-repo'
            ? allowCompanyRepo({ bookId, repoPath })
            : revokeCompanyRepo({ bookId, repoPath });
        printOutput(res, asJson, (r) => `已更新公司仓库白名单 (${r.action})，当前共 ${r.repoAllowlist.length} 个。`);
        return;
      }
      throw new DaytraceError('INVALID_COMMAND', `未知 company 子命令: ${sub}。支持 coverage / allow-repo / revoke-repo。`, 2);
    }

    if (cmd === 'mode') {
      const target = positionals[1] || 'status';
      if (target === 'status') {
        const res = getSystemMode();
        printOutput(res, asJson, (r) => `当前模式: ${r.mode}`);
        return;
      }
      const res = setSystemMode({ mode: target });
      printOutput(res, asJson, (r) => `已切换全局模式为: ${r.mode}`);
      return;
    }

    if (cmd === 'sources') {
      const sub = positionals[1] || 'list';
      if (sub === 'list') {
        const res = listAvailableSources({ bookId });
        printOutput(res, asJson, (r) => {
          const lines = [`数据源配置 (${r.bookId}):`];
          for (const s of r.sources) {
            const state = s.enabled ? '已开启' : '未开启';
            const found = s.detected ? '本机已检测到' : '未检测到';
            lines.push(`  - ${s.id} (${s.label}): ${state} | ${found}`);
          }
          return lines.join('\n');
        });
        return;
      }
      if (sub === 'enable' || sub === 'disable') {
        const target = positionals[2];
        if (!target) throw new Error(`请指定数据源 ID，例如: sources ${sub} orca`);
        const res = setSourceEnabled({ bookId, adapterId: target, enabled: sub === 'enable' });
        printOutput(res, asJson, (r) => `已${r.enabled ? '开启' : '关闭'}账本 "${r.bookId}" 的数据源: ${r.source}`);
        return;
      }
      throw new Error(`未知 sources 子命令: ${sub}。支持 list / enable / disable。`);
    }

    if (cmd === 'books') {
      const res = listBooks();
      printOutput(res, asJson, (r) =>
        `数据目录: ${r.dataRoot}\n默认账本: ${r.defaultBook}\n已有账本: ${r.books.join(', ') || '(尚未初始化)'}`
      );
      return;
    }

    if (cmd === 'projects') {
      const res = listProjects({ bookId, day: flags.day ? String(flags.day) : formatLocalDay() });
      printOutput(res, asJson, (r) => {
        if (r.projects.length === 0) return '(暂无项目)';
        return r.projects
          .map(
            (p) =>
              `- ${p.id} | ${p.slug} (${p.name})${p.active_context_phrase ? ` → 对外称呼: ${p.active_context_phrase}` : ''}`
          )
          .join('\n');
      });
      return;
    }

    if (cmd === 'context') {
      const sub = positionals[1];
      if (sub === 'set') {
        const project = positionals[2] || (flags.project ? String(flags.project) : '');
        if (!project) throw new Error('请指定项目 ID、slug 或名称');
        const phrase = flags.phrase ? String(flags.phrase) : positionals.slice(3).join(' ');
        const res = setProjectContext({
          bookId,
          project,
          phrase,
          validFrom: flags.from ? String(flags.from) : formatLocalDay(),
          sourceRevId: flags['source-rev'] ? String(flags['source-rev']) : null,
        });
        printOutput(
          res,
          asJson,
          (r) =>
            `已登记项目对外称呼: ${r.projectSlug} → "${r.phrase}" (生效日 ${r.validFrom})${
              r.affectedReports.length > 0 ? `；已标旧 ${r.affectedReports.length} 份报告` : ''
            }`
        );
        return;
      }
      if (sub === 'disable') {
        const project = positionals[2] || (flags.project ? String(flags.project) : '');
        if (!project) throw new Error('请指定项目 ID、slug 或名称');
        const res = disableProjectContext({
          bookId,
          project,
          validFrom: flags.from ? String(flags.from) : formatLocalDay(),
        });
        printOutput(res, asJson, (r) => `已从 ${r.validFrom} 起停用 ${r.projectSlug} 的对外称呼短语`);
        return;
      }
      if (sub === 'revoke') {
        const project = positionals[2] || (flags.project ? String(flags.project) : '');
        if (!project) throw new Error('请指定项目 ID、slug 或名称');
        const res = revokeProjectContext({ bookId, project });
        printOutput(
          res,
          asJson,
          (r) =>
            `已全时段撤回 ${r.projectSlug} 的对外称呼短语（撤回 ${r.revokedCount} 版，标旧 ${r.affectedReports.length} 份报告）`
        );
        return;
      }
      if (sub === 'list' || !sub) {
        const res = listProjectContexts({
          bookId,
          project: flags.project ? String(flags.project) : positionals[2] || null,
          includeRevoked: Boolean(flags['include-revoked']),
        });
        printOutput(res, asJson, (r) => {
          if (r.contexts.length === 0) return '(尚未登记对外称呼短语)';
          return r.contexts
            .map(
              (c) =>
                `- [${c.project_slug}] "${c.phrase || '(已停用)'}" (自 ${c.valid_from}${c.revoked_at ? ', 已撤回' : ''}) (${c.id})`
            )
            .join('\n');
        });
        return;
      }
      throw new Error(`未知 context 子命令: ${sub}。支持 set / disable / revoke / list。`);
    }

    if (cmd === 'init') {
      const res = initBook({
        bookId: bookId || 'work',
        repos: asList(flags.repo),
        excludePaths: asList(flags.exclude),
        authors: asList(flags.author),
        enableAdapters: asList(flags.enable),
        setDefault: flags['no-default'] ? false : true,
      });
      printOutput(res, asJson, (r) => `已初始化账本 "${r.bookId}"\n存储路径: ${r.bookDir}`);
      return;
    }

    if (cmd === 'scan') {
      const startDay = flags.from ? String(flags.from) : flags.day ? String(flags.day) : formatLocalDay();
      const endDay = flags.to ? String(flags.to) : startDay;
      const res = scanRange({ bookId, startDay, endDay });
      printOutput(res, asJson, (r) => {
        const lines = [`扫描完成 (${r.bookId}: ${r.range.startDay} ~ ${r.range.endDay})`];
        for (const s of r.sources) {
          lines.push(`  - ${s.label}: ${s.status}${s.gapCode ? ` (${s.gapCode})` : ''} | 新增 ${s.inserted} / 重复 ${s.skippedDuplicate}`);
        }
        return lines.join('\n');
      });
      return;
    }

    if (cmd === 'today') {
      const day = flags.day ? String(flags.day) : null;
      const viewMode = flags.view ? String(flags.view) : 'local';
      const res = getDayView({ bookId, day, view: viewMode, runScan: !flags['no-scan'] });
      printOutput(res, asJson, formatTodayHuman);
      return;
    }

    if (cmd === 'mark-sent' || cmd === 'checkpoint') {
      if (flags.undo) {
        const res = undoDailySent({ bookId });
        printOutput(res, asJson, (r) =>
          r.undone ? `已撤回最近一次交稿水位线 (${r.removed.checkpointId}, ${r.removed.cutoffIso})` : '当前没有可撤回的交稿水位线。'
        );
        return;
      }
      if (flags.list) {
        const res = listDailyCheckpoints({ bookId, limit: flags.limit ? Number(flags.limit) : 10 });
        printOutput(res, asJson, (r) => {
          if (r.checkpoints.length === 0) return '(尚未登记过交稿水位线)';
          return r.checkpoints
            .map((c) => `- ${c.checkpointId} | ${c.cutoffIso}${c.note ? ` (${c.note})` : ''}`)
            .join('\n');
        });
        return;
      }
      const res = markDailySent({
        bookId,
        at: flags.at ? String(flags.at) : null,
        reportId: flags['report-id'] ? String(flags['report-id']) : null,
        note: flags.note ? String(flags.note) : null,
      });
      printOutput(res, asJson, (r) => `已登记交稿水位线 (${r.checkpointId} @ ${r.cutoffIso})，下次 today 将自动从此时刻接续。`);
      return;
    }

    if (cmd === 'note') {
      const text = readStdinIfNeeded(positionals.slice(1).join(' ') || flags.summary);
      const res = addNote({
        bookId,
        day: flags.day ? String(flags.day) : formatLocalDay(),
        project: flags.project ? String(flags.project) : 'general',
        workItemId: flags['work-id'] ? String(flags['work-id']) : null,
        workTitle: flags.work ? String(flags.work) : undefined,
        workStatus: flags.status ? String(flags.status) : 'active',
        stage: flags.stage ? String(flags.stage) : 'note',
        summary: text,
        qualifier: flags.qualifier ? String(flags.qualifier) : null,
        nextStep: flags.next ? String(flags.next) : null,
        personalNote: flags['personal-note'] ? String(flags['personal-note']) : null,
        visibility: flags.reportable ? 'reportable' : 'private',
        accept: Boolean(flags.accept),
        acceptVersion: flags.version ? String(flags.version) : null,
        acceptEnvironment: flags.environment ? String(flags.environment) : null,
        acceptScope: flags.scope ? String(flags.scope) : null,
      });
      printOutput(res, asJson, (r) => `已记录 (${r.factId}, 事项 ${r.workItemId}) [${r.day}]`);
      return;
    }

    if (cmd === 'confirm') {
      const obsId = positionals[1];
      if (!obsId) throw new Error('请提供候选 ID，例如: confirm obs_xxxx');
      const res = confirmCandidate({
        bookId,
        obsId,
        effectiveDay: flags.day ? String(flags.day) : undefined,
        summary: flags.summary ? String(flags.summary) : undefined,
        workItemId: flags['work-id'] ? String(flags['work-id']) : null,
        workTitle: flags.work ? String(flags.work) : undefined,
        workStatus: flags.status ? String(flags.status) : undefined,
        stage: flags.stage ? String(flags.stage) : undefined,
        qualifier: flags.qualifier ? String(flags.qualifier) : undefined,
        nextStep: flags.next ? String(flags.next) : undefined,
        personalNote: flags['personal-note'] ? String(flags['personal-note']) : undefined,
        visibility: flags.private ? 'private' : 'reportable',
      });
      printOutput(res, asJson, (r) => `已确认入账 (${r.factId}, 事项 ${r.workItemId})`);
      return;
    }

    if (cmd === 'ignore') {
      const obsId = positionals[1];
      if (!obsId) throw new Error('请提供候选 ID，例如: ignore obs_xxxx');
      const res = ignoreCandidate({ bookId, obsId, tombstone: Boolean(flags.tombstone) });
      printOutput(res, asJson, (r) =>
        r.tombstone ? `已彻底删除并禁止重扫复活 (${r.obsId})` : `已忽略候选 (${r.obsId})`
      );
      return;
    }

    if (cmd === 'correct') {
      const factId = positionals[1];
      if (!factId) throw new Error('请提供事实 ID，例如: correct fct_xxxx');
      const res = correctExistingFact({
        bookId,
        factId,
        summary: flags.summary ? String(flags.summary) : undefined,
        stage: flags.stage ? String(flags.stage) : undefined,
        qualifier: flags.qualifier !== undefined ? String(flags.qualifier) : undefined,
        nextStep: flags.next !== undefined ? String(flags.next) : undefined,
        personalNote: flags['personal-note'] !== undefined ? String(flags['personal-note']) : undefined,
        visibility: flags.visibility ? String(flags.visibility) : undefined,
        workStatus: flags.status ? String(flags.status) : undefined,
        retract: Boolean(flags.retract),
        accept: Boolean(flags.accept),
        acceptVersion: flags.version ? String(flags.version) : null,
        acceptEnvironment: flags.environment ? String(flags.environment) : null,
        acceptScope: flags.scope ? String(flags.scope) : null,
      });
      printOutput(
        res,
        asJson,
        (r) =>
          `已更正 ${r.factId} → v${r.revNo} (${r.newRevId})${
            r.affectedReports.length > 0 ? `；已标记 ${r.affectedReports.length} 份旧报告过期` : ''
          }`
      );
      return;
    }

    if (cmd === 'report') {
      const period = flags.period ? String(flags.period) : 'day';
      const anchorDay = flags.day ? String(flags.day) : null;
      const audience = flags.audience ? String(flags.audience) : 'wechat';
      const reader = flags.reader ? String(flags.reader) : 'general';
      const project = flags.project ? String(flags.project) : null;
      const format = flags.format ? String(flags.format) : 'text';
      if (flags['pack-version'] === true) {
        throw new Error('Missing value for --pack-version. Expected 1 or 2.');
      }
      const packVersion = flags['pack-version'] !== undefined ? Number(flags['pack-version']) : 1;
      const res = generateReport({
        bookId,
        period,
        anchorDay,
        startDay: flags.from ? String(flags.from) : null,
        endDay: flags.to ? String(flags.to) : null,
        audience,
        reader,
        project,
        format,
        packVersion,
        markSent: Boolean(flags['mark-sent']),
        save: !flags['no-save'],
      });
      if (format === 'pack') {
        process.stdout.write(JSON.stringify(res.pack, null, 2) + '\n');
      } else {
        printOutput(res, asJson, (r) => {
          let out = r.content;
          if (r.authorCheckItems?.length > 0) {
            out += '\n\n[仅作者可见·以下条目因缺归属对象暂未放进外发稿]\n';
            out += r.authorCheckItems.map((i) => `- (${i.factId}) ${i.prompt}`).join('\n');
          }
          return out;
        });
      }
      return;
    }

    if (cmd === 'find') {
      const query = positionals.slice(1).join(' ').trim();
      if (!query) throw new Error('请提供查询关键词');
      const res = searchLedger({
        bookId,
        query,
        project: flags.project ? String(flags.project) : null,
        limit: flags.limit ? Number(flags.limit) : 20,
        includeRetracted: Boolean(flags['include-retracted']),
      });
      printOutput(res, asJson, (r) => {
        if (r.count === 0) return `未找到与 "${r.query}" 相关的记录。`;
        return r.results
          .map(
            (x) =>
              `- [${x.effective_day} | ${x.project_name} | ${x.stage}${x.retracted ? ' | 已撤回' : ''}] ${x.summary}${
                x.qualifier ? `（${x.qualifier}）` : ''
              } (${x.fact_id})`
          )
          .join('\n');
      });
      return;
    }

    if (cmd === 'export') {
      const res = exportMarkdown({
        bookId,
        period: flags.period ? String(flags.period) : 'month',
        anchorDay: flags.day ? String(flags.day) : formatLocalDay(),
        startDay: flags.from ? String(flags.from) : null,
        endDay: flags.to ? String(flags.to) : null,
      });
      if (flags.out) {
        fs.writeFileSync(String(flags.out), res.content + '\n', 'utf8');
        process.stdout.write(`已导出 Markdown 至 ${flags.out}\n`);
      } else {
        process.stdout.write(res.content + '\n');
      }
      return;
    }

    throw new Error(`未知命令: ${cmd}。运行 help 查看用法。`);
  } catch (err) {
    const codeTag = err?.code ? `[${err.code}] ` : '';
    process.stderr.write(`daytrace error: ${codeTag}${err.message}\n`);
    process.exitCode = err?.exitCode ? err.exitCode : 1;
  }
}

main();
