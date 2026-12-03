import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { mkdirSync, writeFileSync } from 'node:fs';
import { build } from 'esbuild';
import { describe, it, expect } from 'vitest';
import { getDatabase } from '../../src/db.js';
import { forget, learn, remember } from '../../src/core/operations.js';
import { computePatterns } from '../../src/core/patterns.js';
import { ingestNoteDirectory } from '../../src/core/note-ingest.js';
import { handleTool } from '../../src/transports/mcp/handlers.js';
import { compressWeeklyNoise } from '../../src/core/lifecycle.js';
import { useTestDatabase } from '../helpers/db-fixture.js';

const fixture = useTestDatabase('memesh-patterns-');

describe('computePatterns', () => {
  it('exposes a project folder decision only to the workspace that can recall it', async () => {
    const notes = path.join(fixture.tmpDir, 'notes');
    mkdirSync(notes);
    const title = 'Synthetic violet rehearsal';
    writeFileSync(path.join(notes, 'decision.md'), [
      '---', 'name: violet-note', 'description: ' + title, 'metadata:', '  type: decision',
      '---', 'Why: Rehearse this decision within the project.',
    ].join('\n'));
    ingestNoteDirectory({ dir: notes, trusted: true, project: 'project-a' });
    for (const [project, visible] of [['project-a', true], ['project-b', false], [null, false]] as const) {
      const ctx = project ? { projectBinding: { project } } : {};
      const recalled = await handleTool('recall', { query: 'violet' }, undefined, undefined, ctx);
      const patterns = await handleTool('user_patterns', { categories: ['strengths'] }, undefined, undefined, ctx);
      expect(recalled.isError || patterns.isError).toBeFalsy();
      expect(JSON.stringify(recalled.content).includes(title)).toBe(visible);
      expect(JSON.stringify(patterns.content).includes(title)).toBe(visible);
    }
  });

  it('returns all pattern categories for empty database', () => {
    const db = getDatabase();
    const result = computePatterns(db);
    expect(result.workSchedule).toBeDefined();
    expect(result.workSchedule.hourDistribution).toEqual([]);
    expect(result.workSchedule.dayDistribution).toEqual([]);
    expect(result.focusAreas).toEqual([]);
    expect(result.workflow.totalSessions).toBe(0);
    expect(result.workflow.totalCommits).toBe(0);
    expect(result.workflow.commitsPerSession).toBe(0);
    expect(result.strengths).toEqual([]);
    expect(result.learningAreas).toEqual([]);
  });

  it('computes focus areas excluding auto-tracked types', () => {
    remember({ name: 'e1', type: 'decision', why: 'the simplest layout; revisit if it stops scaling', observations: ['arch choice'] });
    remember({ name: 'e2', type: 'session_keypoint', observations: ['[SESSION] test'] });
    remember({ name: 'e3', type: 'lesson_learned', observations: ['Error: test'] });
    remember({ name: 'e4', type: 'commit', observations: ['fix: something'] });
    const db = getDatabase();
    const result = computePatterns(db);
    const types = result.focusAreas.map(f => f.type);
    expect(types).toContain('decision');
    expect(types).toContain('lesson_learned');
    expect(types).not.toContain('session_keypoint');
    expect(types).not.toContain('commit');
  });

  it('counts the retained legacy handoff as an ordinary memory focus area', () => {
    remember({ name: 'e1', type: 'decision', why: 'the simplest layout; revisit if it stops scaling', observations: ['arch choice'] });
    remember({ name: 'session-handoff:p', type: 'session-handoff', observations: ['Stopped right before the release step.'] });
    const types = computePatterns(getDatabase()).focusAreas.map((f) => f.type);
    expect(types).toContain('decision');
    expect(types).toContain('session-handoff');
  });

  it('filters by categories when specified', () => {
    remember({ name: 'e1', type: 'decision', why: 'a placeholder choice; revisit if the test changes', observations: ['test'] });
    const db = getDatabase();
    const result = computePatterns(db, ['workflow']);
    expect(result.workflow).toBeDefined();
    expect(result.workflow.totalSessions).toBe(0);
    // Categories not requested should be empty defaults
    expect(result.focusAreas).toEqual([]);
    expect(result.strengths).toEqual([]);
  });

  it('computes hour distribution ordered by hour', () => {
    remember({ name: 'e1', type: 'concept', observations: ['test'] });
    const db = getDatabase();
    const result = computePatterns(db);
    expect(result.workSchedule.hourDistribution.length).toBeGreaterThan(0);
    const total = result.workSchedule.hourDistribution.reduce((s, h) => s + h.count, 0);
    expect(total).toBeGreaterThan(0);
  });

  it('emits numeric dayNum (0-6) and no baked-in day name', () => {
    remember({ name: 'e1', type: 'concept', observations: ['test'] });
    const db = getDatabase();
    const result = computePatterns(db);
    expect(result.workSchedule.dayDistribution.length).toBeGreaterThan(0);
    for (const entry of result.workSchedule.dayDistribution) {
      expect(entry).toHaveProperty('dayNum');
      expect(entry).toHaveProperty('count');
      expect(typeof entry.dayNum).toBe('number');
      expect(entry.dayNum).toBeGreaterThanOrEqual(0);
      expect(entry.dayNum).toBeLessThanOrEqual(6);
      // The English day-name column was removed on purpose (i18n): the
      // wire carries the number, each surface localises it.
      expect(entry).not.toHaveProperty('day');
    }
  });
});

