import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import zlib from 'node:zlib';
import * as antigravity from '../src/adapters/antigravity.mjs';
import * as claudeCode from '../src/adapters/claude-code.mjs';
import * as codex from '../src/adapters/codex.mjs';
import * as dsh from '../src/adapters/dsh.mjs';
import * as gitAdapter from '../src/adapters/git.mjs';
import * as orca from '../src/adapters/orca.mjs';
import * as workbuddy from '../src/adapters/workbuddy.mjs';
import { dayRangeMs } from '../src/core/time.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('codex adapter reads SQLite WAL DB read-only, strips \\\\?\\ prefix, and honors excludePaths', () => {
  const dir = makeTempDir('daytrace-codex-');
  try {
    const dbPath = path.join(dir, 'state_5.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        cwd TEXT,
        title TEXT,
        preview TEXT,
        git_branch TEXT,
        updated_at_ms INTEGER,
        archived INTEGER DEFAULT 0
      );
    `);

    const day = '2026-12-26';
    const { startMs, endMs } = dayRangeMs(day);
    const inDay = startMs + 3600 * 1000;

    const workDir = path.join(dir, 'alpha project');
    const secretDir = path.join(dir, 'private-secret');
    const insert = db.prepare(
      `INSERT INTO threads (id, cwd, title, preview, git_branch, updated_at_ms, archived) VALUES (?, ?, ?, ?, ?, ?, 0)`
    );
    insert.run('t-ok', `\\\\?\\${workDir}`, '优化检索索引性能', 'preview', 'feat/index', inDay);
    insert.run('t-secret', secretDir, 'SHOULD_NOT_APPEAR', 'preview', 'main', inDay);
    insert.run('t-old', workDir, '昨天会话', 'preview', 'main', startMs - 60000);
    db.close();

    const res = codex.scan({
      startMs,
      endMs,
      config: { dbPath },
      privacy: { excludePaths: [secretDir] },
    });

    assert.equal(res.status, 'ok');
    assert.equal(res.observations.length, 1);
    assert.equal(res.observations[0].label, '优化检索索引性能');
    assert.equal(res.observations[0].projectName, 'alpha project');
    assert.equal(res.discoveredCwds.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('workbuddy adapter reads dual installs independently and skips soft-deleted sessions', () => {
  const dir = makeTempDir('daytrace-wb-');
  try {
    const day = '2026-12-26';
    const { startMs, endMs } = dayRangeMs(day);
    const inDay = startMs + 7200 * 1000;

    const db1 = path.join(dir, 'wb1.db');
    const db2 = path.join(dir, 'wb2.db');
    for (const [p, title] of [
      [db1, 'WorkBuddy 联调接口'],
      [db2, 'WorkBuddy AI 编写脚本'],
    ]) {
      const db = new DatabaseSync(p);
      db.exec(`
        CREATE TABLE sessions (
          id TEXT PRIMARY KEY,
          cwd TEXT,
          title TEXT,
          custom_title TEXT,
          status TEXT,
          last_activity_at INTEGER,
          updated_at INTEGER,
          deleted_at INTEGER,
          is_background_automation INTEGER DEFAULT 0
        );
      `);
      db.prepare(
        `INSERT INTO sessions (id, cwd, title, custom_title, status, last_activity_at, updated_at, deleted_at, is_background_automation)
         VALUES ('s1', ?, ?, NULL, 'completed', ?, ?, NULL, 0)`
      ).run(path.join(dir, 'proj-a'), title, inDay, inDay);
      db.prepare(
        `INSERT INTO sessions (id, cwd, title, custom_title, status, last_activity_at, updated_at, deleted_at, is_background_automation)
         VALUES ('s-del', ?, '已删除会话', NULL, 'completed', ?, ?, ?, 0)`
      ).run(path.join(dir, 'proj-a'), inDay, inDay, inDay);
      db.close();
    }

    const results = workbuddy.scan({
      startMs,
      endMs,
      config: {
        installs: [
          { id: 'wb-1', label: 'WorkBuddy', dbPath: db1 },
          { id: 'wb-2', label: 'WorkBuddy AI', dbPath: db2 },
        ],
      },
    });

    assert.equal(results.length, 2);
    assert.equal(results[0].observations.length, 1);
    assert.equal(results[1].observations.length, 1);
    assert.notEqual(results[0].observations[0].objectKey, results[1].observations[0].objectKey);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dsh adapter decompresses zstd v4 JSONL session and extracts title & cwd', () => {
  const dir = makeTempDir('daytrace-dsh-');
  try {
    const day = '2026-12-26';
    const { startMs, endMs } = dayRangeMs(day);
    const inDay = startMs + 5000 * 1000;

    const projDir = path.join(dir, 'my-dsh-repo');
    const sessDir = path.join(dir, 'sessions', '--C-my-dsh-repo--', 'session-1234-abcd');
    fs.mkdirSync(sessDir, { recursive: true });

    const lines = [
      JSON.stringify({ type: 'session', version: 4, id: '1234-abcd', createdAt: inDay - 1000, cwd: projDir }),
      JSON.stringify({ type: 'user/message', seq: 1, time: inDay, data: { content: '帮我排查导出 PDF 乱码问题' } }),
      JSON.stringify({ type: 'session/title', seq: 2, time: inDay + 500, data: { title: '排查 PDF 导出乱码' } }),
    ].join('\n');

    const compressed = zlib.zstdCompressSync(Buffer.from(lines, 'utf8'));
    const zstdFile = path.join(sessDir, 'session.v4.jsonl.zstd');
    fs.writeFileSync(zstdFile, compressed);
    // Ensure mtime is within range
    const mDate = new Date(inDay + 1000);
    fs.utimesSync(zstdFile, mDate, mDate);

    const res = dsh.scan({
      startMs,
      endMs,
      config: { dshDir: dir },
    });

    assert.equal(res.status, 'ok');
    assert.equal(res.observations.length, 1);
    assert.equal(res.observations[0].label, '排查 PDF 导出乱码');
    assert.equal(res.observations[0].projectName, 'my-dsh-repo');
    assert.equal(res.discoveredCwds.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('claude-code adapter aggregates history.jsonl prompts per session', () => {
  const dir = makeTempDir('daytrace-claude-');
  try {
    const day = '2026-12-26';
    const { startMs, endMs } = dayRangeMs(day);
    const inDay = startMs + 4000 * 1000;
    const historyPath = path.join(dir, 'history.jsonl');
    const lines = [
      JSON.stringify({ display: '重构缓存失效策略', timestamp: inDay, project: path.join(dir, 'svc'), sessionId: 'cc-1' }),
      JSON.stringify({ display: '补一下边界单测', timestamp: inDay + 30000, project: path.join(dir, 'svc'), sessionId: 'cc-1' }),
    ].join('\n');
    fs.writeFileSync(historyPath, lines, 'utf8');

    const res = claudeCode.scan({ startMs, endMs, config: { historyPath } });
    assert.equal(res.status, 'ok');
    assert.equal(res.observations.length, 1);
    assert.equal(res.observations[0].label, '重构缓存失效策略');
    assert.match(res.observations[0].detail, /2 条提问/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('git adapter auto-discovers repo from CWD, attributes only self commits, and detects dirty workspace', () => {
  const dir = makeTempDir('daytrace-git-');
  try {
    const repoDir = path.join(dir, '中文 仓库');
    fs.mkdirSync(repoDir, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Alice'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'alice@local.dev'], { cwd: repoDir, stdio: 'ignore' });

    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'hello\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['-c', 'core.hooksPath=', 'commit', '-m', 'feat(core): 支持流式解析'], {
      cwd: repoDir,
      stdio: 'ignore',
    });

    // Commit by another author should NOT be attributed to self
    fs.writeFileSync(path.join(repoDir, 'b.txt'), 'other\n', 'utf8');
    execFileSync('git', ['add', 'b.txt'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync(
      'git',
      ['-c', 'core.hooksPath=', 'commit', '-m', 'chore(team): 队友的测试提交', '--author', 'Bob <bob@local.dev>'],
      {
        cwd: repoDir,
        stdio: 'ignore',
      }
    );

    // Leave one untracked file for dirty snapshot check
    fs.writeFileSync(path.join(repoDir, 'wip.txt'), 'draft\n', 'utf8');

    const now = Date.now();
    const today = new Date(now);
    const dayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const { startMs, endMs } = dayRangeMs(dayStr);

    // Pass a subdirectory via discoveredCwds to verify automatic .git root discovery
    const subDir = path.join(repoDir, 'nested');
    fs.mkdirSync(subDir, { recursive: true });

    const res = gitAdapter.scan({
      startMs,
      endMs,
      config: { autoDiscoverFromAgents: true, includeDirtyStatus: true },
      discoveredCwds: [subDir],
      nowMs: now,
    });

    assert.equal(res.status, 'ok');
    const commits = res.observations.filter((o) => o.kind === 'git.commit');
    const dirties = res.observations.filter((o) => o.kind === 'git.dirty');
    assert.equal(commits.length, 1);
    assert.equal(commits[0].label, 'feat(core): 支持流式解析');
    assert.equal(dirties.length, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('codex adapter filters Orca dispatched workers by default while still harvesting valid project CWD', () => {
  const dir = makeTempDir('daytrace-codex-worker-');
  try {
    const dbPath = path.join(dir, 'state_5.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE threads (
        id TEXT PRIMARY KEY,
        cwd TEXT,
        title TEXT,
        preview TEXT,
        git_branch TEXT,
        originator TEXT,
        updated_at_ms INTEGER,
        archived INTEGER DEFAULT 0
      );
    `);

    const day = '2026-12-26';
    const { startMs, endMs } = dayRangeMs(day);
    const inDay = startMs + 3600 * 1000;
    const repoCwd = path.join(dir, 'gem-trade');

    const insert = db.prepare(
      `INSERT INTO threads (id, cwd, title, preview, git_branch, originator, updated_at_ms, archived)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0)`
    );
    insert.run(
      'w-1',
      repoCwd,
      'You are working inside Orca, a multi-agent IDE. You are a dispatched worker...',
      'worker preview',
      'feat/x',
      'orca_desktop',
      inDay
    );
    insert.run('u-orca-direct', repoCwd, '我在 Orca Desktop 直接聊架构', 'preview', 'main', 'orca_desktop', inDay);
    insert.run('u-1', repoCwd, '直接讨论缓存设计', 'preview', 'main', 'Codex Desktop', inDay);
    db.close();

    const filtered = codex.scan({ startMs, endMs, config: { dbPath } });
    assert.equal(filtered.observations.length, 2);
    assert.ok(filtered.observations.some((o) => o.label === '直接讨论缓存设计'));
    assert.ok(filtered.observations.some((o) => o.label === '我在 Orca Desktop 直接聊架构'));
    assert.equal(filtered.filteredWorkers, 1);
    // Worker's valid project CWD is still harvested for Git repo auto-discovery
    assert.ok(filtered.discoveredCwds.includes(repoCwd));

    // When opt-in enabled, worker thread is included
    const included = codex.scan({
      startMs,
      endMs,
      config: { dbPath, includeOrchestratedWorkers: true },
    });
    assert.equal(included.observations.length, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('orca adapter reads bot-items.sqlite, infers project from PR link, and skips cancelled items', () => {
  const dir = makeTempDir('daytrace-orca-');
  try {
    const dbPath = path.join(dir, 'bot-items.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE items (
        uid TEXT PRIMARY KEY,
        number INTEGER,
        title TEXT,
        status TEXT,
        close_note TEXT,
        created_at INTEGER,
        updated_at INTEGER,
        closed_at INTEGER
      );
      CREATE TABLE item_links (
        item_uid TEXT,
        kind TEXT,
        ref TEXT
      );
    `);

    const day = '2026-12-26';
    const { startMs, endMs } = dayRangeMs(day);
    const inDay = startMs + 5000 * 1000;

    db.prepare(
      `INSERT INTO items (uid, number, title, status, close_note, created_at, updated_at, closed_at)
       VALUES ('u1', 145, '默认开启胜率分析并修复暂停栏重叠', 'done', '线上验证通过', ?, ?, ?)`
    ).run(inDay - 1000, inDay, inDay);
    db.prepare(
      `INSERT INTO items (uid, number, title, status, close_note, created_at, updated_at, closed_at)
       VALUES ('u2', 146, '已取消任务', 'cancelled', NULL, ?, ?, ?)`
    ).run(inDay, inDay, inDay);
    db.prepare(`INSERT INTO item_links (item_uid, kind, ref) VALUES ('u1', 'pr', 'poususer/gem-trade#17')`).run();
    db.prepare(`INSERT INTO item_links (item_uid, kind, ref) VALUES ('u1', 'dispatch', 'ctx_abc')`).run();
    db.close();

    const res = orca.scan({ startMs, endMs, config: { dataDir: dir, dbPath } });
    assert.equal(res.status, 'ok');
    assert.equal(res.observations.length, 1);
    assert.equal(res.observations[0].kind, 'orca.item');
    assert.equal(res.observations[0].projectName, 'gem-trade');
    assert.match(res.observations[0].detail, /#145/);
    assert.match(res.observations[0].detail, /gem-trade#17/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('antigravity adapter deduplicates across two DBs, parses nanosecond timestamps, and filters warmup/helper noise', () => {
  const dir = makeTempDir('daytrace-agy-');
  try {
    const db1 = path.join(dir, 'agy1.db');
    const db2 = path.join(dir, 'agy2.db');
    const day = '2026-12-26';
    const { startMs, endMs } = dayRangeMs(day);
    const isoNano = `${new Date(startMs + 6000 * 1000).toISOString().replace('T', ' ').replace('Z', '1234+00:00')}`;
    const projUri = `file:///${path.join(dir, 'video-reader').replace(/\\/g, '/')}`;
    const tempUri = `file:///${path.join(os.tmpdir(), 'orca-quota-warmup-123').replace(/\\/g, '/')}`;

    for (const p of [db1, db2]) {
      const db = new DatabaseSync(p);
      db.exec(`
        CREATE TABLE conversation_summaries (
          conversation_id TEXT PRIMARY KEY,
          title TEXT,
          preview TEXT,
          step_count INTEGER,
          last_modified_time TEXT,
          workspace_uris TEXT,
          status TEXT,
          nesting_depth INTEGER,
          parent_conversation_id TEXT
        );
      `);
      const ins = db.prepare(
        `INSERT INTO conversation_summaries VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      ins.run('c-real', '优化字幕抽帧管线', 'preview', 12, isoNano, JSON.stringify([projUri]), 'IDLE', 0, '');
      ins.run('c-warmup', '', '请用一句话简洁回答', 2, isoNano, JSON.stringify([tempUri]), 'IDLE', 0, '');
      ins.run('c-branch', '', 'Generate a short git branch name that summarizes the coding task', 1, isoNano, JSON.stringify([projUri]), 'IDLE', 0, '');
      ins.run('c-sub', '子任务', 'sub', 3, isoNano, JSON.stringify([projUri]), 'IDLE', 1, 'c-real');
      db.close();
    }

    const res = antigravity.scan({ startMs, endMs, config: { dbPaths: [db1, db2] } });
    assert.equal(res.status, 'ok');
    assert.equal(res.observations.length, 1);
    assert.equal(res.observations[0].label, '优化字幕抽帧管线');
    assert.equal(res.observations[0].projectName, 'video-reader');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('dsh adapter isolates EISDIR/corrupt session entries without crashing scan', () => {
  const dir = makeTempDir('daytrace-dsh-err-');
  try {
    const day = '2026-12-26';
    const { startMs, endMs } = dayRangeMs(day);
    const inDay = startMs + 5000 * 1000;

    // Create a directory where session.v4.jsonl.zstd file is expected (triggers EISDIR if unchecked)
    const badPath = path.join(dir, 'sessions', '--C-bad--', 'session-bad', 'session.v4.jsonl.zstd');
    fs.mkdirSync(badPath, { recursive: true });

    // Also create a valid session alongside it
    const goodDir = path.join(dir, 'sessions', '--C-good--', 'session-good');
    fs.mkdirSync(goodDir, { recursive: true });
    const lines = [
      JSON.stringify({ type: 'session', version: 4, id: 'good', createdAt: inDay - 1000, cwd: path.join(dir, 'good') }),
      JSON.stringify({ type: 'session/title', seq: 1, time: inDay, data: { title: '正常 dsh 会话' } }),
    ].join('\n');
    const zf = path.join(goodDir, 'session.v4.jsonl.zstd');
    fs.writeFileSync(zf, zlib.zstdCompressSync(Buffer.from(lines, 'utf8')));
    const mDate = new Date(inDay + 1000);
    fs.utimesSync(zf, mDate, mDate);

    const res = dsh.scan({ startMs, endMs, config: { dshDir: dir } });
    assert.equal(res.status, 'partial');
    assert.equal(res.gapCode, 'CORRUPT');
    assert.equal(res.observations.length, 1);
    assert.equal(res.observations[0].label, '正常 dsh 会话');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('orca adapter captures bot & direct workspace sessions, folds dispatched workers via orchestration.db, enriches generic titles, and harvests worker CWDs', () => {
  const dir = makeTempDir('daytrace-orca-sessions-');
  try {
    const day = '2026-12-26';
    const { startMs, endMs } = dayRangeMs(day);
    const inDay = startMs + 7200 * 1000;
    const utcTaskTime = new Date(inDay).toISOString().replace('T', ' ').slice(0, 19);

    // 1. Bots metadata
    const botsDir = path.join(dir, '.orca', 'bots');
    fs.mkdirSync(path.join(botsDir, 'bot-3'), { recursive: true });
    fs.mkdirSync(path.join(botsDir, 'bot-6'), { recursive: true });
    fs.writeFileSync(path.join(botsDir, 'bot-3', 'bot.json'), JSON.stringify({ name: '贝蒂' }), 'utf8');
    fs.writeFileSync(path.join(botsDir, 'bot-6', 'bot.json'), JSON.stringify({ name: '洛可可' }), 'utf8');

    // 2. orchestration.db: marks sid-worker as dispatched worker, enriches sid-coord-generic
    const orchDbPath = path.join(dir, 'orchestration.db');
    const odb = new DatabaseSync(orchDbPath);
    odb.exec(`
      CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, assignee_orca_session_id TEXT);
      CREATE TABLE runs (id TEXT PRIMARY KEY, coordinator_orca_session_id TEXT);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, run_id TEXT, task_title TEXT, status TEXT, created_at TEXT);
    `);
    odb.prepare(`INSERT INTO dispatch_contexts VALUES ('ctx1', 'sid-worker')`).run();
    odb.prepare(`INSERT INTO runs VALUES ('run1', 'sid-coord-generic')`).run();
    odb.prepare(`INSERT INTO tasks VALUES ('t1', 'run1', '跨境电商 ERP 架构终审合稿', 'dispatched', ?)`).run(utcTaskTime);
    odb.close();

    // 3. agent-session-domain.db: 1 worker, 1 bot chat with real title, 1 bot chat with generic title + run, 1 housekeeping, 1 direct workspace chat
    const sessionsDbPath = path.join(dir, 'agent-session-domain.db');
    const sdb = new DatabaseSync(sessionsDbPath);
    sdb.exec(`
      CREATE TABLE journal_chat_state (session_id TEXT PRIMARY KEY, workspace_id TEXT, last_activity_at INTEGER);
      CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT);
    `);
    const workerRepo = path.join(dir, 'crossborder-erp');
    const directRepo = path.join(dir, 'video-reader');
    const insState = sdb.prepare(`INSERT INTO journal_chat_state VALUES (?, ?, ?)`);
    const insRec = sdb.prepare(`INSERT INTO agent_session_records VALUES (?, ?)`);

    insState.run('sid-worker', `repo1::${workerRepo}`, inDay);
    insRec.run('sid-worker', JSON.stringify({ provider: 'codex', providerConversationTitle: { title: 'Initialize Orca worker task_1' } }));

    insState.run('sid-bot-real', 'folder:bot6', inDay + 1000);
    insRec.run('sid-bot-real', JSON.stringify({ provider: 'antigravity', launchDirectory: path.join(botsDir, 'bot-6'), providerConversationTitle: { title: 'Discuss automated daily report design' } }));

    insState.run('sid-coord-generic', 'folder:bot3', inDay + 2000);
    insRec.run('sid-coord-generic', JSON.stringify({ provider: 'antigravity', launchDirectory: path.join(botsDir, 'bot-3'), providerConversationTitle: { title: 'Resume inherited active Run and work' } }));

    insState.run('sid-tidy', 'folder:bot6', inDay + 3000);
    insRec.run('sid-tidy', JSON.stringify({ provider: 'antigravity', launchDirectory: path.join(botsDir, 'bot-6'), providerConversationTitle: { title: 'Tidy up MEMORY.md and update memory files' } }));

    insState.run('sid-direct', `repo2::${directRepo}`, inDay + 4000);
    insRec.run('sid-direct', JSON.stringify({ provider: 'antigravity', providerConversationTitle: { title: '优化视频抽帧缓存策略' } }));
    sdb.close();

    const res = orca.scan({
      startMs,
      endMs,
      config: {
        dataDir: dir,
        sessionsDbPath,
        orchestrationDbPath: orchDbPath,
        botsDir,
      },
    });

    assert.equal(res.status, 'ok');
    assert.equal(res.filteredWorkers, 1);
    assert.equal(res.observations.length, 3);
    assert.ok(res.observations.some((o) => o.label === 'Discuss automated daily report design' && o.projectName === 'orca:洛可可'));
    assert.ok(res.observations.some((o) => o.label === '跨境电商 ERP 架构终审合稿' && o.projectName === 'orca:贝蒂'));
    assert.ok(res.observations.some((o) => o.label === '优化视频抽帧缓存策略' && o.projectName === 'video-reader'));
    // Worker workspace CWD is harvested for Git discovery!
    assert.ok(res.discoveredCwds.includes(workerRepo));
    assert.ok(res.discoveredCwds.includes(directRepo));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('git adapter maps child worktree projectRoot and projectAliases back to canonical main repository root', () => {
  const dir = fs.realpathSync.native(makeTempDir('daytrace-git-wt-'));
  try {
    const mainRepo = path.join(dir, 'real-repo');
    const wtDir = path.join(dir, 'worktrees', 'feat-child');
    fs.mkdirSync(mainRepo, { recursive: true });
    execFileSync('git', ['init', '-b', 'main'], { cwd: mainRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Alice'], { cwd: mainRepo, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'alice@local.dev'], { cwd: mainRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(mainRepo, 'a.txt'), 'v1\n', 'utf8');
    execFileSync('git', ['add', 'a.txt'], { cwd: mainRepo, stdio: 'ignore' });
    execFileSync('git', ['-c', 'core.hooksPath=', 'commit', '-m', 'chore(init): 初始提交'], {
      cwd: mainRepo,
      stdio: 'ignore',
    });

    execFileSync('git', ['worktree', 'add', '-b', 'feat/child', wtDir], { cwd: mainRepo, stdio: 'ignore' });
    fs.writeFileSync(path.join(wtDir, 'b.txt'), 'v2\n', 'utf8');
    execFileSync('git', ['add', 'b.txt'], { cwd: wtDir, stdio: 'ignore' });
    execFileSync('git', ['-c', 'core.hooksPath=', 'commit', '-m', 'feat(wt): 子工作区提交'], {
      cwd: wtDir,
      stdio: 'ignore',
    });

    const now = Date.now();
    const today = new Date(now);
    const dayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
    const { startMs, endMs } = dayRangeMs(dayStr);

    const res = gitAdapter.scan({
      startMs,
      endMs,
      config: { autoDiscoverFromAgents: true, includeDirtyStatus: false },
      projectAliases: { [mainRepo]: '公开代号Alpha' },
      discoveredCwds: [wtDir],
      nowMs: now,
    });

    assert.equal(res.status, 'ok');
    assert.ok(res.observations.length >= 2);
    for (const obs of res.observations) {
      assert.equal(obs.projectName, 'real-repo');
      assert.equal(obs.projectRoot, mainRepo);
      assert.equal(obs.projectAlias, '公开代号Alpha');
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('orca adapter enriches historical sessions beyond newest 300 tasks in orchestration.db', () => {
  const dir = makeTempDir('daytrace-orca-hist-');
  try {
    const histDay = '2026-12-10';
    const { startMs, endMs } = dayRangeMs(histDay);
    const inHist = startMs + 3600 * 1000;
    const histUtc = new Date(inHist).toISOString().replace('T', ' ').slice(0, 19);

    const orchDbPath = path.join(dir, 'orchestration.db');
    const odb = new DatabaseSync(orchDbPath);
    odb.exec(`
      CREATE TABLE dispatch_contexts (id TEXT PRIMARY KEY, assignee_orca_session_id TEXT);
      CREATE TABLE runs (id TEXT PRIMARY KEY, coordinator_orca_session_id TEXT);
      CREATE TABLE tasks (id TEXT PRIMARY KEY, run_id TEXT, task_title TEXT, status TEXT, created_at TEXT);
    `);
    odb.prepare(`INSERT INTO runs VALUES ('run-old', 'sid-hist')`).run();
    odb.prepare(`INSERT INTO tasks VALUES ('t-old', 'run-old', '十二月十日历史架构评审', 'completed', ?)`).run(histUtc);

    // Insert 350 newer tasks after histDay to ensure no LIMIT 300 cutoff drops historical tasks
    const insNew = odb.prepare(`INSERT INTO tasks VALUES (?, 'run-old', '较新任务', 'completed', '2026-12-26 09:00:00')`);
    for (let i = 0; i < 350; i++) {
      insNew.run(`t-new-${i}`);
    }
    odb.close();

    const sessionsDbPath = path.join(dir, 'agent-session-domain.db');
    const sdb = new DatabaseSync(sessionsDbPath);
    sdb.exec(`
      CREATE TABLE journal_chat_state (session_id TEXT PRIMARY KEY, workspace_id TEXT, last_activity_at INTEGER);
      CREATE TABLE agent_session_records (session_id TEXT PRIMARY KEY, record_json TEXT);
    `);
    sdb.prepare(`INSERT INTO journal_chat_state VALUES ('sid-hist', 'folder:bot', ?)`).run(inHist);
    sdb
      .prepare(`INSERT INTO agent_session_records VALUES ('sid-hist', ?)`)
      .run(JSON.stringify({ provider: 'antigravity', providerConversationTitle: { title: 'Resume inherited active Run and work' } }));
    sdb.close();

    const res = orca.scan({
      startMs,
      endMs,
      config: { dataDir: dir, sessionsDbPath, orchestrationDbPath: orchDbPath },
    });

    assert.equal(res.status, 'ok');
    assert.equal(res.observations.length, 1);
    assert.equal(res.observations[0].label, '十二月十日历史架构评审');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
