#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  addNote,
  buildCompanyBrief,
  composeCompanyReport,
  importTemplateFile,
  initBook,
  setSystemMode,
} from '../src/core/service.mjs';

function parseArgs(argv) {
  const positionals = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const t = argv[i];
    if (!t.startsWith('--')) {
      positionals.push(t);
      continue;
    }
    const key = t.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith('--')) {
      flags[key] = next;
      i++;
    } else {
      flags[key] = true;
    }
  }
  return { positionals, flags };
}

function loadSuite(suiteName) {
  const filePath = path.resolve('evals', `${suiteName}.json`);
  if (!fs.existsSync(filePath)) {
    throw new Error(`Eval suite not found: ${filePath}`);
  }
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function runCheck(suiteName) {
  const suite = loadSuite(suiteName);
  const failures = [];
  let passed = 0;

  for (const c of suite.cases) {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), `daytrace-eval-${c.id}-`));
    try {
      const bookId = c.bookId || 'work';
      initBook({ bookId, dataRoot: tmpRoot });

      if (c.safeMode) {
        setSystemMode({ mode: 'safe', dataRoot: tmpRoot });
      }

      let templateId = null;
      if (c.customTemplate) {
        const tplPath = path.join(tmpRoot, `${c.customTemplate.id}.json`);
        fs.writeFileSync(tplPath, JSON.stringify(c.customTemplate, null, 2), 'utf8');
        const imported = importTemplateFile(tplPath, tmpRoot);
        templateId = imported.id;
      }

      for (const f of c.facts || []) {
        addNote({
          bookId,
          dataRoot: tmpRoot,
          day: f.day,
          project: f.project,
          stage: f.stage || 'note',
          visibility: f.visibility || 'private',
          summary: f.summary,
          qualifier: f.qualifier || null,
          nextStep: f.nextStep || null,
          accept: Boolean(f.accept),
          acceptScope: f.scope || null,
          acceptVersion: f.version || null,
          acceptEnvironment: f.environment || null,
        });
      }

      let eventsFile = null;
      if (Array.isArray(c.events)) {
        eventsFile = path.join(tmpRoot, 'events.jsonl');
        fs.writeFileSync(eventsFile, c.events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
      }

      const fixedNow = new Date(`${c.day}T20:00:00+08:00`).getTime();
      const opts = {
        bookId,
        dataRoot: tmpRoot,
        period: c.period || 'day',
        anchorDay: c.day,
        audience: c.audience || 'wechat',
        reader: c.reader || 'general',
        templateId,
        sources: [],
        eventsFile,
        nowMs: fixedNow,
      };

      if (c.kind === 'denied') {
        let threwCode = null;
        try {
          buildCompanyBrief(opts);
        } catch (err) {
          threwCode = err.code || err.message;
        }
        if (threwCode !== c.expectedErrorCode) {
          failures.push({ id: c.id, reason: `Expected error ${c.expectedErrorCode}, got ${threwCode}` });
          continue;
        }
        passed++;
        continue;
      }

      const brief = buildCompanyBrief(opts);
      const briefStr = JSON.stringify(brief);
      let caseFailed = false;
      const fail = (reason) => {
        caseFailed = true;
        failures.push({ id: c.id, reason });
      };

      for (const forbidden of c.mustNotContainInBrief || []) {
        if (briefStr.includes(forbidden)) {
          fail(`Brief leaked forbidden string "${forbidden}"`);
        }
      }

      if (c.kind === 'empty') {
        const composed = composeCompanyReport({
          ...opts,
          proposal: { v: 1, asOf: brief.asOf, digest: brief.digest, items: [] },
        });
        if (composed.status !== 'approved') {
          fail(`Empty case expected approved, got ${composed.status}`);
        } else {
          for (const req of c.mustContain || []) {
            if (!composed.body.includes(req)) {
              fail(`Empty body missing "${req}"`);
            }
          }
        }
        if (!caseFailed) passed++;
        continue;
      }

      if (c.badProposalItem) {
        const badRes = composeCompanyReport({
          ...opts,
          proposal: { v: 1, asOf: brief.asOf, digest: brief.digest, items: [c.badProposalItem] },
        });
        if (badRes.status !== 'rejected') {
          fail('Bad proposal was unexpectedly approved');
        } else {
          const codes = new Set(badRes.issues.map((i) => i.code));
          for (const expectedCode of c.expectedBadCodes || []) {
            if (!codes.has(expectedCode)) {
              fail(`Expected rejection code ${expectedCode}, got ${[...codes].join(',')}`);
            }
          }
        }
      }

      const goodItems = c.goodProposalItems || (c.goodProposalItem ? [c.goodProposalItem] : []);
      const goodRes = composeCompanyReport({
        ...opts,
        proposal: { v: 1, asOf: brief.asOf, digest: brief.digest, items: goodItems },
      });
      if (goodRes.status !== 'approved') {
        fail(`Good proposal rejected: ${JSON.stringify(goodRes.issues)}`);
      } else {
        for (const req of c.mustContain || []) {
          if (!goodRes.body.includes(req)) {
            fail(`Approved body missing "${req}": ${goodRes.body}`);
          }
        }
        for (const forbidden of c.mustNotContain || []) {
          if (goodRes.body.includes(forbidden)) {
            fail(`Approved body contained forbidden "${forbidden}"`);
          }
        }
      }
      if (!caseFailed) passed++;
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  return { suite: suite.suite, total: suite.cases.length, passed, failed: failures.length, failures };
}

function runPlan({ suiteName, baseline = 'HEAD', repeat = 3, outDir = '.eval-run' }) {
  const suite = loadSuite(suiteName);
  const absOut = path.resolve(outDir);
  fs.mkdirSync(absOut, { recursive: true });
  const tasks = [];
  for (const c of suite.cases) {
    for (let r = 1; r <= repeat; r++) {
      tasks.push({ caseId: c.id, name: c.name, arm: 'baseline', baseline, repeat: r, status: 'pending' });
      tasks.push({ caseId: c.id, name: c.name, arm: 'candidate', baseline, repeat: r, status: 'pending' });
    }
  }
  const manifest = {
    v: 1,
    suite: suite.suite,
    baseline,
    repeat,
    createdAt: new Date().toISOString(),
    tasks,
  };
  fs.writeFileSync(path.join(absOut, 'plan.json'), JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  return { outDir: absOut, totalRuns: tasks.length };
}

function runBlind(runDir) {
  const absDir = path.resolve(runDir);
  const planPath = path.join(absDir, 'plan.json');
  if (!fs.existsSync(planPath)) throw new Error(`Missing plan.json in ${absDir}`);
  const plan = JSON.parse(fs.readFileSync(planPath, 'utf8'));
  const pairs = [];
  const keyMap = [];
  const grouped = new Map();
  for (const t of plan.tasks) {
    const k = `${t.caseId}#${t.repeat}`;
    if (!grouped.has(k)) grouped.set(k, {});
    grouped.get(k)[t.arm] = t;
  }
  for (const [pairKey, arms] of grouped.entries()) {
    const flip = crypto.randomInt(0, 2) === 1;
    const leftArm = flip ? 'candidate' : 'baseline';
    const rightArm = flip ? 'baseline' : 'candidate';
    pairs.push({
      pairId: pairKey,
      left: { status: arms[leftArm]?.status || 'pending', output: arms[leftArm]?.output || null },
      right: { status: arms[rightArm]?.status || 'pending', output: arms[rightArm]?.output || null },
      winner: null,
      notes: '',
    });
    keyMap.push({ pairId: pairKey, leftArm, rightArm });
  }
  fs.writeFileSync(path.join(absDir, 'blind-review.json'), JSON.stringify({ v: 1, pairs }, null, 2) + '\n', 'utf8');
  fs.writeFileSync(path.join(absDir, 'blind-key.json'), JSON.stringify({ v: 1, keyMap }, null, 2) + '\n', 'utf8');
  return { pairs: pairs.length };
}

function runTriggers(filePath = path.resolve('evals', 'trigger-evals.json')) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Trigger eval file not found: ${filePath}`);
  }
  const items = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  if (!Array.isArray(items) || items.length < 10) {
    throw new Error('Trigger eval set must be an array with at least 10 queries.');
  }
  const seen = new Set();
  const failures = [];
  let positives = 0;
  let negatives = 0;
  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const q = String(it?.query || '').trim();
    if (q.length < 10) {
      failures.push({ index: i, id: it?.id || i, reason: 'Query is too short/abstract (<10 chars).' });
    }
    if (seen.has(q)) {
      failures.push({ index: i, id: it?.id || i, reason: 'Duplicate trigger query.' });
    }
    seen.add(q);
    if (typeof it?.should_trigger !== 'boolean') {
      failures.push({ index: i, id: it?.id || i, reason: 'Missing boolean should_trigger field.' });
    } else if (it.should_trigger) {
      positives++;
    } else {
      negatives++;
    }
  }
  if (positives < 8 || negatives < 8) {
    failures.push({ index: -1, id: 'balance', reason: `Expected >=8 positive and >=8 negative queries, got +${positives}/-${negatives}.` });
  }
  return {
    file: path.relative(process.cwd(), filePath).replace(/\\/g, '/'),
    total: items.length,
    positives,
    negatives,
    passed: failures.length === 0,
    failures,
  };
}

function main() {
  const { positionals, flags } = parseArgs(process.argv.slice(2));
  const cmd = positionals[0] || 'check';
  const suiteName = flags.suite ? String(flags.suite) : 'dual-v1';

  if (cmd === 'check') {
    const res = runCheck(suiteName);
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    if (res.failed > 0) process.exitCode = 1;
    return;
  }
  if (cmd === 'triggers') {
    const res = runTriggers(flags.file ? path.resolve(String(flags.file)) : undefined);
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    if (!res.passed) process.exitCode = 1;
    return;
  }
  if (cmd === 'plan') {
    const res = runPlan({
      suiteName,
      baseline: flags.baseline ? String(flags.baseline) : 'HEAD',
      repeat: flags.repeat ? Number(flags.repeat) : 3,
      outDir: flags.out ? String(flags.out) : '.eval-run',
    });
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    return;
  }
  if (cmd === 'blind') {
    const res = runBlind(flags.run ? String(flags.run) : '.eval-run');
    process.stdout.write(JSON.stringify(res, null, 2) + '\n');
    return;
  }
  throw new Error(`Unknown bench command "${cmd}". Expected check | triggers | plan | blind.`);
}

main();