describe('computePatterns: numbers that match their names', () => {
  it('counts one session once, however many records the capture wrote', () => {
    // The Stop hook writes up to three session-insight records per conversation
    // (-files, -fixes, -summary), all tagged with the same `session:<id>`.
    for (const part of ['files', 'fixes', 'summary']) {
      remember({ name: `session-one-${part}`, type: 'session-insight', observations: [`[SESSION] ${part}`], tags: ['session:one'] });
    }
    remember({ name: 'commit-1', type: 'commit', observations: ['fix: one'] });
    const workflow = computePatterns(getDatabase(), ['workflow']).workflow;
    expect(workflow.totalSessions).toBe(1);
    expect(workflow.totalCommits).toBe(1);
    expect(workflow.commitsPerSession).toBe(1);
  });

  it('counts two sessions twice, and a legacy record with no session tag as one', () => {
    remember({ name: 'a-files', type: 'session-insight', observations: ['x'], tags: ['session:a'] });
    remember({ name: 'a-summary', type: 'session-insight', observations: ['x'], tags: ['session:a'] });
    remember({ name: 'b-files', type: 'session-insight', observations: ['x'], tags: ['session:b'] });
    remember({ name: 'old-keypoint', type: 'session_keypoint', observations: ['[SESSION] old'] });
    expect(computePatterns(getDatabase(), ['workflow']).workflow.totalSessions).toBe(3);
  });

  it('does not count weekly summaries or session summaries as focus areas or strengths', () => {
    remember({ name: 'e1', type: 'decision', why: 'the simplest layout; revisit if it stops scaling', observations: ['arch choice'] });
    for (const type of ['weekly-summary', 'session-summary', 'session-identity']) {
      remember({ name: `${type}-1`, type, observations: ['auto'] });
      remember({ name: `${type}-2`, type, observations: ['auto'] });
    }
    const result = computePatterns(getDatabase());
    for (const type of ['weekly-summary', 'session-summary', 'session-identity']) {
      expect(result.focusAreas.map((f) => f.type)).not.toContain(type);
    }
    expect(result.focusAreas.map((f) => f.type)).toContain('decision');
    expect(result.strengths).toEqual([]);
  });

  it('uses the explicit lesson error or title as evidence and ignores all tags', () => {
    learn({ error: 'async handler dropped an error', fix: 'await the promise', root_cause: 'missing await', severity: 'minor', project: 'proj' });
    const titled = remember({
      name: 'l2', type: 'lesson_learned', title: 'Closing idle connections', observations: ['Error: x'],
      tags: ['async', 'memory', 'project:proj', 'source:explicit', 'severity:minor', 'error-pattern:other'],
    });
    expect(computePatterns(getDatabase(), ['learningAreas']).learningAreas).toEqual([
      { topic: 'Closing idle connections', count: 1, memoryId: titled.entityId },
      { topic: 'async handler dropped an error', count: 1, memoryId: expect.any(Number) },
    ]);
  });

  it('leaves archived memories out of the work schedule', () => {
    remember({ name: 'keep', type: 'concept', observations: ['x'] });
    remember({ name: 'gone', type: 'concept', observations: ['x'] });
    forget({ name: 'gone' });
    const schedule = computePatterns(getDatabase(), ['workSchedule']).workSchedule;
    expect(schedule.hourDistribution.reduce((n, h) => n + h.count, 0)).toBe(1);
    expect(schedule.dayDistribution.reduce((n, d) => n + d.count, 0)).toBe(1);
  });

  it('applies one rule to the whole response: archived memories count nowhere', () => {
    remember({ name: 'c1', type: 'commit', observations: ['fix: one'] });
    remember({ name: 'c2', type: 'commit', observations: ['fix: two'] });
    remember({ name: 's-a', type: 'session-insight', observations: ['x'], tags: ['session:a'] });
    remember({ name: 's-b', type: 'session-insight', observations: ['x'], tags: ['session:b'] });
    remember({ name: 'k-old', type: 'session_keypoint', observations: ['[SESSION] old'] });
    forget({ name: 'c2' });
    forget({ name: 's-b' });
    forget({ name: 'k-old' });
    const result = computePatterns(getDatabase());
    expect(result.workflow.totalCommits).toBe(1);
    expect(result.workflow.totalSessions).toBe(1);
    expect(result.workSchedule.hourDistribution.reduce((n, h) => n + h.count, 0)).toBe(2);
  });

  it('omits tag-only, archived and untrusted lessons from learning areas', () => {
    remember({ name: 'l-tags', type: 'lesson_learned', observations: ['unstructured'], tags: ['automation'] });
    const kept = remember({ name: 'l-keep', type: 'lesson_learned', title: 'Bound cache staleness', observations: ['x'] });
    remember({ name: 'l-gone', type: 'lesson_learned', title: 'Limit retries', observations: ['y'] });
    forget({ name: 'l-gone' });
    remember({ name: 'l-untrusted', type: 'lesson_learned', title: 'Imported cache advice', observations: ['x'] });
    getDatabase().prepare('UPDATE entities SET metadata = ? WHERE name = ?')
      .run('{"trust":"untrusted"}', 'l-untrusted');
    expect(computePatterns(getDatabase(), ['learningAreas']).learningAreas).toEqual([
      { topic: 'Bound cache staleness', count: 1, memoryId: kept.entityId },
    ]);
  });

  describe('records that lifecycle compression archived are still the work that was done', () => {
    /** 25 commits ten days ago: past the 7-day age and the 20-per-week threshold compression uses. */
    function seedOldCommits(): void {
      for (let i = 0; i < 25; i++) remember({ name: `old-commit-${i}`, type: 'commit', observations: [`fix: ${i}`] });
      getDatabase().exec("UPDATE entities SET created_at = datetime('now', '-10 days', '+3 hours') WHERE name LIKE 'old-commit-%'");
    }
    const scheduleTotal = () => computePatterns(getDatabase(), ['workSchedule']).workSchedule.hourDistribution.reduce((n, h) => n + h.count, 0);
    const peakHour = () => [...computePatterns(getDatabase(), ['workSchedule']).workSchedule.hourDistribution].sort((a, b) => b.count - a.count)[0];

    it('keeps the work schedule and the workflow counts the same after a week is compressed', () => {
      seedOldCommits();
      const before = computePatterns(getDatabase());
      const result = compressWeeklyNoise(getDatabase());
      expect(result.compressed).toBe(25);
      // The commits really are archived now, and a weekly-summary exists.
      expect((getDatabase().prepare("SELECT COUNT(*) AS n FROM entities WHERE type = 'commit' AND status = 'archived'").get() as { n: number }).n).toBe(25);
      const after = computePatterns(getDatabase());
      expect(after.workflow.totalCommits).toBe(before.workflow.totalCommits);
      expect(after.workflow.totalCommits).toBe(25);
      expect(after.workSchedule).toEqual(before.workSchedule);
      expect(peakHour().count).toBe(25);
    });

    it('does not count the weekly summary itself, whose time is the moment of compression', () => {
      seedOldCommits();
      compressWeeklyNoise(getDatabase());
      expect((getDatabase().prepare("SELECT COUNT(*) AS n FROM entities WHERE type = 'weekly-summary'").get() as { n: number }).n).toBe(1);
      expect(scheduleTotal()).toBe(25);
    });

    it('does not count a commit the person forgot in a week that was never compressed', () => {
      remember({ name: 'c-keep', type: 'commit', observations: ['fix: keep'] });
      remember({ name: 'c-gone', type: 'commit', observations: ['fix: gone'] });
      forget({ name: 'c-gone' });
      const result = computePatterns(getDatabase());
      expect(result.workflow.totalCommits).toBe(1);
      expect(scheduleTotal()).toBe(1);
    });

    it('still counts a commit forgotten after its week was compressed: compression had already recorded it', () => {
      seedOldCommits();
      compressWeeklyNoise(getDatabase());
      const row = () => getDatabase().prepare('SELECT status, metadata FROM entities WHERE name = ?').get('old-commit-3');
      const before = row();
      // Forgetting a record compression already archived changes nothing on it.
      forget({ name: 'old-commit-3' });
      expect(row()).toEqual(before);
      expect(computePatterns(getDatabase()).workflow.totalCommits).toBe(25);
      expect(scheduleTotal()).toBe(25);
    });

    it('does not bring a forgotten commit back when its week is compressed afterwards', () => {
      seedOldCommits();
      forget({ name: 'old-commit-3' });
      forget({ name: 'old-commit-4' });
      expect(computePatterns(getDatabase()).workflow.totalCommits).toBe(23);
      expect(compressWeeklyNoise(getDatabase()).compressed).toBe(23);
      const after = computePatterns(getDatabase());
      expect(after.workflow.totalCommits).toBe(23);
      expect(scheduleTotal()).toBe(23);
    });

    it('counts rows the dreamer archived (metadata.compacted_into) even when their week has no weekly summary', () => {
      for (let i = 0; i < 7; i++) remember({ name: `dreamed-${i}`, type: 'commit', observations: [`fix: ${i}`] });
      // What dreamer.ts writes when it takes a source: archived + compacted_into.
      getDatabase().exec(`UPDATE entities SET status = 'archived', metadata = json_set(COALESCE(metadata, '{}'), '$.compacted_into', 999) WHERE name LIKE 'dreamed-%'`);
      expect((getDatabase().prepare("SELECT COUNT(*) AS n FROM entities WHERE type = 'weekly-summary'").get() as { n: number }).n).toBe(0);
      expect(computePatterns(getDatabase()).workflow.totalCommits).toBe(7);
      expect(scheduleTotal()).toBe(7);
    });

    it('does not count an archived commit that carries no compaction marker', () => {
      for (let i = 0; i < 3; i++) remember({ name: `plain-${i}`, type: 'commit', observations: [`fix: ${i}`] });
      getDatabase().exec("UPDATE entities SET status = 'archived' WHERE name LIKE 'plain-%'");
      expect(computePatterns(getDatabase()).workflow.totalCommits).toBe(0);
    });

    it('does not count a forgotten decision even when it sits in a week that was compressed', () => {
      seedOldCommits();
      remember({ name: 'd-old', type: 'decision', why: 'a placeholder choice; revisit if the test changes', observations: ['x'] });
      getDatabase().exec("UPDATE entities SET created_at = datetime('now', '-10 days', '+3 hours') WHERE name = 'd-old'");
      compressWeeklyNoise(getDatabase());
      forget({ name: 'd-old' });
      expect(scheduleTotal()).toBe(25);
    });

    it('does not count anything else that was archived, such as a forgotten decision', () => {
      remember({ name: 'd-keep', type: 'decision', why: 'a placeholder choice; revisit if the test changes', observations: ['x'] });
      remember({ name: 'd-gone', type: 'decision', why: 'a placeholder choice; revisit if the test changes', observations: ['x'] });
      forget({ name: 'd-gone' });
      expect(scheduleTotal()).toBe(1);
    });
  });
});

