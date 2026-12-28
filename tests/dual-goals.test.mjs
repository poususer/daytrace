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

test('review regressions (all 11 blockers): empty proposal, risk semantics, internal #id strip, negation acceptance, NFKC bypasses, global safe mode, hard maxChars/mustKeep, universal allowlist, pre-mkdir junction block, and strict template types', () => {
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

    // Blocker 2: whitewashing a rollback card without rollback wording MUST be rejected
    const whitewash = composeCompanyReport({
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
        items: [{ refs: [rbCard.ref], object: '对账页面筛选', change: '后续继续优化筛选体验' }],
      },
    });
    assert.equal(whitewash.status, 'rejected');
    assert.ok(whitewash.issues.some((i) => i.code === 'MISSING_RISK_SEMANTICS'));

    // Blocker 5: NFKC full-width percent, mid-string commit prefix, trailing-dot filler, "成功上线", and relative source path ALL rejected
    const bypassSamples = [
      { change: '查询效率提升 35％', code: 'UNBACKED_METRIC' },
      { change: '账单聚合接口改造成功上线', code: 'UNBACKED_STATUS_CLAIM' },
      { change: '持续推进中。', code: 'EMPTY_FILLER' },
      { change: '本次 fix(cache): 调整缓存策略', code: 'RAW_COMMIT_PREFIX' },
      { change: '修改 src/core/company.mjs 精度逻辑', code: 'PRIVACY_VIOLATION' },
    ];
    for (const s of bypassSamples) {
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
        () => previewArchive({ bookId: 'work', dataRoot: archRoot, period: 'week', anchorDay: '2026-12-26', sources: [], nowMs }),
        /Refusing symlink\/junction/i
      );
      assert.throws(
        () => writeArchive({ bookId: 'work', dataRoot: archRoot, period: 'week', anchorDay: '2026-12-26', sources: [], nowMs }),
        /Refusing symlink\/junction/i
      );
      // Verify zero side-effect directories were created inside outsideDir!
      assert.deepEqual(fs.readdirSync(outsideDir), []);
    } finally {
      fs.rmSync(archRoot, { recursive: true, force: true });
    }

    // Blocker 11 & NB 2: full-width "100％完成" & non-number maxItems rejected by checkTemplateFile
    const fwPath = path.join(root, 'fw-tpl.json');
    fs.writeFileSync(
      fwPath,
      JSON.stringify({
        v: 1,
        id: 'fw-forge',
        sections: [
          { slot: 'accepted', title: '100％完成' },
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

test('review round-2 regressions: fallback preserves all mustKeep, negated/resolved risk whitewash rejected, multi-PR stripped, compose/template/non-prod variants blocked, allowlist not widened by --repo', () => {
  const root = makeTempDir('daytrace-rev2-');
  const eventsPath = path.join(root, 'rev2.jsonl');
  try {
    initBook({ bookId: 'work', dataRoot: root });
    const nowMs = new Date('2026-12-26T20:00:00+08:00').getTime();

    // 1. Two rollbacks + one blocker + two non-prod verified facts
    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-26',
      project: 'rb1',
      stage: 'rolled_back',
      visibility: 'reportable',
      summary: '第一条对账页筛选灰度异常已回滚',
      qualifier: '大流量并发下出现重复扣款异常，已第一时间全部回滚并暂停灰度发布等待排查根因，周一复盘。',
    });
    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-26',
      project: 'rb2',
      stage: 'rolled_back',
      visibility: 'reportable',
      summary: '第二条结算任务异常已回滚',
      qualifier: '下游超时触发回滚，待修复后重测。',
    });
    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-26',
      project: 'blk1',
      stage: 'blocked',
      visibility: 'reportable',
      summary: '导入队列出现内存异常阻塞发布',
      qualifier: '目前处于阻塞状态',
    });
    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-26',
      project: 'selfv',
      stage: 'verified',
      visibility: 'reportable',
      summary: '导出字段补齐自测验证',
      qualifier: '仅自测环境通过，尚未发布',
    });
    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-26',
      project: 'intv',
      stage: 'verified',
      visibility: 'reportable',
      summary: '账单回调接口联调验证',
      qualifier: '仅联调环境验证通过，等待上线',
    });

    // Multi-PR Orca done item + normal commit
    fs.writeFileSync(
      eventsPath,
      [
        JSON.stringify({
          time: '2026-12-26T15:00:00+08:00',
          id: 'orca-multi-pr',
          project: 'pay',
          actor: 'self',
          kind: 'orca.item',
          label: '支付对账导出精度修复',
          detail: 'Orca 事项 #144 (done) · PR: org/alpha#1, org/beta#2, org/gamma#33 · 结单备注: 线上冒烟已验证通过',
        }),
        JSON.stringify({
          time: '2026-12-26T16:00:00+08:00',
          id: 'git-normal-1',
          project: 'cache',
          actor: 'self',
          kind: 'git.commit',
          label: '调整索引缓存策略',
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

    // Blocker 6: non-prod verified facts stay in progress
    assert.equal(brief.cards.find((c) => c.project === 'selfv').slot, 'progress');
    assert.equal(brief.cards.find((c) => c.project === 'intv').slot, 'progress');

    // Blocker 3: multi-PR Orca metadata completely stripped from brief
    const orcaCard = brief.cards.find((c) => c.project === 'pay');
    assert.equal(orcaCard.slot, 'accepted');
    assert.equal(String(orcaCard.qualifier || '').includes('org/beta#2'), false);
    assert.equal(String(orcaCard.qualifier || '').includes('#144'), false);
    assert.equal(String(orcaCard.qualifier || '').includes('org/gamma#33'), false);

    // Blocker 2: negated rollback & resolved blocker whitewash BOTH rejected
    const rb1Card = brief.cards.find((c) => c.project === 'rb1');
    const rb2Card = brief.cards.find((c) => c.project === 'rb2');
    const blkCard = brief.cards.find((c) => c.project === 'blk1');
    const devCard = brief.cards.find((c) => c.project === 'cache');

    const negatedRb = composeCompanyReport({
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
          { refs: [rb1Card.ref], object: '对账页筛选', change: '无需回滚，功能正常' },
          { refs: [rb2Card.ref], object: '结算任务', change: '异常已回滚至稳定版本' },
          { refs: [blkCard.ref], object: '导入队列', change: '内存异常阻塞发布' },
        ],
      },
    });
    assert.equal(negatedRb.status, 'rejected');
    assert.ok(negatedRb.issues.some((i) => i.code === 'MISSING_RISK_SEMANTICS'));

    const resolvedBlk = composeCompanyReport({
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
          { refs: [rb1Card.ref], object: '对账页筛选', change: '灰度异常已回滚' },
          { refs: [rb2Card.ref], object: '结算任务', change: '下游超时已回滚' },
          { refs: [blkCard.ref], object: '导入队列', change: '异常已全部解决' },
        ],
      },
    });
    assert.equal(resolvedBlk.status, 'rejected');
    assert.ok(resolvedBlk.issues.some((i) => i.code === 'MISSING_RISK_SEMANTICS'));

    // Blocker 4: all 5 bypass variants rejected
    const rev2Bypasses = [
      { change: '完成fix(cache):调整缓存策略', code: 'RAW_COMMIT_PREFIX' },
      { change: '持续推进中…', code: 'EMPTY_FILLER' },
      { change: '修改 src\\core\\company.mjs 精度逻辑', code: 'PRIVACY_VIOLATION' },
      { change: '索引缓存调整顺利实现上线', code: 'UNBACKED_STATUS_CLAIM' },
      { change: '查询效率提升 35 个百分点', code: 'UNBACKED_METRIC' },
    ];
    for (const s of rev2Bypasses) {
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
            { refs: [rb1Card.ref], object: '对账页筛选', change: '灰度异常已回滚' },
            { refs: [rb2Card.ref], object: '结算任务', change: '下游超时已回滚' },
            { refs: [blkCard.ref], object: '导入队列', change: '内存异常阻塞发布' },
            { refs: [devCard.ref], object: '索引缓存', change: s.change },
          ],
        },
      });
      assert.equal(r.status, 'rejected', `Expected rejection for "${s.change}"`);
      assert.ok(r.issues.some((i) => i.code === s.code), `Expected ${s.code} for "${s.change}", got ${JSON.stringify(r.issues)}`);
    }

    // Blocker 1: fallbackBody on strict maxItems/maxChars rejection NEVER drops or truncates mustKeep risks/qualifiers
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
    const tRb1 = tinyB.cards.find((c) => c.project === 'rb1');
    const tRb2 = tinyB.cards.find((c) => c.project === 'rb2');
    const tBlk = tinyB.cards.find((c) => c.project === 'blk1');
    const strictReject = composeCompanyReport({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      templateId: 'tiny2',
      sources: [],
      nowMs: nowMs + 1000,
      proposal: {
        v: 1,
        asOf: tinyB.asOf,
        digest: tinyB.digest,
        items: [
          { refs: [tRb1.ref], object: '对账页筛选', change: '灰度异常已回滚' },
          { refs: [tRb2.ref], object: '结算任务', change: '下游超时已回滚' },
          { refs: [tBlk.ref], object: '导入队列', change: '内存异常阻塞发布' },
        ],
      },
    });
    assert.equal(strictReject.status, 'rejected');
    assert.ok(strictReject.issues.some((i) => i.code === 'TEMPLATE_MAX_ITEMS_EXCEEDED'));
    // fallbackBody retains ALL 3 mustKeep items and full qualifier without ellipsis truncation!
    assert.match(strictReject.fallbackBody, /第一条对账页筛选灰度异常已回滚/);
    assert.match(strictReject.fallbackBody, /第二条结算任务异常已回滚/);
    assert.match(strictReject.fallbackBody, /导入队列出现内存异常阻塞发布/);
    assert.match(strictReject.fallbackBody, /周一复盘/);
    assert.equal(strictReject.fallbackBody.endsWith('…'), false);

    // Blocker 5: "100 % 完成" & "百分百完成" template titles rejected
    for (const badTitle of ['100 % 完成', '百分百完成', '百分之百 完成', '零风险']) {
      const p = path.join(root, `bad-${Math.random().toString(36).slice(2)}.json`);
      fs.writeFileSync(
        p,
        JSON.stringify({
          v: 1,
          id: 'bad-title-v2',
          sections: [
            { slot: 'accepted', title: badTitle },
            { slot: 'progress', title: '推进中' },
            { slot: 'riskNext', title: '风险' },
          ],
        }),
        'utf8'
      );
      assert.throws(() => checkTemplateFile(p), /unsafe section title/i, `Expected rejection for title "${badTitle}"`);
    }

    // NB 3: runtime --repo cannot widen a persisted repoAllowlist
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
