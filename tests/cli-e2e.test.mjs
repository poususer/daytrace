import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const CLI_PATH = path.resolve('scripts/daytrace.mjs');

function runCli(args, env) {
  return execFileSync(process.execPath, [CLI_PATH, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('full CLI journey: init -> note -> today -> confirm -> correct -> report(text/pack) -> find -> export', () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'daytrace-cli-home-'));
  const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'daytrace-cli-repo-'));

  try {
    // Prepare real Git repo with 1 commit today
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'tester@local.dev'], { cwd: repoDir, stdio: 'ignore' });
    fs.writeFileSync(path.join(repoDir, 'index.js'), 'console.log(1);\n', 'utf8');
    execFileSync('git', ['add', 'index.js'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['-c', 'core.hooksPath=', 'commit', '-m', 'feat(report): 新增微信离线模板'], {
      cwd: repoDir,
      stdio: 'ignore',
    });

    const env = { DAYTRACE_HOME: tempHome };

    // 1. init book with repo
    const initOut = JSON.parse(runCli(['init', '--book', 'work', '--repo', repoDir, '--json'], env));
    assert.equal(initOut.bookId, 'work');

    // Disable external host adapters in config so test stays 100% isolated from developer machine
    const cfgPath = path.join(initOut.bookDir, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfg.adapters.orca.enabled = false;
    cfg.adapters.codex.enabled = false;
    cfg.adapters.workbuddy.enabled = false;
    cfg.adapters.antigravity.enabled = false;
    cfg.adapters.dsh.enabled = false;
    cfg.adapters['claude-code'].enabled = false;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

    // 2. today scans git commit
    const todayView = JSON.parse(runCli(['today', '--json'], env));
    const projectKeys = Object.keys(todayView.candidatesByProject);
    assert.equal(projectKeys.length, 1);
    const gitCandidate = todayView.candidatesByProject[projectKeys[0]][0];
    assert.match(gitCandidate.label, /新增微信离线模板/);

    // 3. confirm candidate
    const conf = JSON.parse(
      runCli(['confirm', gitCandidate.id, '--qualifier', '本地单测已过', '--json'], env)
    );
    assert.ok(conf.factId);

    // 4. add offline meeting note
    const noteRes = JSON.parse(
      runCli(
        [
          'note',
          '与产品对齐下周发布节奏，确定周二灰度',
          '--project',
          'release',
          '--stage',
          'decided',
          '--reportable',
          '--json',
        ],
        env
      )
    );
    assert.ok(noteRes.factId);

    // 5. offline wechat report
    const wechatText = runCli(['report', '--period', 'day', '--audience', 'wechat'], env);
    assert.match(wechatText, /新增微信离线模板/);
    assert.match(wechatText, /与产品对齐下周发布节奏/);

    // 6. sanitized model pack
    const pack = JSON.parse(
      runCli(['report', '--period', 'day', '--audience', 'feishu', '--format', 'pack'], env)
    );
    assert.equal(pack.facts.length, 2);
    assert.equal(JSON.stringify(pack).includes(repoDir), false);

    // 7. find decision
    const found = JSON.parse(runCli(['find', '灰度', '--json'], env));
    assert.equal(found.count, 1);

    // 8. export markdown
    const mdOut = path.join(tempHome, 'archive.md');
    runCli(['export', '--period', 'month', '--out', mdOut], env);
    const mdContent = fs.readFileSync(mdOut, 'utf8');
    assert.match(mdContent, /新增微信离线模板/);
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true });
    fs.rmSync(repoDir, { recursive: true, force: true });
  }
});

test('CLI supports context set/list/revoke, today --view shareable, reader handoff, pack v2, and rejects personal+pack', () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'daytrace-cli-ctx-'));
  try {
    const env = { DAYTRACE_HOME: tempHome };
    const initOut = JSON.parse(runCli(['init', '--book', 'work', '--json'], env));
    const cfgPath = path.join(initOut.bookDir, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    for (const k of Object.keys(cfg.adapters)) cfg.adapters[k].enabled = false;
    cfg.git.enabled = false;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

    runCli(
      [
        'note',
        '重启服务后对局状态可自动恢复',
        '--project',
        'gem-trade',
        '--day',
        '2026-12-26',
        '--stage',
        'verified',
        '--qualifier',
        '已线上验收',
        '--reportable',
      ],
      env
    );

    const ctxSet = JSON.parse(
      runCli(['context', 'set', 'gem-trade', '--phrase', '对局游戏《璀璨宝石》', '--from', '2026-12-26', '--json'], env)
    );
    assert.equal(ctxSet.phrase, '对局游戏《璀璨宝石》');

    const handoffText = runCli(
      ['report', '--period', 'day', '--day', '2026-12-26', '--audience', 'feishu', '--reader', 'handoff'],
      env
    );
    assert.match(handoffText, /已验证｜对局游戏《璀璨宝石》/);

    const shareable = JSON.parse(runCli(['today', '--day', '2026-12-26', '--view', 'shareable', '--json'], env));
    assert.equal(shareable.pack.v, 2);
    assert.equal(shareable.pack.projects[0].subject, '对局游戏《璀璨宝石》');

    assert.throws(() =>
      runCli(['report', '--period', 'day', '--day', '2026-12-26', '--audience', 'personal', '--format', 'pack'], env)
    );

    const revoked = JSON.parse(runCli(['context', 'revoke', 'gem-trade', '--json'], env));
    assert.equal(revoked.revokedCount, 1);
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});

test('CLI supports mark-sent / --list / --undo, report --mark-sent, and rejects bare --pack-version', () => {
  const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'daytrace-cli-chk-'));
  try {
    const env = { DAYTRACE_HOME: tempHome };
    const initOut = JSON.parse(runCli(['init', '--book', 'work', '--json'], env));
    const cfgPath = path.join(initOut.bookDir, 'config.json');
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    for (const k of Object.keys(cfg.adapters)) cfg.adapters[k].enabled = false;
    cfg.git.enabled = false;
    fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2), 'utf8');

    const chk = JSON.parse(runCli(['mark-sent', '--note', '飞书已交', '--json'], env));
    assert.ok(chk.checkpointId);

    const listed = JSON.parse(runCli(['mark-sent', '--list', '--json'], env));
    assert.equal(listed.checkpoints.length, 1);
    assert.equal(listed.checkpoints[0].note, '飞书已交');

    const undone = JSON.parse(runCli(['mark-sent', '--undo', '--json'], env));
    assert.equal(undone.undone, true);

    // Exercise report --mark-sent end-to-end
    runCli(['note', '完成零配置水位线联调', '--project', 'daytrace', '--stage', 'verified', '--reportable'], env);
    const repSent = JSON.parse(runCli(['report', '--period', 'day', '--audience', 'wechat', '--mark-sent', '--json'], env));
    assert.ok(repSent.checkpointId);
    assert.equal(JSON.parse(runCli(['mark-sent', '--list', '--json'], env)).checkpoints.length, 1);

    // Bare --pack-version without value must fail closed
    assert.throws(() =>
      runCli(['report', '--period', 'day', '--audience', 'wechat', '--format', 'pack', '--pack-version'], env)
    );
  } finally {
    fs.rmSync(tempHome, { recursive: true, force: true });
  }
});
