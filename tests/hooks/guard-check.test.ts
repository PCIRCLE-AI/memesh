/**
 * G1 wired end to end on the HOOK side, against spawned real hooks:
 *
 *   - guard-check.js (PreToolUse Bash): an accepted guard fires on a
 *     matching command — fenced warning with the lesson's `[mem:id]`
 *     handle, fire counted in metadata — and stays silent otherwise.
 *   - pre-edit-recall.js (PreToolUse Edit|Write): the same store serves
 *     Edit guards, and the guard half is NOT throttled — the recall
 *     throttle must never mute a warning about a dangerous edit.
 *
 * Contract order matters: every failure path is a silent pass. A guard
 * system that can break the user's Bash tool is worse than no guards.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { spawnSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { pathToFileURL } from 'node:url';

describe('Feature: lesson guards at the PreToolUse hooks', () => {
  let tmpHome: string;
  let dbPath: string;
  let db: any;
  let kg: any;

  beforeEach(async () => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-guard-hook-'));
    dbPath = path.join(tmpHome, 'graph.db');
    process.env.MEMESH_DB_PATH = dbPath;
    const dbMod = await import('../../src/db.js');
    db = dbMod.openDatabase(dbPath);
    const { KnowledgeGraph } = await import('../../src/knowledge-graph.js');
    kg = new KnowledgeGraph(db);
  });

  afterEach(async () => {
    const { closeDatabase } = await import('../../src/db.js');
    try { closeDatabase(); } catch { /* already closed */ }
    delete process.env.MEMESH_DB_PATH;
    fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function seedGuardedLesson(guard: Record<string, unknown>, name = 'guarded-lesson'): number {
    return kg.createEntity(name, 'lesson_learned', {
      observations: ['Error: it happened', 'Fix: do not'],
      tags: ['project:memesh'],
      metadata: { guard },
    });
  }

  function runHook(script: string, input: object, nodeArgs: string[] = []): { stdout: string; stderr: string } {
    const hookPath = path.resolve(`scripts/hooks/${script}`);
    const result = spawnSync('node', [...nodeArgs, hookPath], {
      input: JSON.stringify({ cwd: tmpHome, ...input }),
      env: { ...process.env, MEMESH_DB_PATH: dbPath },
      encoding: 'utf8',
      timeout: 10000,
    });
    if (result.error) throw result.error;
    expect(result.status, `hook exited ${result.status}\nstderr:\n${result.stderr}`).toBe(0);
    return { stdout: result.stdout.trim(), stderr: result.stderr.trim() };
  }

  function preloadSqlite(script: string): string[] {
    const sqlite = pathToFileURL(path.resolve('scripts/hooks/_generated/sqlite.js')).href;
    const loader = path.join(tmpHome, 'sqlite-fixture.mjs');
    fs.writeFileSync(loader, 'import { MemeshDatabase } from ' + JSON.stringify(sqlite)
      + '; const prototype = MemeshDatabase.prototype;\n' + script);
    // Node's --import treats a Windows drive path as an URL scheme. Use the
    // file URL on every platform so the fault fixture reaches the real hook.
    return ['--import', pathToFileURL(loader).href];
  }

  const bashGuard = {
    enabled: true,
    action: 'warn',
    tool: 'Bash',
    pattern: 'git\\s+checkout\\s+--\\s',
    message: 'git checkout -- discards uncommitted work. Commit or stash first.',
    fires: 0,
  };

  it('a multi-target Codex patch keeps one response and both guard fires when recall observations are unreadable', () => {
    const lessonId = seedGuardedLesson({
      ...bashGuard,
      tool: 'Edit',
      pattern: '\\.txt',
      message: 'Keep owned test files unchanged.',
    }, 'owned-patch-warning');
    db.exec('ALTER TABLE observations RENAME TO observations_gone');

    const { stdout, stderr } = runHook('pre-edit-recall.js', {
      tool_name: 'apply_patch',
      tool_input: { command: '*** Begin Patch\n*** Update File: a.txt\n@@\n-old\n+new\n*** Update File: b.txt\n@@\n-old\n+new\n*** End Patch' },
    });
    const output = JSON.parse(stdout);
    expect(output.hookSpecificOutput.hookEventName).toBe('PreToolUse');
    const context = output.hookSpecificOutput.additionalContext;
    expect(context.match(/Keep owned test files unchanged\./g)).toHaveLength(2);
    expect(stderr).toContain('observations');
    const metadata = JSON.parse(db.prepare('SELECT metadata FROM entities WHERE id = ?').get(lessonId).metadata);
    expect(metadata.guard.fires).toBe(2);
    const outcomes = fs.readFileSync(path.join(tmpHome, 'hook-outcomes.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(outcomes.filter((outcome) => outcome.hook === 'pre-edit-recall' && outcome.outcome === 'error')).toHaveLength(2);
  });

  it('a matching Bash command gets the fenced warning with the citation handle, and the fire is counted', () => {
    const lessonId = seedGuardedLesson(bashGuard);

    const { stdout, stderr } = runHook('guard-check.js', {
      tool_name: 'Bash',
      tool_input: { command: 'git checkout -- src/core/' },
    });
    expect(stderr).toBe('');
    const out = JSON.parse(stdout);
    const ctx = out.hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain('discards uncommitted work');
    expect(ctx).toContain(`[mem:${lessonId}]`);
    // Memory content rides the reference fence like every injection path.
    expect(ctx).toContain('background data');

    const meta = JSON.parse(db.prepare('SELECT metadata FROM entities WHERE id = ?').get(lessonId).metadata);
    expect(meta.guard.fires).toBe(1);
    expect(typeof meta.guard.last_fired_at).toBe('string');
  });

  it.each([
    ['pre-edit-recall.js', 'table probe'],
    ['pre-edit-recall.js', 'entity PRAGMA'],
    ['pre-edit-recall.js', 'tags'],
    ['pre-edit-recall.js', 'close'],
    ['guard-check.js', 'close'],
  ] as const)('%s delivers a matched guard when %s fails', (script, fault) => {
    const edit = script === 'pre-edit-recall.js';
    const lessonId = seedGuardedLesson({
      ...bashGuard, tool: edit ? 'Edit' : 'Bash', pattern: 'fixture-input', message: 'fixture guard warning',
    });
    let nodeArgs: string[] = [];
    if (fault === 'tags') {
      db.exec('ALTER TABLE tags RENAME TO tags_gone');
    } else {
      const marker = fault === 'table probe' ? 'FROM sqlite_master' : 'PRAGMA table_info(entities)';
      const patch = fault === 'close'
        ? 'const close = prototype.close; let first = true; prototype.close = function () { close.call(this); if (first) { first = false; throw Error("fixture close"); } };'
        : `const prepare = prototype.prepare; prototype.prepare = function (sql) { if (sql.includes(${JSON.stringify(marker)})) throw Error(${JSON.stringify(`fixture ${fault}`)}); return prepare.call(this, sql); };`;
      nodeArgs = preloadSqlite(patch);
    }
    const payload = edit
      ? { session_id: 'fault-session', tool_name: 'Edit', tool_input: { file_path: 'sample.txt', new_string: 'fixture-input' } }
      : { tool_name: 'Bash', tool_input: { command: 'fixture-input' } };
    const { stdout, stderr } = runHook(script, payload, nodeArgs);
    expect(JSON.parse(stdout).hookSpecificOutput.additionalContext).toContain('fixture guard warning');
    expect(stderr).toContain(fault === 'tags' ? 'no such table: tags' : `fixture ${fault}`);
    const outcomes = fs.readFileSync(path.join(tmpHome, 'hook-outcomes.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
    expect(outcomes.filter(outcome => outcome.outcome === 'error')).toHaveLength(1);
    expect(fs.existsSync(path.join(tmpHome, 'pre-edit-recall'))).toBe(false);
    const metadata = JSON.parse(db.prepare('SELECT metadata FROM entities WHERE id = ?').get(lessonId).metadata);
    expect(metadata.guard.fires).toBe(1);
  });

  it('skips an unsafe stored guard and still delivers the next valid Bash warning', () => {
    const unsafeId = seedGuardedLesson({ ...bashGuard, pattern: '(ticket-[0-9]+)+' }, 'legacy-ticket-guard');
    const validId = seedGuardedLesson(bashGuard);
    const { stdout } = runHook('guard-check.js', {
      tool_name: 'Bash', tool_input: { command: 'git checkout -- sample.txt' },
    });
    expect(JSON.parse(stdout).hookSpecificOutput.additionalContext).toContain(`[mem:${validId}]`);
    const log = fs.readFileSync(path.join(tmpHome, 'hook-outcomes.jsonl'), 'utf8');
    expect(log.trim().split('\n').map(line => JSON.parse(line))).toContainEqual(expect.objectContaining({
      entity: `lesson:${unsafeId}`, outcome: 'error', reason: expect.stringContaining('guard skipped:'),
    }));
    expect(log).not.toContain('sample.txt');
  });

  it('a guard whose stored pattern no longer compiles is recorded as an error outcome naming the lesson, not skipped in silence (#523)', () => {
    const lessonId = seedGuardedLesson({ ...bashGuard, pattern: '***REDACTED***' });
    const { stdout } = runHook('guard-check.js', { tool_name: 'Bash', tool_input: { command: 'git checkout -- .' } });
    expect(stdout).toBe('');
    const lines = fs.readFileSync(path.join(tmpHome, 'hook-outcomes.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const invalid = lines.find((l) => l.outcome === 'error' && l.reason === 'guard skipped: SyntaxError');
    expect(invalid, 'the skipped guard leaves a record').toBeTruthy();
    expect(invalid.entity).toBe(`lesson:${lessonId}`);
  });

  it('an Edit/Write guard whose stored pattern no longer compiles is recorded by pre-edit-recall too (#523)', () => {
    const lessonId = seedGuardedLesson({ ...bashGuard, tool: 'Edit', pattern: '***REDACTED***' });
    runHook('pre-edit-recall.js', { tool_name: 'Edit', tool_input: { file_path: '/repo/src/a.ts', new_string: 'x' } });
    const lines = fs.readFileSync(path.join(tmpHome, 'hook-outcomes.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const invalid = lines.find((l) => l.hook === 'pre-edit-recall' && l.outcome === 'error' && l.reason === 'guard skipped: SyntaxError');
    expect(invalid, 'the skipped guard leaves a record').toBeTruthy();
    expect(invalid.entity).toBe(`lesson:${lessonId}`);
  });

  it('a guard message never carries a credential into the agent context: redacted when stored, and when an old raw one is injected (#523)', () => {
    // Assembled at runtime so no line in the repository looks like a credential.
    const tokenValue = 'MGUARDabc123abc123abc';
    const token = ['token', tokenValue].join('=');
    const stored = seedGuardedLesson({ ...bashGuard, message: `careful with ${token}` }, 'g-stored');
    expect(JSON.parse(db.prepare('SELECT metadata FROM entities WHERE id = ?').get(stored).metadata).guard.message).toBe('careful with ***REDACTED***');
    // A guard written before the write-time redaction, straight into the row.
    const legacy = seedGuardedLesson({ ...bashGuard, message: 'placeholder' }, 'g-legacy');
    db.prepare('UPDATE entities SET metadata = ? WHERE id = ?').run(JSON.stringify({ guard: { ...bashGuard, message: `legacy ${token}` } }), legacy);
    const { stdout } = runHook('guard-check.js', { tool_name: 'Bash', tool_input: { command: 'git checkout -- src/' } });
    const ctx = JSON.parse(stdout).hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain(`[mem:${stored}]`);
    expect(ctx).toContain(`[mem:${legacy}]`);
    expect(ctx).not.toContain(tokenValue);
    expect(ctx).toContain('***REDACTED***');
  });

  it('a guard message has its home-directory path replaced with ~ when it is injected, like every other memory line (#464)', () => {
    const home = os.homedir();
    const id = seedGuardedLesson({ ...bashGuard, message: `read ${home}/runbook.md first` }, 'g-home');
    const { stdout } = runHook('guard-check.js', { tool_name: 'Bash', tool_input: { command: 'git checkout -- src/' } });
    const ctx = JSON.parse(stdout).hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain(`[mem:${id}]`);
    expect(ctx).toContain('read ~/runbook.md first');
    expect(ctx).not.toContain(`${home}/`);
  });

  it('a non-matching command, a disabled guard, and a wrong-tool guard are all silence', () => {
    seedGuardedLesson(bashGuard, 'g-armed');
    seedGuardedLesson({ ...bashGuard, enabled: false, pattern: 'rm\\s+-rf\\s' }, 'g-disabled');
    seedGuardedLesson({ ...bashGuard, tool: 'Edit', pattern: 'checkout' }, 'g-edit-only');

    expect(runHook('guard-check.js', { tool_name: 'Bash', tool_input: { command: 'git status' } }).stdout).toBe('');
    expect(runHook('guard-check.js', { tool_name: 'Bash', tool_input: { command: 'rm -rf /tmp/x' } }).stdout).toBe('');
    // 'checkout' appears in the command, but that guard is Edit-scoped.
    expect(runHook('guard-check.js', { tool_name: 'Bash', tool_input: { command: 'echo checkout' } }).stdout).toBe('');
  });

  // #560: an unreadable guard store used to be recorded as "no active guard
  // matched", so every guard stopped and the record looked like a command no
  // guard applies to. It is now an error, said on stderr.
  it('#560 a guard store it cannot read is an error with a stderr line, not "no guard matched"', async () => {
    seedGuardedLesson(bashGuard);
    const { closeDatabase } = await import('../../src/db.js');
    closeDatabase();
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(dbPath + suffix, { force: true });
    fs.writeFileSync(dbPath, 'this is not a sqlite database, '.repeat(200));

    const { stdout, stderr } = runHook('guard-check.js', { tool_name: 'Bash', tool_input: { command: 'git checkout -- src/a.ts' } });
    expect(stdout).toBe('');
    expect(stderr).toContain('[memesh guard-check] guards could not be read');
    const lines = fs.readFileSync(path.join(tmpHome, 'hook-outcomes.jsonl'), 'utf8').trim().split('\n');
    const last = JSON.parse(lines[lines.length - 1]);
    expect(last).toMatchObject({ hook: 'guard-check', outcome: 'error' });
    expect(last.reason).toMatch(/^guards unreadable: /);
  });

  it('no database, no command, garbage input — all silent passes', async () => {
    expect(runHook('guard-check.js', { tool_name: 'Bash', tool_input: {} }).stdout).toBe('');
    // Close our own handle before deleting: Windows locks open files, so
    // rmSync on a database this test still holds open throws EBUSY there
    // (and only there — Linux/macOS happily unlink open files).
    const { closeDatabase } = await import('../../src/db.js');
    try { closeDatabase(); } catch { /* already closed */ }
    fs.rmSync(dbPath, { force: true });
    expect(runHook('guard-check.js', { tool_name: 'Bash', tool_input: { command: 'git checkout -- x' } }).stdout).toBe('');
  });

  it('an Edit guard still fires when the recall half cannot read observations, and the run is recorded as an error', () => {
    // The guard is evaluated before recall and is the more important half:
    // a fault while looking up memories must not take the warning with it,
    // and must not be recorded as a healthy run either.
    seedGuardedLesson({
      ...bashGuard,
      tool: 'Edit',
      pattern: 'password\\s*=\\s*["\']',
    }, 'no-hardcoded-secrets');
    db.exec('ALTER TABLE observations RENAME TO observations_gone');

    const { stdout, stderr } = runHook('pre-edit-recall.js', {
      tool_name: 'Edit',
      tool_input: { file_path: '/repo/src/config.ts', new_string: 'const password = "hunter2"' },
    });
    expect(JSON.parse(stdout).hookSpecificOutput.additionalContext).toContain('A guard you accepted');
    expect(stderr).toContain('observations');

    const lines = fs.readFileSync(path.join(tmpHome, 'hook-outcomes.jsonl'), 'utf8').trim().split('\n');
    const last = JSON.parse(lines[lines.length - 1]);
    expect(last.hook).toBe('pre-edit-recall');
    expect(last.outcome).toBe('error');
  });

  // A kill limit, not an expectation: a counter that fell back to the
  // database's 30 s default is stopped here (and fails on `signal`) instead of
  // holding the suite for 30 s.
  const LOCKED_RUN_TIMEOUT_MS = 12000;

  // Runs `script` once with nothing contending (proof the hook itself works),
  // then again while a second connection holds the write lock, and returns the
  // locked run. `input` gets a distinct tag per run because pre-edit-recall
  // throttles a repeated file within one session.
  function runUnderHeldLock(script: string, input: (tag: string) => object) {
    const run = (tag: string) => spawnSync('node', [path.resolve('scripts/hooks', script)], {
      input: JSON.stringify({ cwd: tmpHome, ...input(tag) }),
      env: { ...process.env, MEMESH_DB_PATH: dbPath },
      encoding: 'utf8',
      timeout: LOCKED_RUN_TIMEOUT_MS,
    });

    const unlocked = run('unlocked');
    expect(unlocked.status, `the unlocked reference run failed\nstderr:\n${unlocked.stderr}`).toBe(0);
    db.exec('BEGIN IMMEDIATE');
    try {
      return run('locked');
    } finally {
      db.exec('ROLLBACK');
    }
  }

  // A lock that stays held must not stop the guard warning: the hook finishes,
  // prints it, and says on stderr that the fire was not counted.
  //
  // How LONG the counter waits is deliberately not measured here. Against a
  // designed wait of 200 ms, the whole test (both hook runs) took 0.7 to 1.0 s
  // on green runs on hosted CI runners, and on one failing macOS run the locked
  // hook took 1.1 s longer than the unlocked one (two tests: 1130 and 1064 ms),
  // so a bound near a second fails at random and no tighter one can hold. The
  // wait is pinned on what sets it instead (the two tests after the hook tests
  // below); a counter that fell back to the database's own 30 s wait is still
  // stopped by LOCKED_RUN_TIMEOUT_MS above and fails on `signal`.
  function expectWarningDeliveredUnderHeldLock(run: ReturnType<typeof runUnderHeldLock>) {
    expect(run.signal, 'the hook was killed at the timeout instead of finishing').toBeNull();
    expect(run.status).toBe(0);
    expect(run.stdout).toContain('A guard you accepted');
    expect(run.stderr).toContain('[memesh guard-fires] not counted');
  }

  it.each([
    ['a healthy database', false],
    ['observations unreadable', true],
  ])('a held write lock does not stop the Edit guard warning: the hook finishes and reports the fire as not counted (%s)', (_label, breakObservations) => {
    seedGuardedLesson({
      ...bashGuard,
      tool: 'Edit',
      pattern: 'password\\s*=\\s*["\']',
    }, 'no-hardcoded-secrets');
    if (breakObservations) db.exec('ALTER TABLE observations RENAME TO observations_gone');

    const run = runUnderHeldLock('pre-edit-recall.js', (tag) => ({
      tool_name: 'Edit',
      tool_input: { file_path: `/repo/src/config-${tag}.ts`, new_string: 'const password = "hunter2"' },
    }));
    expectWarningDeliveredUnderHeldLock(run);
  }, 20000);

  it('a held write lock does not stop the Bash guard warning either: the hook finishes and reports the fire as not counted', () => {
    seedGuardedLesson(bashGuard);

    const run = runUnderHeldLock('guard-check.js', () => ({
      tool_name: 'Bash',
      tool_input: { command: 'git checkout -- src/app.ts' },
    }));
    expectWarningDeliveredUnderHeldLock(run);
    const lines = fs.readFileSync(path.join(tmpHome, 'hook-outcomes.jsonl'), 'utf8').trim().split('\n');
    expect(JSON.parse(lines[lines.length - 1]).outcome).toBe('notified');
  }, 20000);

  it.each([
    ['pre-edit-recall.js', 'Edit', { file_path: 'sample.txt', new_string: 'fixture-input' }],
    ['guard-check.js', 'Bash', { command: 'fixture-input' }],
  ] as const)('%s attempts only the short-budget counter write when a guard fires under contention', async (script, tool, toolInput) => {
    const { GUARD_COUNTER_WAIT_MS } = await import('../../scripts/hooks/_shared.js');
    seedGuardedLesson({ ...bashGuard, tool, pattern: 'fixture-input', message: 'fixture guard warning' });
    const trace = path.join(tmpHome, 'write-budgets.jsonl');
    const nodeArgs = preloadSqlite(`
      import { appendFileSync } from 'node:fs';
      const writeSql = /^\\s*(?:UPDATE|INSERT|DELETE|REPLACE|BEGIN\\s+IMMEDIATE)\\b/i;
      const prepare = prototype.prepare;
      const exec = prototype.exec;
      function traceWrite(db) {
        const { timeout } = prepare.call(db, 'PRAGMA busy_timeout').get();
        appendFileSync(${JSON.stringify(trace)}, JSON.stringify(timeout) + '\\n');
      }
      prototype.exec = function (sql) {
        if (writeSql.test(sql)) traceWrite(this);
        return exec.call(this, sql);
      };
      prototype.prepare = function (sql) {
        const statement = prepare.call(this, sql);
        if (writeSql.test(sql)) {
          const run = statement.run;
          statement.run = (...args) => { traceWrite(this); return run.apply(statement, args); };
        }
        return statement;
      };
    `);

    db.exec('BEGIN IMMEDIATE');
    try {
      const { stdout, stderr } = runHook(script, { tool_name: tool, tool_input: toolInput }, nodeArgs);
      expect(JSON.parse(stdout).hookSpecificOutput.additionalContext).toContain('fixture guard warning');
      expect(stderr).toContain('[memesh guard-fires] not counted');
      expect(fs.readFileSync(trace, 'utf8').trim().split('\n').map(Number)).toEqual([GUARD_COUNTER_WAIT_MS]);
    } finally {
      db.exec('ROLLBACK');
    }
  }, 20000);

  // What the removed timing bound stood for, on the settings instead of the
  // clock: the counter waits a fraction of what a read or a capture write waits
  // (`HOOK_BUSY_TIMEOUT_MS`) and under half a second, and the connection
  // `recordGuardFires` opens ends up with that wait as its `busy_timeout` — not
  // the database's own 30 s default and not the general one.
  it('the fire counter waits a fraction of the general hook wait, and under half a second', async () => {
    const { GUARD_COUNTER_WAIT_MS, HOOK_BUSY_TIMEOUT_MS } = await import('../../scripts/hooks/_shared.js');
    expect(GUARD_COUNTER_WAIT_MS).toBeGreaterThan(0);
    expect(GUARD_COUNTER_WAIT_MS).toBeLessThanOrEqual(HOOK_BUSY_TIMEOUT_MS / 4);
    // The ratio alone lets both constants be raised together (200 and 2000
    // become 2000 and 8000) and still pass, with the counter waiting 2 s.
    expect(GUARD_COUNTER_WAIT_MS).toBeLessThanOrEqual(500);
  });

  it('the connection recordGuardFires opens ends up with the counter\'s short wait', async () => {
    const { recordGuardFires, GUARD_COUNTER_WAIT_MS } = await import('../../scripts/hooks/_shared.js');
    const { MemeshDatabase } = await import('../../scripts/hooks/_generated/sqlite.js');
    // The value is read back off the connection after every busy_timeout pragma,
    // not taken from the statement that was passed: the constructor sets the
    // database's own 30 s wait first, and the last value read back is the one the
    // connection keeps. (`recordGuardFires` returns before opening anything when
    // it is given no lesson, so it gets one.)
    const original = MemeshDatabase.prototype.pragma;
    const effective: number[] = [];
    const spy = vi.spyOn(MemeshDatabase.prototype, 'pragma').mockImplementation(function (this: any, statement: string) {
      original.call(this, statement);
      if (String(statement).startsWith('busy_timeout')) {
        effective.push((this.prepare('PRAGMA busy_timeout').get() as { timeout: number }).timeout);
      }
    });
    try {
      recordGuardFires(dbPath, [1]);
      expect(effective.length, 'recordGuardFires set no busy_timeout on the connection it opened').toBeGreaterThan(0);
      expect(effective.at(-1), 'the fire counter must not wait as long as a read or a capture write').toBe(GUARD_COUNTER_WAIT_MS);
    } finally {
      spy.mockRestore();
    }
  });

  // POSIX only: there a pipe write is asynchronous, so whatever does not fit
  // the pipe is written after the handler returns — the hook must let the
  // event loop drain it instead of exiting on the spot.
  // (On Windows Node makes a piped stdout synchronous, so the case cannot
  // arise, and there is no `bash` to build the slow reader with.)
  it.skipIf(process.platform === 'win32').each([
    ['pre-edit-recall.js', 'Edit', { file_path: '/repo/src/config.ts', new_string: 'fixture-input' }],
    ['guard-check.js', 'Bash', { command: 'fixture-input' }],
  ] as const)('%s sends a complete large warning through a slow pipe under a held write lock', (script, tool, toolInput) => {
    for (let i = 0; i < 400; i++) {
      seedGuardedLesson({
        ...bashGuard,
        tool,
        pattern: 'fixture-input',
        message: `guard ${i}: ${'never hardcode a credential in source. '.repeat(15)}`,
      }, `bulk-guard-${i}`);
    }
    const payload = path.join(tmpHome, 'payload.json');
    fs.writeFileSync(payload, JSON.stringify({
      cwd: tmpHome,
      tool_name: tool,
      tool_input: toolInput,
    }));

    // A real OS pipe whose reader does nothing for 3.5 s, so the output sits
    // in the hook's pending write for that long. `pipefail` carries the hook's
    // own exit status.
    db.exec('BEGIN IMMEDIATE');
    let result;
    try {
      result = spawnSync('bash', ['-c', 'set -o pipefail; node "$HOOK" < "$PAYLOAD" | (sleep 3.5; cat)'], {
        env: { ...process.env, MEMESH_DB_PATH: dbPath, HOOK: path.resolve('scripts/hooks', script), PAYLOAD: payload },
        encoding: 'utf8',
        timeout: 12000,
        maxBuffer: 16 * 1024 * 1024,
      });
    } finally {
      db.exec('ROLLBACK');
    }

    expect(result.signal, `killed instead of finishing; stderr: ${result.stderr.slice(0, 300)}`).toBeNull();
    expect(result.status).toBe(0);
    expect(result.stdout.length).toBeGreaterThan(200_000);
    const context = JSON.parse(result.stdout).hookSpecificOutput.additionalContext as string;
    expect(context).toContain('guard 0:');
    expect(context).toContain('guard 399:');
    expect(result.stderr).toContain('[memesh guard-fires] not counted');
  }, 30000);

  it('an Edit guard fires from pre-edit-recall against path plus incoming content — even when the recall throttle would skip the file', () => {
    const lessonId = seedGuardedLesson({
      ...bashGuard,
      tool: 'Edit',
      pattern: 'password\\s*=\\s*["\']',
    }, 'no-hardcoded-secrets');

    const input = {
      tool_name: 'Edit',
      tool_input: { file_path: '/repo/src/config.ts', new_string: 'const password = "hunter2"' },
    };

    const first = runHook('pre-edit-recall.js', input);
    expect(first.stdout).not.toBe('');
    expect(JSON.parse(first.stdout).hookSpecificOutput.additionalContext).toContain(`[mem:${lessonId}]`);

    // Second edit of the SAME file: the recall half is throttled now, but
    // the dangerous content must still warn — a throttle that mutes guards
    // would train exactly one repetition of every mistake.
    const second = runHook('pre-edit-recall.js', input);
    expect(second.stdout).not.toBe('');
    expect(JSON.parse(second.stdout).hookSpecificOutput.additionalContext).toContain(`[mem:${lessonId}]`);

    const meta = JSON.parse(db.prepare('SELECT metadata FROM entities WHERE id = ?').get(lessonId).metadata);
    expect(meta.guard.fires).toBe(2);
  });

  it('a safe edit stays guard-silent (recall may still speak, guards must not)', () => {
    seedGuardedLesson({ ...bashGuard, tool: 'Edit', pattern: 'password\\s*=\\s*["\']' }, 'no-hardcoded-secrets');
    const { stdout } = runHook('pre-edit-recall.js', {
      tool_name: 'Edit',
      tool_input: { file_path: '/repo/src/other.ts', new_string: 'const user = readEnv()' },
    });
    if (stdout !== '') {
      expect(JSON.parse(stdout).hookSpecificOutput.additionalContext).not.toContain('A guard you accepted');
    }
  });
});