describe('computePatterns: each rule holds on its own', () => {
  const sum = (xs: Array<{ count: number }>) => xs.reduce((n, x) => n + x.count, 0);
  const setMeta = (name: string, status: string, meta: string | null) =>
    getDatabase().prepare('UPDATE entities SET status = ?, metadata = ? WHERE name = ?').run(status, meta, name);
  it('commitsPerSession is rounded to one decimal', () => {
    for (const s of ['a', 'b', 'c']) remember({ name: `s-${s}`, type: 'session-insight', observations: ['x'], tags: [`session:${s}`] });
    for (let i = 0; i < 4; i++) remember({ name: `c-${i}`, type: 'commit', observations: [`fix: ${i}`] });
    const w = computePatterns(getDatabase(), ['workflow']).workflow;
    expect(w.totalSessions).toBe(3);
    expect(w.commitsPerSession).toBe(1.3);
  });

  it('an archived record of a type compression never touches does not count, even with a marker', () => {
    remember({ name: 'd-marked', type: 'decision', why: 'a placeholder choice; revisit if the test changes', observations: ['x'] });
    getDatabase().exec(`UPDATE entities SET status = 'archived', metadata = json_set(COALESCE(metadata, '{}'), '$.compacted_into', 5) WHERE name = 'd-marked'`);
    expect(sum(computePatterns(getDatabase(), ['workSchedule']).workSchedule.hourDistribution)).toBe(0);
  });

  it('a compacted_into that is not an integer is not a compaction marker', () => {
    remember({ name: 'c-str', type: 'commit', observations: ['fix: x'] });
    getDatabase().exec(`UPDATE entities SET status = 'archived', metadata = '{"compacted_into":"5"}' WHERE name = 'c-str'`);
    expect(computePatterns(getDatabase(), ['workflow']).workflow.totalCommits).toBe(0);
  });

  it('an archived commit whose metadata is not JSON does not make patterns throw, and does not count', () => {
    remember({ name: 'c-bad', type: 'commit', observations: ['fix: x'] });
    remember({ name: 'c-ok', type: 'commit', observations: ['fix: y'] });
    getDatabase().exec(`UPDATE entities SET status = 'archived', metadata = 'not json' WHERE name = 'c-bad'`);
    expect(computePatterns(getDatabase()).workflow.totalCommits).toBe(1);
  });

  it('workflow_checkpoint is not a focus area or a strength', () => {
    remember({ name: 'w1', type: 'workflow_checkpoint', observations: ['x'] });
    remember({ name: 'w2', type: 'workflow_checkpoint', observations: ['x'] });
    const r = computePatterns(getDatabase());
    expect(r.focusAreas.map((f) => f.type)).not.toContain('workflow_checkpoint');
    expect(r.strengths).toEqual([]);
  });

  it('focus areas leave out a forgotten memory', () => {
    remember({ name: 'd1', type: 'decision', why: 'a placeholder choice; revisit if the test changes', observations: ['x'] });
    remember({ name: 'd2', type: 'decision', why: 'a placeholder choice; revisit if the test changes', observations: ['x'] });
    forget({ name: 'd2' });
    expect(computePatterns(getDatabase(), ['focusAreas']).focusAreas).toEqual([{ type: 'decision', count: 1 }]);
  });

  it('lists recorded decision topics with evidence counts and omits forgotten records', () => {
    const title = 'Bundle asset checksums';
    const why = 'the tradeoff is fast verification; revisit if the bundle changes';
    remember({ name: 'd1', type: 'decision', title, why, observations: ['x'] });
    const live = remember({ name: 'd2', type: 'decision', title, why, observations: ['x'] });
    remember({ name: 'd3', type: 'decision', title, why, observations: ['x'] });
    remember({ name: 'k1', type: 'concept', title, observations: ['x'] });
    forget({ name: 'd3' });
    expect(computePatterns(getDatabase(), ['strengths']).strengths).toEqual([
      { topic: title, count: 2, memoryId: live.entityId },
    ]);
  });

  it('each list is cut off at its limit', () => {
    for (let i = 0; i < 11; i++) {
      remember({ name: `t${i}-a`, type: `type${i}`, observations: ['x'] });
      remember({ name: `t${i}-b`, type: 'decision', title: `Decision topic ${i}`, observations: ['x'] });
      remember({ name: `l${i}`, type: 'lesson_learned', observations: [`Error: Lesson topic ${i}`] });
    }
    const r = computePatterns(getDatabase());
    expect(r.focusAreas.length).toBe(10);
    expect(r.strengths.length).toBe(5);
    expect(r.learningAreas.length).toBe(10);
  });

  it('mistake, bug_fix and lesson records feed the learning areas, other types do not', () => {
    remember({ name: 'm', type: 'mistake', title: 'Missing queue acknowledgement', observations: ['x'] });
    remember({ name: 'b', type: 'bug_fix', title: 'Broken cache expiry', observations: ['x'] });
    remember({ name: 'l', type: 'lesson', title: 'Dropped rename event', observations: ['x'] });
    remember({ name: 'd', type: 'concept', title: 'Example concept', observations: ['x'] });
    expect(computePatterns(getDatabase(), ['learningAreas']).learningAreas.map((l) => l.topic).sort()).toEqual(['Broken cache expiry', 'Dropped rename event', 'Missing queue acknowledgement']);
  });

  it('hour and weekday are in local time', async () => {
    remember({ name: 'late', type: 'concept', observations: ['x'] });
    // Sunday 23:30 UTC is Monday 07:30 at UTC+8.
    getDatabase().exec("UPDATE entities SET created_at = '2026-03-01 23:30:00' WHERE name = 'late'");
    const { outputFiles } = await build({
      stdin: {
        resolveDir: path.resolve(import.meta.dirname, '../..'),
        contents: `
          import { DatabaseSync } from 'node:sqlite';
          import { computePatterns } from './src/core/patterns.ts';
          const db = new DatabaseSync(process.argv[2], { readOnly: true });
          try {
            console.log(JSON.stringify(computePatterns(db, ['workSchedule']).workSchedule));
          } finally {
            db.close();
          }
        `,
      },
      bundle: true, platform: 'node', format: 'esm', write: false,
    });
    // SQLite reads local time via the C runtime. Give it a fixed offset at process startup.
    const output = execFileSync(process.execPath, ['--input-type=module', '-', fixture.dbPath], {
      env: { ...process.env, TZ: 'TPE-8' },
      input: outputFiles[0].text, encoding: 'utf8', timeout: 10_000,
    });
    const s = JSON.parse(output);
    expect(s.hourDistribution).toEqual([{ hour: 7, count: 1 }]);
    expect(s.dayDistribution).toEqual([{ dayNum: 1, count: 1 }]);
  });

  it('each category is returned when asked for alone, and an empty list means all', () => {
    remember({ name: 'd1', type: 'decision', title: 'Decision subject', why: 'a placeholder choice; revisit if the test changes', observations: ['x'] });
    remember({ name: 'd2', type: 'decision', title: 'Decision subject', why: 'a placeholder choice; revisit if the test changes', observations: ['x'] });
    expect(computePatterns(getDatabase(), ['focusAreas']).focusAreas.length).toBe(1);
    expect(computePatterns(getDatabase(), ['strengths']).strengths.length).toBe(1);
    expect(computePatterns(getDatabase(), ['strengths']).focusAreas).toEqual([]);
    const all = computePatterns(getDatabase(), []);
    expect(all.focusAreas.length).toBe(1);
    expect(all.strengths.length).toBe(1);
    expect(all.workSchedule.hourDistribution.length).toBeGreaterThan(0);
  });

  it('counts an archived commit only when its marker is an integer, and never throws on metadata it cannot read', () => {
    for (const n of ['c-bad', 'c-str', 'c-real', 'c-ok']) remember({ name: n, type: 'commit', observations: [`fix: ${n}`] });
    setMeta('c-bad', 'archived', 'not json');
    setMeta('c-str', 'archived', '{"compacted_into":"5"}');
    setMeta('c-real', 'archived', '{"compacted_into":1.5}');
    setMeta('c-ok', 'archived', '{"compacted_into":7}');
    const p = computePatterns(getDatabase());
    expect(p.workflow.totalCommits).toBe(1);
    expect(sum(p.workSchedule.hourDistribution)).toBe(1);
  });

  it('counts a workflow checkpoint the dreamer archived, as it counts one still active', () => {
    remember({ name: 'w1', type: 'workflow_checkpoint', observations: ['x'] });
    const before = sum(computePatterns(getDatabase(), ['workSchedule']).workSchedule.hourDistribution);
    setMeta('w1', 'archived', '{"compacted_into":9}');
    expect(sum(computePatterns(getDatabase(), ['workSchedule']).workSchedule.hourDistribution)).toBe(before);
  });

  it.each(['commit', 'session_keypoint', 'session-insight', 'session-summary', 'workflow_checkpoint'])(
    'counts a %s that compression or the dreamer archived, as it counts one still active',
    (type) => {
      remember({ name: 'r1', type, observations: ['x'] });
      const before = sum(computePatterns(getDatabase(), ['workSchedule']).workSchedule.hourDistribution);
      expect(before).toBe(1);
      setMeta('r1', 'archived', '{"compacted_into":9}');
      expect(sum(computePatterns(getDatabase(), ['workSchedule']).workSchedule.hourDistribution)).toBe(before);
    },
  );

  it('never counts a weekly summary the dreamer archived', () => {
    remember({ name: 'ws', type: 'weekly_summary', observations: ['x'] });
    setMeta('ws', 'archived', '{"compacted_into":9}');
    expect(sum(computePatterns(getDatabase(), ['workSchedule']).workSchedule.hourDistribution)).toBe(0);
  });
});
