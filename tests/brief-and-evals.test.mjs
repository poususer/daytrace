import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import * as gitAdapter from '../src/adapters/git.mjs';
import { Ledger } from '../src/core/ledger.mjs';
import { prepareReportPlan } from '../src/core/reporter.mjs';
import {
  addNote,
  buildDraftBrief,
  confirmCandidate,
  generateReport,
  getDayView,
  ignoreCandidate,
  initBook,
  listAvailableSources,
  markDailySent,
  setSourceEnabled,
} from '../src/core/service.mjs';
import { dayRangeMs, parseLocalDay } from '../src/core/time.mjs';

const CLI_PATH = path.resolve('scripts/daytrace.mjs');

function makeTempDir(prefix = 'daytrace-brief-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(args, env) {
  return execFileSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

function ts(dayStr, h, m) {
  const d = parseLocalDay(dayStr);
  d.setHours(h, m, 0, 0);
  return d.getTime();
}

test('privacy regression: private work_item title never leaks into Feishu weekly or WeChat external reports', () => {
  const root = makeTempDir('daytrace-priv-title-');
  try {
    initBook({ bookId: 'work', dataRoot: root });

    // 1. Private fact creates the work item with a sensitive title
    const priv = addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-21',
      project: 'orders',
      summary: 'SENTINEL_PRIVATE_TITLE_999 内部薪酬核对',
      stage: 'note',
      visibility: 'private',
    });

    // 2. Later in the same week, a reportable fact attaches to the same work item
    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-24',
      project: 'orders',
      workItemId: priv.workItemId,
      summary: '公开的订单导入进度更新',
      stage: 'committed',
      visibility: 'reportable',
    });

    const feishuWeek = generateReport({
      bookId: 'work',
      dataRoot: root,
      period: 'week',
      anchorDay: '2026-12-25',
      audience: 'feishu',
      format: 'text',
    });
    assert.match(feishuWeek.content, /公开的订单导入进度更新/);
    assert.equal(feishuWeek.content.includes('SENTINEL_PRIVATE_TITLE_999'), false);

    const wechatWeek = generateReport({
      bookId: 'work',
      dataRoot: root,
      period: 'week',
      anchorDay: '2026-12-25',
      audience: 'wechat',
      format: 'text',
    });
    assert.equal(wechatWeek.content.includes('SENTINEL_PRIVATE_TITLE_999'), false);

    const pack = generateReport({
      bookId: 'work',
      dataRoot: root,
      period: 'week',
      anchorDay: '2026-12-25',
      audience: 'feishu',
      format: 'pack',
      packVersion: 2,
    });
    assert.equal(JSON.stringify(pack).includes('SENTINEL_PRIVATE_TITLE_999'), false);

    // Personal offline report may still see full private data
    const personalWeek = generateReport({
      bookId: 'work',
      dataRoot: root,
      period: 'week',
      anchorDay: '2026-12-25',
      audience: 'personal',
      format: 'text',
    });
    assert.match(personalWeek.content, /SENTINEL_PRIVATE_TITLE_999/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('privacy regression: personal book and allowExternalExport=false block brief, pack, shareable, and external reports', () => {
  const root = makeTempDir('daytrace-priv-book-');
  try {
    initBook({ bookId: 'personal', dataRoot: root, setDefault: false });
    addNote({
      bookId: 'personal',
      dataRoot: root,
      day: '2026-12-26',
      project: 'side-project',
      summary: 'SENTINEL_PERSONAL_BOOK_SECRET',
      stage: 'note',
      visibility: 'reportable', // Even if marked reportable inside personal book!
    });

    assert.throws(
      () => buildDraftBrief({ bookId: 'personal', dataRoot: root, anchorDay: '2026-12-26', runScan: false }),
      /book-level privacy guard/i
    );
    assert.throws(
      () =>
        generateReport({
          bookId: 'personal',
          dataRoot: root,
          period: 'day',
          anchorDay: '2026-12-26',
          audience: 'wechat',
          format: 'pack',
        }),
      /book-level privacy guard/i
    );
    assert.throws(
      () =>
        generateReport({
          bookId: 'personal',
          dataRoot: root,
          period: 'day',
          anchorDay: '2026-12-26',
          audience: 'wechat',
          format: 'text',
        }),
      /book-level privacy guard/i
    );
    assert.throws(
      () => getDayView({ bookId: 'personal', dataRoot: root, day: '2026-12-26', view: 'shareable', runScan: false }),
      /book-level privacy guard/i
    );

    // Offline personal report still works
    const offlinePersonal = generateReport({
      bookId: 'personal',
      dataRoot: root,
      period: 'day',
      anchorDay: '2026-12-26',
      audience: 'personal',
      format: 'text',
    });
    assert.match(offlinePersonal.content, /SENTINEL_PERSONAL_BOOK_SECRET/);

    // Custom book with allowExternalExport: false is equally blocked
    initBook({ bookId: 'secret-client', dataRoot: root, setDefault: false });
    const cfgPath = path.join(root, 'books', 'secret-client', 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.allowExternalExport = false;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
    assert.throws(
      () => buildDraftBrief({ bookId: 'secret-client', dataRoot: root, anchorDay: '2026-12-26', runScan: false }),
      /book-level privacy guard/i
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('idempotency & authorship regressions: repeated confirm does not duplicate facts; git marks unknown author when self identity is missing', () => {
  const root = makeTempDir('daytrace-idemp-');
  const repoDir = makeTempDir('daytrace-no-id-repo-');
  try {
    initBook({ bookId: 'work', dataRoot: root });
    const ledger = new Ledger('work', root);
    ledger.ingestBatch({
      sourceId: 'git-local',
      adapter: 'git',
      label: 'Git',
      observations: [
        {
          objectKey: 'commit:abc123',
          generation: 'v1',
          kind: 'git.commit',
          actor: 'self',
          eventAt: ts('2026-12-26', 10, 0),
          eventDay: '2026-12-26',
          projectName: 'orders',
          label: '修复订单幂等性',
        },
      ],
      status: 'ok',
    });
    const [obs] = ledger.listObservationsByDay('2026-12-26');
    ledger.close();

    const first = confirmCandidate({ bookId: 'work', dataRoot: root, obsId: obs.id });
    const second = confirmCandidate({ bookId: 'work', dataRoot: root, obsId: obs.id });
    assert.equal(second.alreadyConfirmed, true);
    assert.equal(second.factId, first.factId);

    const view = getDayView({ bookId: 'work', dataRoot: root, day: '2026-12-26', runScan: false });
    assert.equal(view.confirmedFacts.length, 1);

    // Git repo with explicit commit author env, but NO local/global user.name or user.email matching selfIds:
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'hello\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync(
      'git',
      ['-c', 'core.hooksPath=', '-c', 'user.name=Anon', '-c', 'user.email=anon@example.com', 'commit', '-m', 'feat(core): 匿名作者提交'],
      { cwd: repoDir, stdio: 'ignore' }
    );

    // Force git config --global unset by overriding HOME & GIT_CONFIG_NOSYSTEM in a fresh scan check
    // Wait: gitAdapter uses detectGitSelfIdentities(repoRoot). If host has global git user, pass an explicit
    // non-matching config or test via empty HOME subprocess to verify selfIds.size === 0 -> actor === 'unknown'.
    const cleanHome = makeTempDir('daytrace-clean-home-');
    try {
      const script = `
        import * as git from ${JSON.stringify('file://' + path.resolve('src/adapters/git.mjs').replace(/\\/g, '/'))};
        import { dayRangeMs, formatLocalDay } from ${JSON.stringify('file://' + path.resolve('src/core/time.mjs').replace(/\\/g, '/'))};
        const r = dayRangeMs(formatLocalDay());
        const res = git.scan({ startMs: r.startMs, endMs: r.endMs, config: { repos: [${JSON.stringify(repoDir)}], includeDirtyStatus: false } });
        process.stdout.write(JSON.stringify(res));
      `;
      const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], {
        encoding: 'utf8',
        env: { ...process.env, HOME: cleanHome, USERPROFILE: cleanHome, GIT_CONFIG_NOSYSTEM: '1' },
      });
      const parsed = JSON.parse(out);
      assert.equal(parsed.observations.length, 1);
      assert.equal(parsed.observations[0].actor, 'unknown');
    } finally {
      fs.rmSync(cleanHome, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('ambiguous classifier keeps specific parenthetical subjects while holding back stage-only parens', () => {
  const plan = prepareReportPlan({
    period: 'day',
    rangeStart: '2026-12-26',
    rangeEnd: '2026-12-26',
    audience: 'wechat',
    reader: 'general',
    facts: [
      {
        fact_id: 'f1',
        rev_id: 'r1',
        work_item_id: 'w1',
        project_id: 'p1',
        project_name: 'general',
        effective_day: '2026-12-26',
        stage: 'verified',
        visibility: 'reportable',
        summary: '后端联调测试（退款模块）',
      },
      {
        fact_id: 'f2',
        rev_id: 'r2',
        work_item_id: 'w2',
        project_id: 'p1',
        project_name: 'general',
        effective_day: '2026-12-26',
        stage: 'explored',
        visibility: 'reportable',
        summary: '后端联调测试（第一阶段）',
      },
    ],
  });
  assert.equal(plan.publishableFacts.length, 1);
  assert.equal(plan.publishableFacts[0].summary, '后端联调测试（退款模块）');
  assert.equal(plan.authorCheckItems.length, 1);
  assert.equal(plan.authorCheckItems[0].factId, 'f2');
});

test('brief zero-confirmation flow: read-only (no SQLite created), respects tombstones & budget, supports sources CLI', () => {
  const root = makeTempDir('daytrace-brief-ro-');
  const eventsPath = path.join(root, 'events.jsonl');
  try {
    fs.writeFileSync(
      eventsPath,
      [
        JSON.stringify({
          time: '2026-12-26T10:00:00+08:00',
          id: 'ev-1',
          project: 'orders',
          actor: 'self',
          kind: 'git.commit',
          label: '修复导入超时 C:\\Users\\Alice\\secret\\orders.ts',
        }),
        JSON.stringify({
          time: '2026-12-26T10:05:00+08:00',
          id: 'ev-priv',
          project: 'orders',
          actor: 'self',
          kind: 'note',
          label: 'SENTINEL_PRIVATE_LINE',
          visibility: 'private',
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const env = { DAYTRACE_HOME: root };

    // 1. Running brief BEFORE init creates zero SQLite DB and zero config files!
    const brief = JSON.parse(
      runCli(['brief', '--day', '2026-12-26', '--events-file', eventsPath, '--sources', 'none'], env)
    );
    assert.equal(brief.v, 3);
    assert.equal(brief.kind, 'draft_brief');
    assert.equal(brief.evidence.length, 1);
    assert.equal(JSON.stringify(brief).includes('SENTINEL_PRIVATE_LINE'), false);
    assert.equal(JSON.stringify(brief).includes('Alice'), false);
    assert.equal(fs.existsSync(path.join(root, 'books', 'work', 'ledger.sqlite3')), false);

    // 2. init defaults all 6 optional adapters to disabled; sources CLI toggles them cleanly
    const initOut = JSON.parse(runCli(['init', '--book', 'work', '--json'], env));
    assert.equal(initOut.config.git.enabled, true);
    for (const id of ['orca', 'codex', 'workbuddy', 'antigravity', 'dsh', 'claude-code']) {
      assert.equal(initOut.config.adapters[id].enabled, false);
    }

    const enabledRes = JSON.parse(runCli(['sources', 'enable', 'orca', '--json'], env));
    assert.equal(enabledRes.enabled, true);
    const listed = JSON.parse(runCli(['sources', 'list', '--json'], env));
    assert.equal(listed.sources.find((s) => s.id === 'orca').enabled, true);
    assert.equal(listed.sources.find((s) => s.id === 'codex').enabled, false);

    runCli(['sources', 'disable', 'orca', '--json'], env);
    const listedAfter = JSON.parse(runCli(['sources', 'list', '--json'], env));
    assert.equal(listedAfter.sources.find((s) => s.id === 'orca').enabled, false);

    // 3. Tombstone in ledger suppresses matching live event in brief
    const ledger = new Ledger('work', root);
    ledger.ingestBatch({
      sourceId: 'events-file',
      adapter: 'events-file',
      label: 'Events File',
      observations: [
        {
          objectKey: 'ev-1',
          generation: 'v1',
          kind: 'git.commit',
          eventAt: ts('2026-12-26', 10, 0),
          eventDay: '2026-12-26',
          projectName: 'orders',
          label: '修复导入超时',
        },
      ],
      status: 'ok',
    });
    const [obs] = ledger.listObservationsByDay('2026-12-26');
    ledger.close();
    ignoreCandidate({ bookId: 'work', dataRoot: root, obsId: obs.id, tombstone: true });

    const briefAfterTombstone = buildDraftBrief({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: eventsPath,
    });
    assert.equal(briefAfterTombstone.evidence.length, 0);

    // 4. Strict --project scoping rejects unknown project
    assert.throws(
      () =>
        buildDraftBrief({
          bookId: 'work',
          dataRoot: root,
          anchorDay: '2026-12-26',
          project: 'non-existent-project',
          sources: [],
        }),
      /Project not found/i
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('evals/evals.json and all 4 synthetic fixtures run cleanly through brief with strict budget and zero privacy leaks', () => {
  const evalsPath = path.resolve('evals/evals.json');
  const evalSpec = JSON.parse(fs.readFileSync(evalsPath, 'utf8'));
  assert.equal(evalSpec.skill_name, 'daytrace');
  assert.equal(evalSpec.evals.length, 4);

  const root = makeTempDir('daytrace-evals-');
  try {
    // Case 1: 40 heterogeneous items stay within byte budget (4096 bytes) and drop private sentinel
    const c1 = buildDraftBrief({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: path.resolve('evals/fixtures/case1-40-items.jsonl'),
      maxBytes: 4096,
    });
    const c1Str = JSON.stringify(c1);
    assert.ok(Buffer.byteLength(c1Str, 'utf8') <= 4096);
    assert.ok(c1.truncatedEvidenceCount > 0);
    assert.equal(c1Str.includes('SENTINEL_PRIVATE_'), false);

    // Case 2: Checkpoint at 18:30 + strict project scoping excludes 18:29 old event & unrelated same-name project
    initBook({ bookId: 'work', dataRoot: root });
    markDailySent({
      bookId: 'work',
      dataRoot: root,
      at: '2026-12-25T18:30:00+08:00',
      nowMs: new Date('2026-12-26T12:00:00+08:00').getTime(),
    });
    const c2 = buildDraftBrief({
      bookId: 'work',
      dataRoot: root,
      audience: 'feishu',
      reader: 'handoff',
      project: 'importer-core',
      sources: [],
      eventsFile: path.resolve('evals/fixtures/case2-checkpoint-handoff.jsonl'),
      nowMs: new Date('2026-12-26T12:00:00+08:00').getTime(),
    });
    const c2Str = JSON.stringify(c2);
    assert.equal(c2.window.mode, 'since_checkpoint');
    assert.equal(c2.evidence.length, 3);
    assert.match(c2Str, /18:30 边界提交/);
    assert.equal(c2Str.includes('18:29'), false);
    assert.equal(c2Str.includes('importer-legacy'), false);

    // Case 3: Weekly brief without any daily reports still collects all 5 week events
    const c3 = buildDraftBrief({
      bookId: 'work',
      dataRoot: root,
      period: 'week',
      anchorDay: '2026-12-26',
      audience: 'feishu',
      sources: [],
      eventsFile: path.resolve('evals/fixtures/case3-weekly-no-dailies.jsonl'),
    });
    assert.equal(c3.period, 'week');
    assert.equal(c3.evidence.length, 5);
    assert.match(JSON.stringify(c3), /50 万行大文件压测中持续超时/);

    // Case 4: Single-project external brief strips paths, drops private sentinel & other project, preserves actor=unknown
    const c4 = buildDraftBrief({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      project: 'orders-partner',
      sources: [],
      eventsFile: path.resolve('evals/fixtures/case4-external-privacy.jsonl'),
    });
    const c4Str = JSON.stringify(c4);
    assert.equal(c4Str.includes('SENTINEL_PRIVATE_'), false);
    assert.equal(c4Str.includes('Alice'), false);
    assert.ok(c4.evidence.some((e) => e.actor === 'unknown'));
    assert.ok(c4.evidence.some((e) => e.actor === 'self'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('review regressions: brief keeps existing SQLite bit-identical, enforces CLI stdout max-bytes, sources all includes git, bad JSONL lines degrade, retracted confirm fails closed, and confirmed obs are not duplicated in brief', () => {
  const root = makeTempDir('daytrace-rev-reg-');
  const repoDir = makeTempDir('daytrace-rev-repo-');
  const eventsPath = path.join(root, 'bad-and-good.jsonl');
  try {
    // Prepare Git repo with 1 commit today
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'tester@local.dev'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'a.js'), 'console.log(1);\n', 'utf8');
    execFileSync('git', ['add', 'a.js'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['-c', 'core.hooksPath=', 'commit', '-m', 'feat(core): 审查测试提交'], {
      cwd: repoDir,
      stdio: 'ignore',
    });

    const env = { DAYTRACE_HOME: root };
    initBook({ bookId: 'work', dataRoot: root, repos: [repoDir], authors: ['tester@local.dev'] });

    // 1. Existing ledger SQLite must be bit-for-bit identical AND zero -wal/-shm sidecars created after brief
    const bookDir = path.join(root, 'books', 'work');
    const dbPath = path.join(bookDir, 'ledger.sqlite3');
    const filesBefore = fs.readdirSync(bookDir).sort();
    const shaBefore = crypto.createHash('sha256').update(fs.readFileSync(dbPath)).digest('hex');
    runCli(['brief', '--day', '2026-12-26', '--sources', 'none', '--no-scan'], env);
    runCli(['brief', '--day', '2026-12-26', '--sources', 'none', '--no-scan'], env);
    const shaAfter = crypto.createHash('sha256').update(fs.readFileSync(dbPath)).digest('hex');
    const filesAfter = fs.readdirSync(bookDir).sort();
    assert.equal(shaAfter, shaBefore);
    assert.deepEqual(filesAfter, filesBefore);

    // 2. CLI stdout byte length strictly <= --max-bytes (4096 and 1024); < 512 fails closed
    const out4096 = runCli(
      ['brief', '--day', '2026-12-26', '--sources', 'none', '--events-file', path.resolve('evals/fixtures/case1-40-items.jsonl'), '--max-bytes', '4096'],
      env
    );
    assert.ok(Buffer.byteLength(out4096, 'utf8') <= 4096);

    const out1024 = runCli(
      ['brief', '--day', '2026-12-26', '--sources', 'none', '--events-file', path.resolve('evals/fixtures/case1-40-items.jsonl'), '--max-bytes', '1024'],
      env
    );
    assert.ok(Buffer.byteLength(out1024, 'utf8') <= 1024);

    assert.throws(() =>
      buildDraftBrief({ bookId: 'work', dataRoot: root, anchorDay: '2026-12-26', sources: [], maxBytes: 200 })
    );

    // 3. sources disable all disables Git too; enable all re-enables Git
    runCli(['sources', 'disable', 'all'], env);
    const listDisabled = JSON.parse(runCli(['sources', 'list', '--json'], env));
    assert.equal(listDisabled.sources.every((s) => s.enabled === false), true);
    const briefNoGit = JSON.parse(runCli(['brief'], env));
    assert.equal(briefNoGit.evidence.length, 0);

    runCli(['sources', 'enable', 'all'], env);
    const listEnabled = JSON.parse(runCli(['sources', 'list', '--json'], env));
    assert.equal(listEnabled.sources.every((s) => s.enabled === true), true);

    // 4. Non-object JSONL lines (null, array, primitive) degrade to CORRUPT gap instead of throwing
    fs.writeFileSync(
      eventsPath,
      [
        'null',
        '[1,2,3]',
        '"just a string"',
        '{not json',
        JSON.stringify({
          time: '2026-12-26T10:00:00+08:00',
          id: 'ev-ok-1',
          project: 'orders',
          actor: 'self',
          kind: 'git.commit',
          label: '正常事件行',
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    const briefBadJsonl = buildDraftBrief({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: eventsPath,
    });
    assert.equal(briefBadJsonl.evidence.length, 1);
    assert.ok(briefBadJsonl.gaps.some((g) => g.code === 'CORRUPT'));

    // 5. Confirmed observation is suppressed from live brief.evidence (no duplicate), and retracted confirm fails closed
    const ledger = new Ledger('work', root);
    ledger.ingestBatch({
      sourceId: 'events-file',
      adapter: 'events-file',
      label: 'Events File',
      observations: [
        {
          objectKey: 'ev-ok-1',
          generation: 'v1',
          kind: 'git.commit',
          eventAt: ts('2026-12-26', 10, 0),
          eventDay: '2026-12-26',
          projectName: 'orders',
          label: '正常事件行',
        },
      ],
      status: 'ok',
    });
    const [obs] = ledger.listObservationsByDay('2026-12-26');
    const confirmed = ledger.confirmObservation(obs.id);
    ledger.close();

    const briefAfterConfirm = buildDraftBrief({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: eventsPath,
    });
    assert.equal(briefAfterConfirm.confirmedFacts.length, 1);
    assert.equal(briefAfterConfirm.evidence.length, 0);

    // Retracting the confirmed fact and retrying confirm must throw instead of resurrecting
    const ledger2 = new Ledger('work', root);
    ledger2.correctFact(confirmed.factId, { retract: true });
    assert.throws(() => ledger2.confirmObservation(obs.id), /retracted/i);
    ledger2.close();

    // 6. Partial --from/--to or inverted range fails closed
    assert.throws(
      () => buildDraftBrief({ bookId: 'work', dataRoot: root, startDay: '2026-12-21', sources: [] }),
      /--from and --to/i
    );
    assert.throws(
      () =>
        buildDraftBrief({
          bookId: 'work',
          dataRoot: root,
          startDay: '2026-12-26',
          endDay: '2026-12-21',
          sources: [],
        }),
      /Invalid date range/i
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('rereview regressions: same-name repo isolation, confirmedFacts max-bytes budget, trimmed private visibility, safe projectScope alias, and unknown --sources guard', () => {
  const root = makeTempDir('daytrace-rr2-');
  const dirA = path.join(root, 'a', 'importer-core');
  const dirB = path.join(root, 'b', 'importer-core');
  const eventsPath = path.join(root, 'ws-private.jsonl');
  try {
    // 1. Two distinct Git repos sharing identical basename "importer-core"
    for (const [dir, msg] of [
      [dirA, 'feat(a): REPO_A_SCOPE_SENTINEL_COMMIT'],
      [dirB, 'feat(b): REPO_B_OTHER_SAME_NAME_COMMIT'],
    ]) {
      fs.mkdirSync(dir, { recursive: true });
      execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'tester@local.dev'], { cwd: dir, stdio: 'ignore' });
      fs.writeFileSync(path.join(dir, 'f.txt'), msg + '\n', 'utf8');
      execFileSync('git', ['add', 'f.txt'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['-c', 'core.hooksPath=', 'commit', '-m', msg], { cwd: dir, stdio: 'ignore' });
    }

    initBook({ bookId: 'work', dataRoot: root, repos: [dirA], authors: ['tester@local.dev'] });
    // Register Repo A in ledger via scan
    const env = { DAYTRACE_HOME: root };
    runCli(['scan'], env);

    // Asking brief for --project importer-core while passing --repo dirB must NOT pull in Repo B's commit!
    const scopedBrief = JSON.parse(
      runCli(['brief', '--project', 'importer-core', '--repo', dirB, '--sources', 'git'], env)
    );
    const scopedStr = JSON.stringify(scopedBrief);
    assert.match(scopedStr, /REPO_A_SCOPE_SENTINEL_COMMIT/);
    assert.equal(scopedStr.includes('REPO_B_OTHER_SAME_NAME_COMMIT'), false);

    // 2. Confirmed facts exceeding maxBytes: 512 are strictly bounded <= 512 bytes
    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-26',
      project: 'SENTINEL_INTERNAL_CODENAME',
      summary: '这是一条非常长的已确认事实描述，用来验证当事实本身非常长时仍然不会突破字节预算上限。'.repeat(3),
      qualifier: '限定条件也足够长，测试预算裁剪逻辑绝不截断半句话，而是整条控制。'.repeat(2),
      nextStep: '下一步继续压测验证大文件性能边界。',
      stage: 'verified',
      visibility: 'reportable',
    });
    addNote({
      bookId: 'work',
      dataRoot: root,
      day: '2026-12-26',
      project: 'SENTINEL_INTERNAL_CODENAME',
      summary: '第二条同样较长的已确认事实，确认在 512 字节预算下会被安全截断并计数。'.repeat(3),
      stage: 'committed',
      visibility: 'reportable',
    });
    const out512 = runCli(['brief', '--day', '2026-12-26', '--sources', 'none', '--no-scan', '--max-bytes', '512'], env);
    assert.ok(Buffer.byteLength(out512, 'utf8') <= 512);
    const parsed512 = JSON.parse(out512);
    assert.ok(parsed512.truncatedFactCount > 0);

    // 3. projectScope uses approved context/alias and NEVER leaks raw internal codename slug
    runCli(['context', 'set', 'SENTINEL_INTERNAL_CODENAME', '--phrase', '对外公开订单系统', '--from', '2026-12-26'], env);
    const aliasedOut = runCli(
      ['brief', '--day', '2026-12-26', '--project', 'SENTINEL_INTERNAL_CODENAME', '--sources', 'none', '--no-scan'],
      env
    );
    assert.equal(aliasedOut.toLowerCase().includes('sentinel_internal_codename'), false);
    const aliasedBrief = JSON.parse(aliasedOut);
    assert.equal(aliasedBrief.projectScope, '对外公开订单系统');

    // 4. events-file visibility with leading/trailing whitespace is trimmed and dropped
    fs.writeFileSync(
      eventsPath,
      [
        JSON.stringify({
          time: '2026-12-26T10:00:00+08:00',
          id: 'ws-priv',
          project: 'orders',
          actor: 'self',
          kind: 'note',
          label: 'SENTINEL_WS_PRIVATE',
          visibility: ' private ',
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    const wsBrief = buildDraftBrief({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      sources: [],
      eventsFile: eventsPath,
    });
    assert.equal(JSON.stringify(wsBrief).includes('SENTINEL_WS_PRIVATE'), false);

    // 5. Unknown --sources id throws explicit error
    assert.throws(
      () => buildDraftBrief({ bookId: 'work', dataRoot: root, anchorDay: '2026-12-26', sources: ['typo-source'] }),
      /Unknown source/i
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('rereview round-3 regressions: events-file root isolation, same-day newest fact wins, long rollback suppresses older positive fact, multi-gap 512 budget, and zero-byte wal creates no shm', () => {
  const root = makeTempDir('daytrace-rr3-');
  const repoA = path.join(root, 'a', 'importer-core');
  const repoB = path.join(root, 'b', 'importer-core');
  const evSameName = path.join(root, 'events-same-name.jsonl');
  const evCorrupt = path.join(root, 'events-corrupt.jsonl');
  try {
    fs.mkdirSync(repoA, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoA, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoA, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'tester@local.dev'], { cwd: repoA, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoA, 'a.txt'), 'a\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: repoA, stdio: 'ignore' });
    execFileSync('git', ['-c', 'core.hooksPath=', 'commit', '-m', 'feat(a): REPO_A_ONLY'], { cwd: repoA, stdio: 'ignore' });

    const env = { DAYTRACE_HOME: root };
    initBook({ bookId: 'work', dataRoot: root, repos: [repoA], authors: ['tester@local.dev'] });
    runCli(['scan'], env);
    runCli(['context', 'set', 'importer-core', '--phrase', 'APPROVED_A_ONLY', '--from', '2026-12-26'], env);

    // 1. events-file with same project name but different projectRoot must be excluded from scoped project A
    fs.writeFileSync(
      evSameName,
      JSON.stringify({
        time: '2026-12-26T10:00:00+08:00',
        id: 'ev-b-1',
        project: 'importer-core',
        projectRoot: repoB,
        actor: 'self',
        kind: 'git.commit',
        label: 'EVENTS_B_OTHER_ROOT_COMMIT',
      }) + '\n',
      'utf8'
    );
    const evScoped = buildDraftBrief({
      bookId: 'work',
      dataRoot: root,
      anchorDay: '2026-12-26',
      project: 'importer-core',
      sources: [],
      eventsFile: evSameName,
    });
    assert.equal(JSON.stringify(evScoped).includes('EVENTS_B_OTHER_ROOT_COMMIT'), false);
    assert.equal(JSON.stringify(evScoped).includes(repoB), false);

    // 2. Same-day facts of identical byte length: newest recorded_at wins over older when budget only fits one
    const root2 = makeTempDir('daytrace-rr3-order-');
    try {
      initBook({ bookId: 'work', dataRoot: root2 });
      addNote({
        bookId: 'work',
        dataRoot: root2,
        day: '2026-12-26',
        project: 'orders',
        summary: 'FACT_OLDER_A_' + '甲'.repeat(60),
        stage: 'committed',
        visibility: 'reportable',
      });
      // Ensure strictly greater recorded_at timestamp
      const startWait = Date.now();
      while (Date.now() - startWait < 15) {
        // busy wait 15ms
      }
      addNote({
        bookId: 'work',
        dataRoot: root2,
        day: '2026-12-26',
        project: 'orders',
        summary: 'FACT_NEWER_B_' + '乙'.repeat(60),
        stage: 'committed',
        visibility: 'reportable',
      });
      const bOrder = buildDraftBrief({
        bookId: 'work',
        dataRoot: root2,
        anchorDay: '2026-12-26',
        sources: [],
        maxBytes: 750,
      });
      const bOrderStr = JSON.stringify(bOrder);
      assert.ok(Buffer.byteLength(bOrderStr, 'utf8') + 1 <= 750);
      assert.match(bOrderStr, /FACT_NEWER_B_/);
      assert.equal(bOrderStr.includes('FACT_OLDER_A_'), false);
    } finally {
      fs.rmSync(root2, { recursive: true, force: true });
    }

    // 3. Long rollback that overflows budget must suppress older positive fact of the SAME work_item
    const root3 = makeTempDir('daytrace-rr3-rb-');
    try {
      initBook({ bookId: 'work', dataRoot: root3 });
      const first = addNote({
        bookId: 'work',
        dataRoot: root3,
        day: '2026-12-26',
        project: 'recon',
        summary: 'OLD_POSITIVE_COMMITTED_CHANGE',
        stage: 'committed',
        visibility: 'reportable',
      });
      addNote({
        bookId: 'work',
        dataRoot: root3,
        day: '2026-12-26',
        project: 'recon',
        workItemId: first.workItemId,
        summary: '灰度回滚说明',
        qualifier: '详细回滚原因记录'.repeat(60),
        stage: 'rolled_back',
        visibility: 'reportable',
      });
      const bRb = buildDraftBrief({
        bookId: 'work',
        dataRoot: root3,
        anchorDay: '2026-12-26',
        sources: [],
        maxBytes: 850,
      });
      const bRbStr = JSON.stringify(bRb);
      assert.ok(Buffer.byteLength(bRbStr, 'utf8') + 1 <= 850);
      // Must NOT expose OLD_POSITIVE_COMMITTED_CHANGE without its rollback!
      assert.equal(bRbStr.includes('OLD_POSITIVE_COMMITTED_CHANGE'), false);
      assert.equal(bRb.truncatedFactCount, 2);
    } finally {
      fs.rmSync(root3, { recursive: true, force: true });
    }

    // 4. Multi-gap fixed envelope still strictly obeys maxBytes=512
    const root4 = makeTempDir('daytrace-rr3-gaps-');
    try {
      initBook({ bookId: 'work', dataRoot: root4 });
      const badDir = path.join(root4, 'not-a-db-dir');
      fs.mkdirSync(badDir, { recursive: true });
      const cfgPath = path.join(root4, 'books', 'work', 'config.json');
      const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      cfg.adapters.codex = { enabled: true, dbPath: badDir };
      cfg.adapters.orca = { enabled: true, dbPath: badDir, sessionDbPath: badDir };
      cfg.adapters.workbuddy = { enabled: true, dbPaths: [badDir] };
      cfg.adapters.antigravity = { enabled: true, dbPaths: [badDir] };
      cfg.adapters['claude-code'] = { enabled: true, historyPath: badDir };
      fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');
      fs.writeFileSync(evCorrupt, 'null\n', 'utf8');

      const out512 = runCli(
        ['brief', '--day', '2026-12-26', '--sources', 'all', '--events-file', evCorrupt, '--max-bytes', '512'],
        { DAYTRACE_HOME: root4 }
      );
      assert.ok(Buffer.byteLength(out512, 'utf8') <= 512);
    } finally {
      fs.rmSync(root4, { recursive: true, force: true });
    }

    // 5. Leftover 0-byte ledger.sqlite3-wal must still use immutable readOnly and create ZERO -shm file
    const bookDir = path.join(root, 'books', 'work');
    const zeroWal = path.join(bookDir, 'ledger.sqlite3-wal');
    fs.writeFileSync(zeroWal, '');
    const beforeFiles = fs.readdirSync(bookDir).sort();
    runCli(['brief', '--day', '2026-12-26', '--sources', 'none', '--no-scan'], env);
    const afterFiles = fs.readdirSync(bookDir).sort();
    assert.deepEqual(afterFiles, beforeFiles);
    assert.equal(fs.existsSync(path.join(bookDir, 'ledger.sqlite3-shm')), false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
