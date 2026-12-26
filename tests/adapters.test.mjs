import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import zlib from 'node:zlib';
import * as claudeCode from '../src/adapters/claude-code.mjs';
import * as codex from '../src/adapters/codex.mjs';
import * as dsh from '../src/adapters/dsh.mjs';
import * as gitAdapter from '../src/adapters/git.mjs';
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
