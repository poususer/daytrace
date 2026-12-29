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

test('company/1 brief & compose: pragmatic acceptance, rollback protection, structural syntax hygiene, digest drift, and safe mode', () => {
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

test('template/1 validation: imports valid template, applies to company brief/compose, and rejects unsupported fields or unsafe title payloads', () => {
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

    // Reject unsafe injection/URL/script payload in section title
    fs.writeFileSync(
      badTitlePath,
      JSON.stringify({
        v: 1,
        id: 'forge-tpl',
        sections: [
          { slot: 'accepted', title: '<script>alert(1)</script>' },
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

    const archDir = path.join(root, 'archives');

    // 1. Preview never leaks private body into JSON
    const prev = previewArchive({
      bookId: 'work',
      dataRoot: root,
      archiveDir: archDir,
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
      archiveDir: archDir,
      period: 'week',
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: eventsPath,
      nowMs,
    });
    assert.equal(w1.status, 'created');
    const archivePath = path.join(archDir, w1.relPath);
    const content = fs.readFileSync(archivePath, 'utf8');
    assert.match(content, /PRIVATE_REASON_MEMORY_SPIKE_DETAIL/);
    assert.match(content, /提交订单分片导出优化/);

    // 3. Re-running with same data returns unchanged without touching file
    const w2 = writeArchive({
      bookId: 'work',
      dataRoot: root,
      archiveDir: archDir,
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
      archiveDir: archDir,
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
    const candContent = fs.readFileSync(path.join(archDir, w3.candidateRelPath), 'utf8');
    assert.match(candContent, /新增一条周六决策记录/);

    // 5. listArchives reports handEdited=true; monthly archive writes independently
    const listed = listArchives({ bookId: 'work', dataRoot: root, archiveDir: archDir });
    assert.equal(listed.archives.length, 1);
    assert.equal(listed.archives[0].handEdited, true);

    const wMonth = writeArchive({
      bookId: 'work',
      dataRoot: root,
      archiveDir: archDir,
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
          archiveDir: archDir,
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
    const cliArchDir = path.join(root, 'my-archives');
    const archOut = JSON.parse(
      runCli(['archive', 'write', '--dir', cliArchDir, '--period', 'week', '--day', '2026-12-26', '--sources', 'none', '--json'], env)
    );
    assert.equal(archOut.status, 'created');
    assert.equal(fs.existsSync(path.join(archOut.archiveRoot, archOut.relPath)), true);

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

test('company/1 & archive/1 boundary guards: empty proposal, risk anchoring, global safe mode, hard limits, allowlist, and junction protection', () => {
  const root = makeTempDir('daytrace-rev11-');
  const eventsPath = path.join(root, 'events.jsonl');
  const outsideDir = makeTempDir('daytrace-outside-');
  try {
    initBook({ bookId: 'work', dataRoot: root });
    const nowMs = new Date('2026-12-26T20:00:00+08:00').getTime();

    // Setup: rollback fact, non-prod dev verified fact, Orca failed-smoke & passed-smoke items
    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-26',
      project: 'recon',
      stage: 'rolled_back',
      visibility: 'reportable',
      summary: '对账页筛选灰度异常已回滚',
    });
    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-26',
      project: 'billing',
      stage: 'verified',
      visibility: 'reportable',
      summary: '账单聚合接口改造',
      qualifier: '仅开发环境验证通过，尚未部署',
    });
    fs.writeFileSync(
      eventsPath,
      [
        JSON.stringify({
          time: '2026-12-26T15:00:00+08:00',
          id: 'orca-pass',
          project: 'gem-trade',
          actor: 'self',
          kind: 'orca.item',
          label: '服务端重启自动恢复对局',
          detail: 'Orca 事项 #144 (done) · PR: poususer/gem-trade#16 · 结单备注: 线上冒烟已验证通过',
        }),
        JSON.stringify({
          time: '2026-12-26T16:00:00+08:00',
          id: 'orca-fail',
          project: 'gem-trade',
          actor: 'self',
          kind: 'orca.item',
          label: '商城支付重试开关',
          detail: 'Orca 事项 #145 (done) · 结单备注: 线上冒烟未通过，待修复',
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

    // Blocker 3: internal "#144" and "Orca 事项" stripped from brief card qualifiers
    assert.equal(JSON.stringify(brief).includes('#144'), false);
    assert.equal(JSON.stringify(brief).includes('Orca 事项'), false);

    // Blocker 4: failed smoke & dev-only verified MUST NOT enter accepted slot
    const devCard = brief.cards.find((c) => c.project === 'billing');
    const passCard = brief.cards.find((c) => c.summary.includes('重启自动恢复'));
    const failCard = brief.cards.find((c) => c.summary.includes('商城支付重试'));
    const rbCard = brief.cards.find((c) => c.project === 'recon');
    assert.equal(devCard.slot, 'progress');
    assert.equal(passCard.slot, 'accepted');
    assert.notEqual(failCard.slot, 'accepted');

    // Blocker 1: non-empty brief with empty items MUST be rejected
    const emptyProp = composeCompanyReport({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: eventsPath,
      nowMs: nowMs + 1000,
      proposal: { v: 1, asOf: brief.asOf, digest: brief.digest, items: [] },
    });
    assert.equal(emptyProp.status, 'rejected');
    assert.ok(emptyProp.issues.some((i) => i.code === 'EMPTY_PROPOSAL'));

    // Structural risk anchoring: mustKeep rollback card ALWAYS carries [已回滚] anchor in output even if prose omits it
    const anchored = composeCompanyReport({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: eventsPath,
      nowMs: nowMs + 1000,
      proposal: {
        v: 1,
        asOf: brief.asOf,
        digest: brief.digest,
        items: [{ refs: [rbCard.ref], object: '对账页面筛选', change: '灰度出现异常需回退排查' }],
      },
    });
    assert.equal(anchored.status, 'approved');
    assert.match(anchored.body, /\[已回滚\]/);

    // Deterministic structural syntax hygiene: raw commit prefix, internal IDs, and source code paths rejected
    const hygieneSamples = [
      { change: '本次 fix(cache): 调整缓存策略', code: 'RAW_COMMIT_PREFIX' },
      { change: '修改 src/core/company.mjs 精度逻辑', code: 'PRIVACY_VIOLATION' },
      { change: '参考 obs_abc1234 修复问题', code: 'INTERNAL_ID_LEAK' },
    ];
    for (const s of hygieneSamples) {
      const r = composeCompanyReport({
        bookId: 'work',
        dataRoot: root,
        anchorDay: '2026-12-26',
        sources: [],
        eventsFile: eventsPath,
        nowMs: nowMs + 1000,
        proposal: {
          v: 1,
          asOf: brief.asOf,
          digest: brief.digest,
          items: [
            { refs: [rbCard.ref], object: '对账页面筛选', change: '灰度异常已回滚' },
            { refs: [devCard.ref], object: '账单聚合接口', change: s.change },
          ],
        },
      });
      assert.equal(r.status, 'rejected', `Expected rejection for: ${s.change}`);
      assert.ok(
        r.issues.some((i) => i.code === s.code),
        `Expected ${s.code} for "${s.change}", got ${JSON.stringify(r.issues)}`
      );
    }

    // NB 1: Future asOf (+10s) strictly rejected
    assert.throws(
      () =>
        composeCompanyReport({
          bookId: 'work',
          dataRoot: root,
          anchorDay: '2026-12-26',
          sources: [],
          eventsFile: eventsPath,
          nowMs,
          proposal: { v: 1, asOf: new Date(nowMs + 10000).toISOString(), digest: brief.digest, items: [] },
        }),
      /in the future/i
    );

    // Blocker 6: Global mode safe blocks template import/default, legacy brief, report --format pack, and today --view shareable
    const tplPath = path.join(root, 'safe-tpl.json');
    fs.writeFileSync(
      tplPath,
      JSON.stringify({
        v: 1,
        id: 'tiny-tpl',
        sections: [
          { slot: 'accepted', title: '成果' },
          { slot: 'progress', title: '进展' },
          { slot: 'riskNext', title: '风险' },
        ],
        maxItems: 1,
        maxChars: 120,
      }),
      'utf8'
    );
    setSystemMode({ mode: 'safe', dataRoot: root });
    assert.throws(() => importTemplateFile(tplPath, root), /Safe mode is active/i);
    assert.throws(() => setDefaultCompanyTemplate({ bookId: 'work', dataRoot: root, templateId: 'reset' }), /Safe mode/i);
    const env = { DAYTRACE_HOME: root };
    assert.equal(
      spawnSync(process.execPath, [CLI_PATH, 'brief', '--day', '2026-12-26', '--sources', 'none'], { env }).status,
      3
    );
    assert.equal(
      spawnSync(process.execPath, [CLI_PATH, 'report', '--day', '2026-12-26', '--format', 'pack'], { env }).status,
      3
    );
    assert.equal(
      spawnSync(process.execPath, [CLI_PATH, 'today', '--day', '2026-12-26', '--view', 'shareable'], { env }).status,
      3
    );
    setSystemMode({ mode: 'normal', dataRoot: root });

    // Blocker 7 & 8: Hard maxChars & mustKeep maxItems enforcement
    importTemplateFile(tplPath, root);
    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-26',
      project: 'recon2',
      stage: 'rolled_back',
      visibility: 'reportable',
      summary: '第二个灰度异常回滚事件需要保留',
      qualifier: '大流量并发下出现重复扣款异常，已第一时间全部回滚并暂停灰度发布等待排查根因，同时冻结上游重试队列避免二次扣款，预计周一复盘后再决定是否重启灰度。',
    });
    const tinyBrief = buildCompanyBrief({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      templateId: 'tiny-tpl',
      sources: [],
      eventsFile: eventsPath,
      nowMs,
    });
    const rb1 = tinyBrief.cards.find((c) => c.project === 'recon');
    const rb2 = tinyBrief.cards.find((c) => c.project === 'recon2');
    // 2 rollbacks vs maxItems=1 -> TEMPLATE_MAX_ITEMS_EXCEEDED
    const tinyItems = composeCompanyReport({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      templateId: 'tiny-tpl',
      sources: [],
      eventsFile: eventsPath,
      nowMs: nowMs + 1000,
      proposal: {
        v: 1,
        asOf: tinyBrief.asOf,
        digest: tinyBrief.digest,
        items: [
          { refs: [rb1.ref], object: '对账页面筛选', change: '灰度出现异常，已回滚本次改动' },
          { refs: [rb2.ref], object: '扣款灰度任务', change: '并发异常，已回滚本次发布' },
        ],
      },
    });
    assert.equal(tinyItems.status, 'rejected');
    assert.ok(tinyItems.issues.some((i) => i.code === 'TEMPLATE_MAX_ITEMS_EXCEEDED'));

    // Single long rollback with qualifier exceeding maxChars=120 -> TEMPLATE_MAX_CHARS_EXCEEDED
    const tinyCharsBrief = buildCompanyBrief({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      project: 'recon2',
      templateId: 'tiny-tpl',
      sources: [],
      nowMs,
    });
    const tinyChars = composeCompanyReport({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      project: 'recon2',
      templateId: 'tiny-tpl',
      sources: [],
      nowMs: nowMs + 1000,
      proposal: {
        v: 1,
        asOf: tinyCharsBrief.asOf,
        digest: tinyCharsBrief.digest,
        items: [
          { refs: [tinyCharsBrief.cards[0].ref], object: '扣款灰度发布任务流程控制模块', change: '大流量并发出现异常已全部回滚本次发布改动' },
        ],
      },
    });
    assert.equal(tinyChars.status, 'rejected');
    assert.ok(tinyChars.issues.some((i) => i.code === 'TEMPLATE_MAX_CHARS_EXCEEDED'));

    // Blocker 8: mustKeep overflow on tight maxBytes fails closed instead of silently dropping rollbacks
    const rbRoot = makeTempDir('daytrace-rb-ovf-');
    try {
      initBook({ bookId: 'work', dataRoot: rbRoot });
      for (let k = 0; k < 6; k++) {
        addNote({
          bookId: 'work',
          dataRoot: rbRoot,
          day: '2026-12-26',
          project: `proj${k}`,
          stage: 'rolled_back',
          visibility: 'reportable',
          summary: `第${k}项关键灰度异常回滚事件需要完整保留给领导查看`,
        });
      }
      assert.throws(
        () => buildCompanyBrief({ bookId: 'work', dataRoot: rbRoot, anchorDay: '2026-12-26', sources: [], maxBytes: 800, nowMs }),
        (err) => err?.code === 'MUST_KEEP_BUDGET_OVERFLOW'
      );
    } finally {
      fs.rmSync(rbRoot, { recursive: true, force: true });
    }

    // Blocker 9: repoAllowlist applies to events-file (not just git)
    const allowRoot = makeTempDir('daytrace-allow-');
    const repoA = path.join(allowRoot, 'repoA');
    const repoB = path.join(allowRoot, 'repoB');
    fs.mkdirSync(repoA, { recursive: true });
    fs.mkdirSync(repoB, { recursive: true });
    try {
      initBook({ bookId: 'work', dataRoot: allowRoot });
      runCli(['company', 'allow-repo', repoA], { DAYTRACE_HOME: allowRoot });
      const evAllow = path.join(allowRoot, 'ev.jsonl');
      fs.writeFileSync(
        evAllow,
        [
          JSON.stringify({ time: '2026-12-26T10:00:00+08:00', id: 'a1', project: 'repoA', projectRoot: repoA, actor: 'self', kind: 'git.commit', label: 'REPO_A_ALLOWED' }),
          JSON.stringify({ time: '2026-12-26T10:05:00+08:00', id: 'b1', project: 'repoB', projectRoot: repoB, actor: 'self', kind: 'git.commit', label: 'REPO_B_BLOCKED' }),
        ].join('\n') + '\n',
        'utf8'
      );
      const bAllow = buildCompanyBrief({ bookId: 'work', dataRoot: allowRoot, anchorDay: '2026-12-26', sources: [], eventsFile: evAllow, nowMs });
      const bAllowStr = JSON.stringify(bAllow);
      assert.match(bAllowStr, /REPO_A_ALLOWED/);
      assert.equal(bAllowStr.includes('REPO_B_BLOCKED'), false);
    } finally {
      fs.rmSync(allowRoot, { recursive: true, force: true });
    }

    // Blocker 10: junction inside archive root is blocked BEFORE any mkdir or read in BOTH writeArchive & previewArchive
    const archRoot = makeTempDir('daytrace-junc-');
    try {
      initBook({ bookId: 'work', dataRoot: archRoot });
      addNote({ bookId: 'work', dataRoot: archRoot, day: '2026-12-26', project: 'p1', summary: '归档测试记录' });
      const archivesDir = path.join(archRoot, 'archives');
      fs.mkdirSync(archivesDir, { recursive: true });
      const workJunction = path.join(archivesDir, 'work');
      fs.symlinkSync(outsideDir, workJunction, process.platform === 'win32' ? 'junction' : 'dir');

      assert.throws(
        () =>
          previewArchive({
            bookId: 'work',
            dataRoot: archRoot,
            archiveDir: archivesDir,
            period: 'week',
            anchorDay: '2026-12-26',
            sources: [],
            nowMs,
          }),
        /Refusing symlink\/junction/i
      );
      assert.throws(
        () =>
          writeArchive({
            bookId: 'work',
            dataRoot: archRoot,
            archiveDir: archivesDir,
            period: 'week',
            anchorDay: '2026-12-26',
            sources: [],
            nowMs,
          }),
        /Refusing symlink\/junction/i
      );
      // Verify zero side-effect directories were created inside outsideDir!
      assert.deepEqual(fs.readdirSync(outsideDir), []);
    } finally {
      fs.rmSync(archRoot, { recursive: true, force: true });
    }

    // Template security & strict primitive type checks
    const fwPath = path.join(root, 'fw-tpl.json');
    fs.writeFileSync(
      fwPath,
      JSON.stringify({
        v: 1,
        id: 'fw-forge',
        sections: [
          { slot: 'accepted', title: 'https://evil.example/x' },
          { slot: 'progress', title: '推进中' },
          { slot: 'riskNext', title: '风险' },
        ],
      }),
      'utf8'
    );
    assert.throws(() => checkTemplateFile(fwPath), /unsafe section title/i);

    const strNumPath = path.join(root, 'str-num-tpl.json');
    fs.writeFileSync(
      strNumPath,
      JSON.stringify({
        v: 1,
        id: 'str-num',
        sections: [
          { slot: 'accepted', title: '验收' },
          { slot: 'progress', title: '推进' },
          { slot: 'riskNext', title: '风险' },
        ],
        maxItems: '5',
      }),
      'utf8'
    );
    assert.throws(() => checkTemplateFile(strNumPath), /integer number/i);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outsideDir, { recursive: true, force: true });
  }
});

test('hard structural invariants: structured slots, pragmatic Orca done accept, non-truncating mustKeep fallback, dual risk anchor, full-width PR strip, and strict allowlist', () => {
  const root = makeTempDir('daytrace-hard-');
  const eventsPath = path.join(root, 'hard.jsonl');
  try {
    initBook({ bookId: 'work', dataRoot: root });
    const nowMs = new Date('2026-12-26T20:00:00+08:00').getTime();

    // 1. Two independent rollbacks with IDENTICAL project & summary + long mustKeep summary/nextStep + one blocker
    const longSum = '超长高风险回滚记录'.repeat(18) + 'TAIL_RISK_MARKER';
    const longNext = '后续排查与重测计划'.repeat(17) + 'NEXT_TAIL_MARKER';
    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-26',
      project: 'recon',
      stage: 'rolled_back',
      visibility: 'reportable',
      summary: '支付对账异常已回滚',
      qualifier: '第一次回滚原因甲，涉及重复扣款，等待复盘。',
    });
    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-26',
      project: 'recon',
      stage: 'rolled_back',
      visibility: 'reportable',
      summary: '支付对账异常已回滚',
      qualifier: '第二次回滚原因乙，涉及超时补偿，等待重测。',
    });
    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-26',
      project: 'mixrisk',
      stage: 'rolled_back',
      visibility: 'reportable',
      summary: longSum,
      qualifier: '回滚原因甲',
      nextStep: longNext,
    });
    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-26',
      project: 'mixrisk',
      stage: 'blocked',
      visibility: 'reportable',
      summary: '导入队列内存异常',
      qualifier: '等待负责人处理',
    });
    // Ordinary verified fact (without --accept) stays deterministically in progress
    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-26',
      project: 'localv',
      stage: 'verified',
      visibility: 'reportable',
      summary: '导出字段补齐验证',
      qualifier: '仅本地验证通过',
    });

    // 2. Full-width PR multi-PR Orca done item, non-revert git commit mentioning rollback/blocker, real revert commit
    fs.writeFileSync(
      eventsPath,
      [
        JSON.stringify({
          time: '2026-12-26T15:00:00+08:00',
          id: 'orca-fw-pr',
          project: 'pay',
          actor: 'self',
          kind: 'orca.item',
          label: '支付对账导出精度修复',
          detail: 'Orca 事项 #144 （done） · PR：org/alpha#1, org/beta#2, org/gamma#33 · 结单备注：线上冒烟已验证通过',
        }),
        JSON.stringify({
          time: '2026-12-26T15:10:00+08:00',
          id: 'orca-failed-smoke',
          project: 'failacc',
          actor: 'self',
          kind: 'orca.item',
          label: '支付回归任务',
          detail: 'Orca 事项 #145 (done) · 结单备注：线上冒烟未通过，待修复',
        }),
        JSON.stringify({
          time: '2026-12-26T15:15:00+08:00',
          id: 'g-meta-rb',
          project: 'metarb',
          actor: 'self',
          kind: 'git.commit',
          label: 'ci(cd): 接入镜像仓库实现极速部署与自动回滚并修复审查阻塞项',
        }),
        JSON.stringify({
          time: '2026-12-26T15:20:00+08:00',
          id: 'g-real-revert',
          project: 'realrev',
          actor: 'self',
          kind: 'git.commit',
          label: 'revert(pay): 回滚异常扣款提交',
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

    // Deterministic slot classification checks
    assert.equal(brief.cards.find((c) => c.project === 'pay').slot, 'accepted');
    assert.equal(brief.cards.find((c) => c.project === 'localv').slot, 'progress');
    assert.equal(brief.cards.find((c) => c.project === 'failacc').slot, 'progress');
    assert.equal(brief.cards.find((c) => c.project === 'metarb').slot, 'progress');
    assert.equal(brief.cards.find((c) => c.project === 'realrev').slot, 'riskNext');

    // Full-width PR colon & multi-PR completely stripped
    const orcaCard = brief.cards.find((c) => c.project === 'pay');
    assert.equal(orcaCard.qualifier, '线上冒烟已验证通过');

    // Merged rolled_back + blocked cards emit BOTH [已回滚] and [风险/阻塞] anchors
    const rbCards = brief.cards.filter((c) => c.project === 'recon');
    const mixCards = brief.cards.filter((c) => c.project === 'mixrisk');
    const realRevCard = brief.cards.find((c) => c.project === 'realrev');
    assert.equal(rbCards.length, 2);
    assert.equal(mixCards.length, 2);
    const mergedRisk = composeCompanyReport({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: eventsPath,
      nowMs: nowMs + 1000,
      proposal: {
        v: 1,
        asOf: brief.asOf,
        digest: brief.digest,
        items: [
          { refs: [rbCards[0].ref], object: '支付对账首次改动', change: '灰度异常已回滚' },
          { refs: [rbCards[1].ref], object: '支付对账二次改动', change: '超时异常已回滚' },
          { refs: mixCards.map((c) => c.ref), object: '混合风险排查', change: '灰度回滚且导入阻塞待处理' },
          { refs: [realRevCard.ref], object: '支付扣款回滚', change: '已回滚异常扣款提交' },
        ],
      },
    });
    assert.equal(mergedRisk.status, 'approved');
    assert.match(mergedRisk.body, /\[已回滚\]\[风险\/阻塞\]/);

    // Structural syntax hygiene (spaced commit prefix & Windows relative path)
    const metarbCard = brief.cards.find((c) => c.project === 'metarb');
    for (const s of [
      { change: '完成fix (cache):调整缓存策略', code: 'RAW_COMMIT_PREFIX' },
      { change: '修改 src\\core\\company.mjs 精度逻辑', code: 'PRIVACY_VIOLATION' },
    ]) {
      const r = composeCompanyReport({
        bookId: 'work',
        dataRoot: root,
        anchorDay: '2026-12-26',
        sources: [],
        eventsFile: eventsPath,
        nowMs: nowMs + 1000,
        proposal: {
          v: 1,
          asOf: brief.asOf,
          digest: brief.digest,
          items: [
            { refs: [rbCards[0].ref], object: '支付对账首次改动', change: '灰度异常已回滚' },
            { refs: [rbCards[1].ref], object: '支付对账二次改动', change: '超时异常已回滚' },
            { refs: mixCards.map((c) => c.ref), object: '混合风险排查', change: '灰度回滚且导入阻塞待处理' },
            { refs: [realRevCard.ref], object: '支付扣款回滚', change: '已回滚异常扣款提交' },
            { refs: [metarbCard.ref], object: '部署流水线', change: s.change },
          ],
        },
      });
      assert.equal(r.status, 'rejected');
      assert.ok(r.issues.some((i) => i.code === s.code));
    }

    // Same-summary independent rollbacks & long mustKeep summary/nextStep ALL preserved in fallbackBody with overflow notice
    const tinyTplPath = path.join(root, 'tiny2.json');
    fs.writeFileSync(
      tinyTplPath,
      JSON.stringify({
        v: 1,
        id: 'tiny2',
        sections: [
          { slot: 'accepted', title: '成果' },
          { slot: 'progress', title: '进展' },
          { slot: 'riskNext', title: '风险' },
        ],
        maxItems: 1,
        maxChars: 120,
      }),
      'utf8'
    );
    importTemplateFile(tinyTplPath, root);
    const tinyB = buildCompanyBrief({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      templateId: 'tiny2',
      sources: [],
      nowMs,
    });
    const emptyTiny = composeCompanyReport({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      templateId: 'tiny2',
      sources: [],
      nowMs: nowMs + 1000,
      proposal: { v: 1, asOf: tinyB.asOf, digest: tinyB.digest, items: [] },
    });
    assert.equal(emptyTiny.status, 'rejected');
    assert.ok(emptyTiny.issues.some((i) => i.code === 'EMPTY_PROPOSAL'));
    assert.match(emptyTiny.fallbackBody, /第一次回滚原因甲/);
    assert.match(emptyTiny.fallbackBody, /第二次回滚原因乙/);
    assert.match(emptyTiny.fallbackBody, /TAIL_RISK_MARKER/);
    assert.match(emptyTiny.fallbackBody, /NEXT_TAIL_MARKER/);
    assert.equal(emptyTiny.fallbackBody.endsWith('…'), false);
    assert.ok(emptyTiny.notices.some((n) => n.includes('兜底稿已完整保留全部高风险项')));

    // Template rejects forward-slash Windows drive path C:/Users/x
    const badFwdPath = path.join(root, 'fwd-path.json');
    fs.writeFileSync(
      badFwdPath,
      JSON.stringify({
        v: 1,
        id: 'fwd-path',
        sections: [
          { slot: 'accepted', title: 'C:/Users/x' },
          { slot: 'progress', title: '推进中' },
          { slot: 'riskNext', title: '风险' },
        ],
      }),
      'utf8'
    );
    assert.throws(() => checkTemplateFile(badFwdPath), /unsafe section title/i);

    // Runtime --repo cannot widen a persisted repoAllowlist
    const allowRoot2 = makeTempDir('daytrace-allow2-');
    const repoOk = path.join(allowRoot2, 'ok');
    const repoExtra = path.join(allowRoot2, 'extra');
    fs.mkdirSync(repoOk, { recursive: true });
    fs.mkdirSync(repoExtra, { recursive: true });
    try {
      initBook({ bookId: 'work', dataRoot: allowRoot2 });
      runCli(['company', 'allow-repo', repoOk], { DAYTRACE_HOME: allowRoot2 });
      const ev2 = path.join(allowRoot2, 'ev2.jsonl');
      fs.writeFileSync(
        ev2,
        [
          JSON.stringify({ time: '2026-12-26T10:00:00+08:00', id: 'o1', project: 'ok', projectRoot: repoOk, actor: 'self', kind: 'git.commit', label: 'OK_COMMIT' }),
          JSON.stringify({ time: '2026-12-26T10:05:00+08:00', id: 'e1', project: 'extra', projectRoot: repoExtra, actor: 'self', kind: 'git.commit', label: 'EXTRA_UNLISTED_COMMIT' }),
        ].join('\n') + '\n',
        'utf8'
      );
      const strictAllowBrief = buildCompanyBrief({
        bookId: 'work',
        dataRoot: allowRoot2,
        anchorDay: '2026-12-26',
        sources: [],
        eventsFile: ev2,
        repos: [repoExtra],
        nowMs,
      });
      const str = JSON.stringify(strictAllowBrief);
      assert.match(str, /OK_COMMIT/);
      assert.equal(str.includes('EXTRA_UNLISTED_COMMIT'), false);
    } finally {
      fs.rmSync(allowRoot2, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('company/1 real-data ergonomics: no DevOps close-note bleed, unrooted/rooted project merge, multi-project fairness, lean cards, BOM tolerance, and trigger evals', () => {
  const root = makeTempDir('daytrace-ergo-');
  const repoGem = path.join(root, 'gem-trade');
  const repoA = path.join(root, 'a', 'importer-core');
  const repoB = path.join(root, 'b', 'importer-core');
  fs.mkdirSync(repoGem, { recursive: true });
  fs.mkdirSync(repoA, { recursive: true });
  fs.mkdirSync(repoB, { recursive: true });
  try {
    initBook({ bookId: 'work', dataRoot: root });
    const nowMs = new Date('2026-12-26T20:00:00+08:00').getTime();

    // 1. Positive Orca done close_note (with CD Run / sha / PASS) lands in accepted WITHOUT polluting compose body or fallback,
    //    while unrooted Orca item & rooted Git commit for the same unique project ("gem-trade") can merge cleanly.
    const evPath = path.join(root, 'ergo-events.jsonl');
    const bomPrefix = '\uFEFF';
    const events = [
      {
        time: '2026-12-26T10:00:00+08:00',
        id: 'orca-acc-ops',
        project: 'gem-trade',
        actor: 'self',
        kind: 'orca.item',
        label: '行动记录新增宝石与折扣展示',
        detail: 'Orca 事项 #150 (done) · 结单备注: 当前即最终验收回合,CD Run 51896706067 全绿且公网冒烟 PASS (sha-6ca4136)',
      },
      {
        time: '2026-12-26T11:00:00+08:00',
        id: 'orca-prog-unrooted',
        project: 'gem-trade',
        actor: 'self',
        kind: 'orca.item',
        label: '落地公网安全底座第一期',
      },
      {
        time: '2026-12-26T11:30:00+08:00',
        id: 'git-prog-rooted',
        project: 'gem-trade',
        projectRoot: repoGem,
        actor: 'self',
        kind: 'git.commit',
        label: 'fix(ci): 隔离微基准防抖',
      },
      {
        time: '2026-12-26T12:00:00+08:00',
        id: 'same-a',
        project: 'importer-core',
        projectRoot: repoA,
        actor: 'self',
        kind: 'git.commit',
        label: '提交甲仓库改动',
      },
      {
        time: '2026-12-26T12:05:00+08:00',
        id: 'same-b',
        project: 'importer-core',
        projectRoot: repoB,
        actor: 'self',
        kind: 'git.commit',
        label: '提交乙仓库改动',
      },
    ];
    fs.writeFileSync(evPath, bomPrefix + events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');

    const brief = buildCompanyBrief({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: evPath,
      nowMs,
    });

    // templateRef exposes effective limits for first-turn planning
    assert.equal(brief.templateRef.maxItems, 5);
    assert.equal(brief.templateRef.maxChars, 1200);
    // Lean card payload omits null/false optional keys
    const gitGemCard = brief.cards.find((c) => c.sourceType === 'git.commit' && c.project === 'gem-trade');
    assert.equal('mustKeep' in gitGemCard, false);
    assert.equal('qualifier' in gitGemCard, false);
    assert.equal('nextStep' in gitGemCard, false);

    const accCard = brief.cards.find((c) => c.slot === 'accepted');
    const orcaGemCard = brief.cards.find((c) => c.sourceType === 'orca.item' && c.slot === 'progress');
    const sameACard = brief.cards.find((c) => c.summary.includes('甲仓库'));
    const sameBCard = brief.cards.find((c) => c.summary.includes('乙仓库'));

    // Merging unrooted Orca item + rooted Git commit of the same unique project succeeds via CLI (including BOM input),
    // and positive DevOps close_note is NOT glued onto the manager's WeChat line!
    const env = { DAYTRACE_HOME: root };
    const cliBrief = JSON.parse(
      runCli(['brief', '--profile', 'company', '--day', '2026-12-26', '--sources', 'none', '--events-file', evPath], env)
    );
    const cliAcc = cliBrief.cards.find((c) => c.slot === 'accepted');
    const cliOrcaGem = cliBrief.cards.find((c) => c.sourceType === 'orca.item' && c.slot === 'progress');
    const cliGitGem = cliBrief.cards.find((c) => c.sourceType === 'git.commit' && c.project === 'gem-trade');
    const propPath = path.join(root, 'bom-proposal.json');
    fs.writeFileSync(
      propPath,
      bomPrefix +
        JSON.stringify({
          v: 1,
          asOf: cliBrief.asOf,
          digest: cliBrief.digest,
          items: [
            { refs: [cliAcc.ref], object: '在线对战页面', change: '上线行动记录宝石与折扣展示功能' },
            { refs: [cliOrcaGem.ref, cliGitGem.ref], object: '在线对战安全与检查', change: '推进公网安全底座并提交检查防误报代码' },
          ],
        }),
      'utf8'
    );
    const composed = JSON.parse(
      runCli(
        ['compose', '--profile', 'company', '--input', propPath, '--day', '2026-12-26', '--sources', 'none', '--events-file', evPath],
        env
      )
    );
    assert.equal(composed.status, 'approved');
    assert.match(composed.body, /在线对战页面：上线行动记录宝石与折扣展示功能/);
    assert.equal(composed.body.includes('CD Run'), false);
    assert.equal(composed.body.includes('sha-6ca4136'), false);
    assert.equal(composed.body.includes('PASS'), false);

    // Two distinct same-name repos (a/importer-core vs b/importer-core) STILL reject CROSS_PROJECT_MERGE
    const badSameName = composeCompanyReport({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: evPath,
      nowMs: nowMs + 1000,
      proposal: {
        v: 1,
        asOf: brief.asOf,
        digest: brief.digest,
        items: [{ refs: [sameACard.ref, sameBCard.ref], object: '导入服务', change: '合并两个同名仓库改动' }],
      },
    });
    assert.equal(badSameName.status, 'rejected');
    assert.ok(badSameName.issues.some((i) => i.code === 'CROSS_PROJECT_MERGE'));

    // 2. Multi-project fairness: afternoon commit burst on noisy-proj cannot starve morning-proj,
    //    and concrete git.commit work ranks ahead of low-signal agent.session chatter.
    const fairPath = path.join(root, 'fair.jsonl');
    const fairEvents = [
      { time: '2026-12-26T09:00:00+08:00', id: 'm1', project: 'morning-proj', actor: 'self', kind: 'git.commit', label: '上午关键订单导出修复提交' },
      { time: '2026-12-26T18:30:00+08:00', id: 's1', project: 'chat-chatter', actor: 'self', kind: 'agent.session', label: '杂项临时对话会话记录' },
    ];
    for (let k = 1; k <= 12; k++) {
      fairEvents.push({
        time: `2026-12-26T17:${String(k).padStart(2, '0')}:00+08:00`,
        id: `n${k}`,
        project: 'noisy-proj',
        actor: 'self',
        kind: 'git.commit',
        label: `下午高频微调提交第${k}次用于测试多项目公平轮询预算占用`,
      });
    }
    fs.writeFileSync(fairPath, fairEvents.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    const fairBrief = buildCompanyBrief({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: fairPath,
      maxBytes: 1800,
      nowMs,
    });
    assert.ok(Buffer.byteLength(JSON.stringify(fairBrief), 'utf8') + 1 <= 1800);
    assert.ok(fairBrief.cards.some((c) => c.project === 'morning-proj'), 'morning-proj must not be starved by noisy-proj');
    assert.ok(fairBrief.cards.some((c) => c.project === 'noisy-proj'));
    const firstChatIdx = fairBrief.cards.findIndex((c) => c.project === 'chat-chatter');
    const morningIdx = fairBrief.cards.findIndex((c) => c.project === 'morning-proj');
    assert.ok(firstChatIdx === -1 || morningIdx < firstChatIdx, 'concrete git commit must outrank agent.session');

    // 3. BOM-prefixed template JSON validates cleanly
    const bomTplPath = path.join(root, 'bom-tpl.json');
    fs.writeFileSync(
      bomTplPath,
      bomPrefix +
        JSON.stringify({
          v: 1,
          id: 'bom-tpl',
          sections: [
            { slot: 'accepted', title: '验收' },
            { slot: 'progress', title: '推进' },
            { slot: 'riskNext', title: '风险' },
          ],
        }),
      'utf8'
    );
    assert.equal(checkTemplateFile(bomTplPath).template.id, 'bom-tpl');

    // 4. Trigger evaluation suite passes schema & balance checks
    const trigOut = JSON.parse(execFileSync(process.execPath, [BENCH_PATH, 'triggers'], { encoding: 'utf8' }));
    assert.equal(trigOut.passed, true);
    assert.equal(trigOut.total, 20);
    assert.equal(trigOut.positives, 10);
    assert.equal(trigOut.negatives, 10);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('archive --dir requires explicit destination, blocks cross-platform UNC/file ancestors, and isolates list by root', () => {
  const root = makeTempDir('daytrace-arch-dir-');
  const dirA = path.join(root, 'vault-a');
  const dirB = path.join(root, 'vault-b');
  const blockingFile = path.join(root, 'not-a-dir.txt');
  fs.writeFileSync(blockingFile, 'plain file\n', 'utf8');
  const env = { DAYTRACE_HOME: root };

  try {
    initBook({ bookId: 'work', dataRoot: root });
    addNote({
      bookId: 'work',
      dataRoot: root,
      summary: '显式目录归档回归验证',
      project: 'orders',
      day: '2026-12-26',
    });

    // 1. No silent hidden default: missing --dir fails closed on write/preview and returns null root on list
    assert.throws(
      () => writeArchive({ bookId: 'work', dataRoot: root, period: 'week', anchorDay: '2026-12-26', runScan: false }),
      /Archive destination directory is required/i
    );
    const emptyList = JSON.parse(runCli(['archive', 'list', '--book', 'work', '--json'], env));
    assert.equal(emptyList.archiveRoot, null);
    assert.deepEqual(emptyList.archives, []);

    // 2. Rejects UNC/network paths (cross-platform, before path.resolve) and non-directory ancestors
    assert.throws(
      () => writeArchive({ bookId: 'work', dataRoot: root, archiveDir: '\\\\fileserver\\share\\logs', period: 'week', anchorDay: '2026-12-26', runScan: false }),
      /Network\/UNC paths are not allowed/i
    );
    assert.throws(
      () => writeArchive({ bookId: 'work', dataRoot: root, archiveDir: '//fileserver/share/logs', period: 'week', anchorDay: '2026-12-26', runScan: false }),
      /Network\/UNC paths are not allowed/i
    );
    assert.throws(
      () => writeArchive({ bookId: 'work', dataRoot: root, archiveDir: path.join(blockingFile, 'child'), period: 'week', anchorDay: '2026-12-26', runScan: false }),
      /not a directory|not a real local directory/i
    );

    // 3. Explicit --dir writes cleanly and listArchives isolates entries per target root
    const resA = JSON.parse(
      runCli(['archive', 'write', '--dir', dirA, '--book', 'work', '--period', 'week', '--day', '2026-12-26', '--no-scan', '--json'], env)
    );
    assert.equal(resA.status, 'created');
    assert.equal(fs.existsSync(path.join(resA.archiveRoot, resA.relPath)), true);

    const listA = JSON.parse(runCli(['archive', 'list', '--dir', dirA, '--book', 'work', '--json'], env));
    assert.equal(listA.archives.length, 1);
    assert.equal(listA.archives[0].exists, true);

    const listB = JSON.parse(runCli(['archive', 'list', '--dir', dirB, '--book', 'work', '--json'], env));
    assert.equal(listB.archives.length, 0);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
