import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  addNote,
  buildCompanyBrief,
  checkTemplateFile,
  composeCompanyReport,
  correctExistingFact,
  importTemplateFile,
  initBook,
  listArchives,
  listTemplates,
  previewArchive,
  previewCompanyCoverage,
  setDefaultCompanyTemplate,
  setSystemMode,
  writeArchive,
} from '../src/core/service.mjs';

const CLI_PATH = path.resolve('scripts/daytrace.mjs');
const BENCH_PATH = path.resolve('evals/bench.mjs');

function makeTempDir(prefix = 'daytrace-dual-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(args, env, input = undefined) {
  return execFileSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
    input,
  });
}

test('company/1 brief & compose: pragmatic acceptance, rollback protection, jargon/metric rejection, digest drift, and safe mode', () => {
  const root = makeTempDir('daytrace-comp-');
  const eventsPath = path.join(root, 'events.jsonl');
  try {
    initBook({ bookId: 'work', dataRoot: root });
    const nowMs = new Date('2026-12-26T20:00:00+08:00').getTime();

    // 1. Explicit --accept note enters accepted slot; ordinary correction drops acceptance back to progress
    const accepted = addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-26',
      project: 'refund',
      summary: '单笔退款流程完成线上验收',
      visibility: 'reportable',
      accept: true,
      acceptScope: '单笔退款',
      acceptVersion: 'v2.4.1',
      acceptEnvironment: '生产环境',
    });

    // 2. Rollback fact must be marked mustKeep and placed in riskNext
    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-26',
      project: 'recon',
      stage: 'rolled_back',
      visibility: 'reportable',
      summary: '对账页筛选灰度异常已回滚',
    });

    // 3. Local-only verified fact stays in progress with qualifier preserved
    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-26',
      project: 'importer',
      stage: 'verified',
      visibility: 'reportable',
      summary: '订单批量导入超时修复',
      qualifier: '仅本地小样通过，大文件仍超时',
      nextStep: '周一由产品补充压测样本',
    });

    // 4. Private fact must never enter company brief
    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-26',
      project: 'orders',
      stage: 'note',
      visibility: 'private',
      summary: 'SENTINEL_COMP_PRIVATE_NOTE',
    });

    // 5. Orca done item with explicit online acceptance remark pragmatically enters accepted
    fs.writeFileSync(
      eventsPath,
      [
        JSON.stringify({
          time: '2026-12-26T15:00:00+08:00',
          id: 'orca-smoke-1',
          project: 'gem-trade',
          actor: 'self',
          kind: 'orca.item',
          label: '服务端重启自动恢复对局',
          detail: 'Orca 事项 #144 (done) · 结单备注: 线上冒烟已验证通过',
        }),
        JSON.stringify({
          time: '2026-12-26T16:00:00+08:00',
          id: 'git-other-1',
          project: 'gem-trade',
          actor: 'other',
          kind: 'git.commit',
          label: 'SENTINEL_OTHER_AUTHOR_COMMIT',
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const brief = buildCompanyBrief({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: eventsPath,
      nowMs,
    });
    const briefJson = JSON.stringify(brief);
    assert.equal(brief.v, 1);
    assert.equal(brief.kind, 'company_brief');
    assert.equal(briefJson.includes('SENTINEL_COMP_PRIVATE_NOTE'), false);
    assert.equal(briefJson.includes('SENTINEL_OTHER_AUTHOR_COMMIT'), false);
    assert.equal(brief.coverage.excludedNonSelf, 1);

    const rbCard = brief.cards.find((c) => c.project === 'recon');
    const acceptCard = brief.cards.find((c) => c.project === 'refund');
    const orcaAcceptCard = brief.cards.find((c) => c.project === 'gem-trade');
    const localCard = brief.cards.find((c) => c.project === 'importer');
    assert.equal(rbCard.slot, 'riskNext');
    assert.equal(rbCard.mustKeep, true);
    assert.equal(acceptCard.slot, 'accepted');
    assert.equal(orcaAcceptCard.slot, 'accepted');
    assert.equal(localCard.slot, 'progress');

    // Valid plain-language proposal passes compose and automatically preserves qualifier & nextStep
    const goodRes = composeCompanyReport({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: eventsPath,
      nowMs: nowMs + 5000,
      proposal: {
        v: 1,
        asOf: brief.asOf,
        digest: brief.digest,
        items: [
          { refs: [acceptCard.ref], object: '退款服务', change: '完成单笔退款线上验收' },
          { refs: [orcaAcceptCard.ref], object: '在线对战服务', change: '上线服务端重启自动恢复对局能力' },
          { refs: [localCard.ref], object: '订单批量导入', change: '提交超时修复并验证小样通过' },
          { refs: [rbCard.ref], object: '对账页面筛选', change: '灰度出现异常，已回滚本次改动' },
        ],
      },
    });
    assert.equal(goodRes.status, 'approved');
    assert.match(goodRes.body, /【已验收成果】/);
    assert.match(goodRes.body, /【推进中】/);
    assert.match(goodRes.body, /【风险与下步】/);
    assert.match(goodRes.body, /大文件仍超时/);
    assert.match(goodRes.body, /周一由产品补充压测样本/);

    // Bad proposal omitting rollback + using raw commit prefix + fabricating 30% metric is rejected with fallbackBody
    const badRes = composeCompanyReport({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: eventsPath,
      nowMs: nowMs + 5000,
      proposal: {
        v: 1,
        asOf: brief.asOf,
        digest: brief.digest,
        items: [
          { refs: [localCard.ref], object: '订单导入', change: 'fix(import): 导入效率提升 30%' },
        ],
      },
    });
    assert.equal(badRes.status, 'rejected');
    const badCodes = new Set(badRes.issues.map((i) => i.code));
    assert.ok(badCodes.has('RAW_COMMIT_PREFIX'));
    assert.ok(badCodes.has('MISSING_RISK_ITEM'));
    assert.ok(badRes.fallbackBody.includes('对账页筛选灰度异常已回滚'));

    // Ordinary correction of an accepted fact drops manual_accept_v1 & invalidates old digest!
    correctExistingFact({
      bookId: 'work',
      dataRoot: root,
      factId: accepted.factId,
      stage: 'committed',
      summary: '单笔退款代码再次微调待重验',
    });
    assert.throws(
      () =>
        composeCompanyReport({
          bookId: 'work',
          dataRoot: root,
          anchorDay: '2026-12-26',
          sources: [],
          eventsFile: eventsPath,
          nowMs: nowMs + 5000,
          proposal: { v: 1, asOf: brief.asOf, digest: brief.digest, items: [] },
        }),
      /DIGEST_MISMATCH|changed since brief/i
    );
    const briefAfterCorrect = buildCompanyBrief({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: eventsPath,
      nowMs,
    });
    assert.equal(briefAfterCorrect.cards.find((c) => c.project === 'refund').slot, 'progress');

    // Safe mode blocks company brief, while company coverage preview still works read-only
    setSystemMode({ mode: 'safe', dataRoot: root });
    assert.throws(
      () => buildCompanyBrief({ bookId: 'work', dataRoot: root, anchorDay: '2026-12-26', sources: [], nowMs }),
      /Safe mode is active/i
    );
    const cov = previewCompanyCoverage({ bookId: 'work', dataRoot: root, anchorDay: '2026-12-26', sources: [], nowMs });
    assert.ok(cov.cardCount >= 1);
    setSystemMode({ mode: 'normal', dataRoot: root });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('template/1 validation: imports valid template, applies to company brief/compose, and rejects unsafe fields or state-forging titles', () => {
  const root = makeTempDir('daytrace-tpl-');
  const validPath = path.join(root, 'team-week.json');
  const badFieldPath = path.join(root, 'bad-field.json');
  const badTitlePath = path.join(root, 'bad-title.json');
  try {
    initBook({ bookId: 'work', dataRoot: root });

    fs.writeFileSync(
      validPath,
      JSON.stringify({
        v: 1,
        id: 'team-week',
        sections: [
          { slot: 'accepted', title: '本周验收' },
          { slot: 'progress', title: '在办事项' },
          { slot: 'riskNext', title: '需协调与下周' },
        ],
        maxItems: 6,
        maxChars: 800,
      }),
      'utf8'
    );
    const checked = checkTemplateFile(validPath);
    assert.equal(checked.template.id, 'team-week');
    importTemplateFile(validPath, root);
    setDefaultCompanyTemplate({ bookId: 'work', dataRoot: root, templateId: 'team-week' });
    assert.ok(listTemplates(root).templates.some((t) => t.id === 'team-week'));

    // Reject unknown field (e.g. unsupported hours/cost column)
    fs.writeFileSync(
      badFieldPath,
      JSON.stringify({
        v: 1,
        id: 'bad-tpl',
        sections: [
          { slot: 'accepted', title: 'A' },
          { slot: 'progress', title: 'B' },
          { slot: 'riskNext', title: 'C' },
        ],
        workHours: true,
      }),
      'utf8'
    );
    assert.throws(() => checkTemplateFile(badFieldPath), /unsupported field/i);

    // Reject state-forging title
    fs.writeFileSync(
      badTitlePath,
      JSON.stringify({
        v: 1,
        id: 'forge-tpl',
        sections: [
          { slot: 'accepted', title: '全部完成' },
          { slot: 'progress', title: '推进中' },
          { slot: 'riskNext', title: '风险' },
        ],
      }),
      'utf8'
    );
    assert.throws(() => checkTemplateFile(badTitlePath), /unsafe section title/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('archive/1 personal weekly/monthly archive: preserves private notes, stays unchanged on re-run, protects hand edits with candidate file, and never leaks body in preview', () => {
  const root = makeTempDir('daytrace-arch-');
  const eventsPath = path.join(root, 'week-events.jsonl');
  try {
    initBook({ bookId: 'work', dataRoot: root });
    const nowMs = new Date('2026-12-26T20:00:00+08:00').getTime();

    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-24',
      project: 'importer',
      stage: 'explored',
      visibility: 'private',
      summary: '方案 B 大文件压测超时踩坑',
      qualifier: '50 万行下超过 120s',
      personalNote: 'PRIVATE_REASON_MEMORY_SPIKE_DETAIL',
      nextStep: '切回方案 A 增量优化',
    });

    fs.writeFileSync(
      eventsPath,
      JSON.stringify({
        time: '2026-12-25T11:00:00+08:00',
        id: 'ev-live-1',
        project: 'orders',
        actor: 'self',
        kind: 'git.commit',
        label: '提交订单分片导出优化',
      }) + '\n',
      'utf8'
    );

    // 1. Preview never leaks private body into JSON
    const prev = previewArchive({
      bookId: 'work',
      dataRoot: root,
      period: 'week',
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: eventsPath,
      nowMs,
    });
    assert.equal(prev.factCount, 1);
    assert.equal(prev.observationCount, 1);
    assert.equal(JSON.stringify(prev).includes('PRIVATE_REASON_MEMORY_SPIKE_DETAIL'), false);

    // 2. First write creates weekly archive with full private context & live clues
    const w1 = writeArchive({
      bookId: 'work',
      dataRoot: root,
      period: 'week',
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: eventsPath,
      nowMs,
    });
    assert.equal(w1.status, 'created');
    const archivePath = path.join(root, 'archives', w1.relPath);
    const content = fs.readFileSync(archivePath, 'utf8');
    assert.match(content, /PRIVATE_REASON_MEMORY_SPIKE_DETAIL/);
    assert.match(content, /提交订单分片导出优化/);

    // 3. Re-running with same data returns unchanged without touching file
    const w2 = writeArchive({
      bookId: 'work',
      dataRoot: root,
      period: 'week',
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: eventsPath,
      nowMs,
    });
    assert.equal(w2.status, 'unchanged');

    // 4. Hand-editing original protects it and writes a .candidate-<hash>.md file
    fs.appendFileSync(archivePath, '\n## 我的手工复盘补充\n今天学到一条重要经验。\n', 'utf8');
    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-26',
      project: 'orders',
      stage: 'decided',
      visibility: 'reportable',
      summary: '新增一条周六决策记录',
    });
    const w3 = writeArchive({
      bookId: 'work',
      dataRoot: root,
      period: 'week',
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: eventsPath,
      nowMs,
    });
    assert.equal(w3.status, 'conflict');
    assert.equal(w3.reason, 'hand_edited');
    assert.ok(w3.candidateRelPath);
    // Original hand-edited content is 100% preserved
    assert.match(fs.readFileSync(archivePath, 'utf8'), /我的手工复盘补充/);
    // Candidate contains the new Saturday decision
    const candContent = fs.readFileSync(path.join(root, 'archives', w3.candidateRelPath), 'utf8');
    assert.match(candContent, /新增一条周六决策记录/);

    // 5. listArchives reports handEdited=true; monthly archive writes independently
    const listed = listArchives({ bookId: 'work', dataRoot: root });
    assert.equal(listed.archives.length, 1);
    assert.equal(listed.archives[0].handEdited, true);

    const wMonth = writeArchive({
      bookId: 'work',
      dataRoot: root,
      period: 'month',
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: eventsPath,
      nowMs,
    });
    assert.equal(wMonth.status, 'created');
    assert.match(wMonth.relPath, /monthly\/2026\/2026-12\.md$/);

    // 6. Safe mode blocks archive write
    setSystemMode({ mode: 'safe', dataRoot: root });
    assert.throws(
      () =>
        writeArchive({
          bookId: 'work',
          dataRoot: root,
          period: 'month',
          anchorDay: '2026-12-26',
          sources: [],
          nowMs,
        }),
      /Safe mode is active/i
    );
    setSystemMode({ mode: 'normal', dataRoot: root });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('CLI dual-output end-to-end & evals/bench.mjs check --suite dual-v1 passes 20/20 cases', () => {
  const root = makeTempDir('daytrace-cli-dual-');
  try {
    const env = { DAYTRACE_HOME: root };
    runCli(['init', '--book', 'work'], env);
    runCli(
      [
        'note',
        '单笔退款完成线上验收',
        '--project',
        'refund',
        '--day',
        '2026-12-26',
        '--reportable',
        '--accept',
        '--scope',
        '单笔退款',
        '--version',
        'v2.4.1',
        '--environment',
        '生产环境',
      ],
      env
    );

    const briefOut = runCli(['brief', '--profile', 'company', '--day', '2026-12-26', '--sources', 'none'], env);
    const brief = JSON.parse(briefOut);
    assert.equal(brief.cards.length, 1);
    assert.equal(brief.cards[0].slot, 'accepted');

    const composed = JSON.parse(
      runCli(
        ['compose', '--profile', 'company', '--input', '-', '--day', '2026-12-26', '--sources', 'none'],
        env,
        JSON.stringify({
          v: 1,
          asOf: brief.asOf,
          digest: brief.digest,
          items: [{ refs: ['c1'], object: '退款服务', change: '完成单笔退款线上验收' }],
        })
      )
    );
    assert.equal(composed.status, 'approved');
    assert.match(composed.body, /【已验收成果】/);

    // Archive CLI write + mode CLI
    const archOut = JSON.parse(
      runCli(['archive', 'write', '--period', 'week', '--day', '2026-12-26', '--sources', 'none', '--json'], env)
    );
    assert.equal(archOut.status, 'created');

    const safeOut = JSON.parse(runCli(['mode', 'safe', '--json'], env));
    assert.equal(safeOut.safeMode, true);
    const blockedRun = spawnSync(
      process.execPath,
      [CLI_PATH, 'brief', '--profile', 'company', '--day', '2026-12-26', '--sources', 'none'],
      { encoding: 'utf8', env: { ...process.env, ...env } }
    );
    assert.equal(blockedRun.status, 3);
    runCli(['mode', 'normal'], env);

    // Run 20-case eval benchmark checker
    const benchOut = execFileSync(process.execPath, [BENCH_PATH, 'check', '--suite', 'dual-v1'], {
      encoding: 'utf8',
    });
    const bench = JSON.parse(benchOut);
    assert.equal(bench.total, 20);
    assert.equal(bench.passed, 20);
    assert.equal(bench.failed, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
