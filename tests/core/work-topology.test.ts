/**
 * What an agent is handed at session start, and the four ways that block
 * used to waste the tokens it spends.
 *
 * Measured against a real graph before the rewrite (ten sessions, the
 * baseline in scripts/audit/): of the memories injected under the old
 * name-first format, the number the session went on to mention was ZERO. The
 * block was carrying a machine dedup key, a near-duplicate of the title, and
 * a provenance-shaped heading that told the model nothing about what it was
 * reading.
 *
 * Each test here pins one of those, plus the two properties that keep the
 * block honest: it must never claim another project's memory belongs to this
 * one, and it must never come back empty on a graph that only has mechanical
 * capture in it (which is every graph on day one).
 */
import { describe, it, expect, afterEach } from 'vitest';
import { execFileSync } from 'child_process';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getProjectName } from '../../src/core/paths.js';
import { taskStateLines } from '../../src/core/task-state.js';
import {
  WORK_LAYER_TYPES,
  layerOf,
  projectLabel,
  topologyLine,
  extractCitedMemoryIds,
  groupTopology,
  buildTopologyLines,
  assembleTopologyBlock,
  buildReferenceContext,
  buildOpeningContext,
  stripControlChars,
  boundTaskStateLines,
  DEFAULT_TOPOLOGY_BUDGET,
  DECISION_LAYER_TYPES,
  prioritizeDecisions,
  sliceWholeChars,
  TASK_STATE_DISPLAY_MAX_CHARS,
  type TopologyEntity,
} from '../../src/core/work-topology.js';

/** A UTF-16 unit that is half of a surrogate pair with its other half missing. */
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const entity = (over: Partial<TopologyEntity> & { type: string }): TopologyEntity => ({
  name: 'machine-key-name',
  ...over,
});

describe('work-topology', () => {
  it('reports empty and tail-only allocation accurately and charges repository/index lines', () => {
    expect(buildOpeningContext([], [], [])).toEqual({ text: '', taskLines: [], tailLines: [], remainingLines: [] });
    const tails = ['Last reply:', 'TAIL_ONLY'];
    const result = buildOpeningContext([], tails, ['Repository facts:', 'Recently written memories:', '- index title']);
    expect(result.taskLines).toEqual([]); expect(result.tailLines).toEqual(tails);
    expect(result.remainingLines).toHaveLength(3);
    expect(result.text.indexOf('TAIL_ONLY')).toBeLessThan(result.text.indexOf('Repository facts:'));
    expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(8000);
  });
  it('allocates actual UTF-8 wrapper bytes to all task dates and tails before optional memories', () => {
    const date = '2026-11-13T00:00:00.000Z';
    const task = ['Stated task:', ...['Goal', 'Next', 'Blocked', 'Done'].map(field => `- ${field}: (stated ${date}; today) ${'界'.repeat(300)}`)];
    const tails = [1, 2, 3].flatMap(i => [`Tail ${i}:`, '尾'.repeat(180) + `END-${i}`]);
    const memories = Array.from({ length: 30 }, (_, i) => `MEMORY-${i} ${'文'.repeat(100)}`);
    const result = buildOpeningContext(task, tails, memories, 120);
    expect(result.taskLines).toEqual(task); expect(result.tailLines).toEqual(tails);
    expect(result.remainingLines.length).toBeGreaterThan(0); expect(result.remainingLines.length).toBeLessThan(memories.length);
    expect(Buffer.byteLength(result.text) + 120).toBeLessThanOrEqual(8000);
    expect(buildOpeningContext([], [], memories, 120).remainingLines.length).toBeGreaterThan(result.remainingLines.length);
  });

  it('shortens oversized task values without dropping fields, dates, tails or Unicode integrity', () => {
    const date = '2026-11-13T00:00:00.000Z';
    const task = taskStateLines({ goal: '😀<```'.repeat(2000), next: '😀<```'.repeat(2000), blocked: '😀<```'.repeat(2000), done: '😀<```'.repeat(2000), stated_at: { goal: date, blocked: date } }, 'project', new Date(date));
    const tails = ['TAIL-1', 'TAIL-2', 'TAIL-3'];
    const result = buildOpeningContext(task, tails, ['optional memory'], 300);
    expect(result.taskLines).toHaveLength(5); expect(result.taskLines[0]).toBe(task[0]);
    for (const line of task.slice(1)) {
      const prefix = line.slice(0, line.indexOf(')') + 1);
      expect(prefix.length).toBeLessThan(256); expect(result.text).toContain(prefix);
    }
    expect(result.text).toContain('(unknown date)');
    expect(result.tailLines).toEqual(tails); expect(result.text).not.toContain('<');
    expect(result.text).not.toMatch(LONE_SURROGATE); expect(Buffer.byteLength(result.text) + 300).toBeLessThanOrEqual(8000);
    expect(() => buildOpeningContext(task, tails, [], 8000)).toThrow('cannot fit');
    expect(() => buildOpeningContext([], [], [], -1)).toThrow('Invalid');
  });
  it('never puts the machine name in front of the model', () => {
    // `name` is a dedup key (`commit-a1b2c3d`, `session-<pid>-<ts>-files`).
    // The whole point of UX-1's title was that a human — or a model — should
    // not have to read those.
    const line = topologyLine(
      entity({ type: 'decision', name: 'llm_optionality_messaging', title: 'Ship FTS5 as the baseline' }),
      150,
    );
    expect(line).toContain('Ship FTS5 as the baseline');
    expect(line).not.toContain('llm_optionality_messaging');
  });

  it('falls back title → snippet → type, never to the name', () => {
    const withSnippet = topologyLine(entity({ type: 'fact', name: 'x_y_z', snippet: 'Observed thing' }), 150);
    expect(withSnippet).toBe('- [fact] Observed thing');

    // Nothing to say about it at all: still no machine key.
    const bare = topologyLine(entity({ type: 'note', name: 'commit-a1b2c3d' }), 150);
    expect(bare).not.toContain('commit-a1b2c3d');
    expect(bare).toBe('- [note] note memory');
  });

  it('uses the observation when a legacy title becomes empty after display sanitization (#465)', () => {
    const line = topologyLine(entity({ type: 'note', title: '\u001b\u009b\u202e', snippet: 'Readable observation' }), 150);
    expect(line).toBe('- [note] Readable observation');
  });

  it('truncates on a word boundary instead of mid-word', () => {
    const full = 'The client omits the correct Content-Type header entirely';
    const line = topologyLine(entity({ type: 'fact', title: full }), 40);
    expect(line.endsWith('…')).toBe(true);

    // The real property, not a shape guess: whatever survived must be a
    // prefix of the original that ENDS where a word ends — the next
    // character in the source is a space (or the string ran out). The old
    // format cut at a fixed offset and shipped fragments like
    // "…Led user throug"; the reader pays for the clause and cannot use it.
    const shown = line.replace(/^- \[fact\] /, '').replace(/…$/, '');
    expect(full.startsWith(shown)).toBe(true);
    const next = full.charAt(shown.length);
    expect(next === '' || next === ' ').toBe(true);
  });

  it('keeps a clipped line within its budget, ellipsis included', () => {
    // A single long token is cut mid-token, so the cut lands exactly at the budget.
    const plain = topologyLine(entity({ type: 'fact', title: 'Z'.repeat(400) }), 160);
    expect(plain.replace(/^- \[fact\] /, '')).toHaveLength(160);
    const decision = topologyLine(entity({ type: 'decision', id: 9, title: 'A decision', why: `${'Z'.repeat(400)}` }), 160);
    expect(decision.replace(/^- \[decision\] /, '').length).toBeLessThanOrEqual(160);
  });

  it('carries the citation handle when the entity has an id, and never otherwise', () => {
    // The handle is the write side of citation accounting: without it the
    // agent has no id to cite and no hit can ever be earned.
    const withId = topologyLine(entity({ type: 'decision', id: 42, title: 'Ship FTS5 as the baseline' }), 150);
    expect(withId).toBe('- [decision] Ship FTS5 as the baseline [mem:42]');

    const withoutId = topologyLine(entity({ type: 'decision', title: 'Ship FTS5 as the baseline' }), 150);
    expect(withoutId).not.toContain('[mem:');
  });

  it('budgets the handle like any other character — the text yields, the handle survives whole', () => {
    const full = 'The client omits the correct Content-Type header entirely';
    const line = topologyLine(entity({ type: 'fact', id: 1234, title: full }), 40);
    // A truncated handle like `[mem:12` is worse than none: it cites
    // nothing and still spends the tokens.
    expect(line).toMatch(/\[mem:1234\]$/);
    // The whole line respects the same ceiling an id-less line gets, so
    // adding ids cannot blow the block budget.
    expect(line.replace(/^- \[fact\] /, '').length).toBeLessThanOrEqual(40);
  });

  it('strips the routing hash session-summary/pre-compact append to a label, but not a bare 32-hex string (#409)', () => {
    const withHash = topologyLine(
      entity({ type: 'session-insight', title: '2026-09-22 memesh~2c0fe491888c8efb9a4894828bbc2733: edited 12 file(s)' }),
      150,
    );
    expect(withHash).toBe('- [session-insight] 2026-09-22 memesh: edited 12 file(s)');

    // No `~` before the 32 hex chars (e.g. a commit sha after a colon) —
    // leave it alone.
    const bareHex = topologyLine(
      entity({ type: 'commit', title: 'fixed by: 2c0fe491888c8efb9a4894828bbc2733' }),
      150,
    );
    expect(bareHex).toBe('- [commit] fixed by: 2c0fe491888c8efb9a4894828bbc2733');
  });

  describe('extractCitedMemoryIds — the read side of the handle', () => {
    it('collects and deduplicates explicit citations', () => {
      const cited = extractCitedMemoryIds('per [mem:42] we kept pkce; [mem:42] again, plus [mem:7]');
      expect([...cited].sort((a, b) => a - b)).toEqual([7, 42]);
    });

    it('tolerates the format variants an agent plausibly writes', () => {
      // Case and inner whitespace vary in the wild; every tolerated variant
      // is still unmistakably a citation — the shape cannot occur in prose.
      const cited = extractCitedMemoryIds('[MEM: 42] and [ mem:7 ] and [Mem:9]');
      expect([...cited].sort((a, b) => a - b)).toEqual([7, 9, 42]);
    });

    it('refuses everything that is not the marker', () => {
      const cited = extractCitedMemoryIds(
        'mem:42 bare, [mem:] empty, [mem:abc] non-numeric, [memo:42] wrong word, [mem:12345678901] absurd length',
      );
      expect(cited.size).toBe(0);
    });
  });

  it('orders by signal, keeping unscored rows rather than dropping them', () => {
    // Hook-captured rows have no signal_score by design (hooks are cheap
    // always-on capture). "Unscored" must mean "ranks last", never "absent" —
    // on a fresh install those rows are the only memories that exist.
    const sections = groupTopology([
      entity({ type: 'fact', title: 'unscored', signalScore: null }),
      entity({ type: 'fact', title: 'high', signalScore: 0.9 }),
      entity({ type: 'fact', title: 'low', signalScore: 0.2 }),
    ], 'demo');
    const titles = sections[0].entities.map((e) => e.title);
    expect(titles).toEqual(['high', 'low', 'unscored']);
  });

  it('files another project\'s memory under its own heading, never this project\'s', () => {
    const sections = groupTopology([
      entity({ type: 'decision', title: 'ours' }),
      entity({ type: 'decision', title: 'theirs', foreign: true }),
    ], 'memesh');

    const ourSection = sections.find((s) => s.heading.includes('"memesh"'))!;
    expect(ourSection.entities.map((e) => e.title)).toEqual(['ours']);

    const foreignSection = sections.find((s) => s.heading.includes('other projects'))!;
    expect(foreignSection.entities.map((e) => e.title)).toEqual(['theirs']);
    expect(foreignSection.heading).not.toContain('memesh');
  });

  it('still produces a block when the graph holds only mechanical capture', () => {
    // Day one for every user, and the state both plan reviews flagged as the
    // NORM rather than the edge case: no curated memories yet. An empty
    // injection here would read as "memesh has nothing", which is false.
    const lines = buildTopologyLines(
      [entity({ type: 'commit', title: 'fix: repair the parser' }), entity({ type: 'session-insight', title: 'edited 3 files' })],
      'fresh-project',
      { maxChars: 4000 },
    );
    expect(lines.length).toBeGreaterThan(0);
    expect(lines.join('\n')).toContain('fix: repair the parser');
  });

  it('respects the character budget and emits whole lines only', () => {
    // The caller wraps these in a fence; a line cut in half by the budget
    // could leave that fence danglable, which is the trust boundary.
    const many = Array.from({ length: 200 }, (_, i) =>
      entity({ type: 'fact', title: `fact number ${i} with a reasonable amount of text on it` }));
    const lines = buildTopologyLines(many, 'p', { maxChars: 500 });
    const joined = lines.join('\n');
    expect(joined.length).toBeLessThanOrEqual(500);
    for (const line of lines) {
      if (line === '' || line.endsWith(':')) continue;
      expect(line.startsWith('- [')).toBe(true);
    }
  });

  it('does not emit a heading it has no room to fill', () => {
    const lines = buildTopologyLines(
      [entity({ type: 'decision', title: 'a'.repeat(300) })],
      'p',
      { maxChars: 40 },
    );
    // Either nothing, or a heading WITH content under it — never a bare
    // heading promising memories that got budgeted away.
    if (lines.length > 0) expect(lines.some((l) => l.startsWith('- ['))).toBe(true);
  });

  it('keeps a populated decision section when more budget reaches a whole-line boundary', () => {
    const decisions = Array.from({ length: 8 }, (_, i) =>
      entity({ type: 'decision', title: `decision ${i} ${'x'.repeat(200)}` }));
    const lineCost = topologyLine(decisions[0], 172).length + 1;
    const headingCost = groupTopology(decisions, 'p')[0].heading.length + 2;
    const smaller = buildTopologyLines(decisions, 'p', { maxChars: 2 * lineCost + headingCost, maxLineChars: 172 });
    const larger = buildTopologyLines(decisions, 'p', { maxChars: 3 * lineCost, maxLineChars: 172 });
    expect(smaller.filter((line) => line.startsWith('- [')).length).toBe(2);
    expect(larger.filter((line) => line.startsWith('- [')).length).toBeGreaterThanOrEqual(2);
    expect(larger.join('\n').length).toBeLessThanOrEqual(3 * lineCost);
  });

  it('never lists a task-state row, whatever pool it arrives from', () => {
    // taskStateLines is that type's sole sanctioned renderer. Dropped by
    // TYPE in the leaf — a name check in each consumer only protects the
    // current project's exact key: a FOREIGN project's task-state via the
    // recent pool, or a stale `task-state:<old-name>` after a project
    // rename, would render its goal under "Decisions and direction" as
    // though it were a decision someone made here.
    const sections = groupTopology([
      entity({ type: 'task-state', name: 'task-state:other-repo', title: 'their goal', foreign: true }),
      entity({ type: 'task-state', name: 'task-state:old-name', title: 'stale goal' }),
      entity({ type: 'decision', title: 'a real decision' }),
    ], 'memesh');
    const rendered = sections.flatMap((s) => s.entities.map((e) => e.title));
    expect(rendered).toEqual(['a real decision']);
  });

  it('assembles state + sections once, with the spacer only between them', () => {
    // The assembly order and spacer discipline used to be restated in both
    // consumers (hook + briefing); this is the single owner's contract.
    const state = ['Stated about "p" today, and not revisited since:', '- Goal: ship it'];
    const pools = [
      { entities: [entity({ type: 'decision', name: 'd1', title: 'ours' })], foreign: false },
      // Same entity arriving again via the cross-project pool: claimed by
      // the FIRST pool, so it is neither duplicated nor marked foreign.
      {
        entities: [
          entity({ type: 'decision', name: 'd1', title: 'ours' }),
          entity({ type: 'fact', name: 'f1', title: 'theirs' }),
        ],
        foreign: true,
      },
    ];
    const lines = assembleTopologyBlock(state, pools, 'p', { maxChars: 4000 });

    expect(lines[0]).toBe('Stated about "p" today, and not revisited since:');
    expect(lines).toContain('');
    expect(lines[lines.length - 1]).not.toBe('');
    expect(lines.join('\n').split('ours').length - 1).toBe(1);
    expect(lines.join('\n')).toContain('other projects');

    // No state block, no leading spacer: the sections start at line one.
    // ('' between SECTIONS is buildTopologyLines' own separator and fine —
    // the assembler's contract is no blank at either edge.)
    const bare = assembleTopologyBlock([], pools, 'p', { maxChars: 4000 });
    expect(bare[0].endsWith(':')).toBe(true);
    expect(bare[bare.length - 1]).not.toBe('');

    // State only, no sections: no dangling spacer after the state block.
    const stateOnly = assembleTopologyBlock(state, [], 'p', { maxChars: 4000 });
    expect(stateOnly[stateOnly.length - 1]).toBe('- Goal: ship it');
  });

  it('charges the state block against the same budget as the sections', () => {
    // The stated block leads, and whatever it uses the ranked sections no
    // longer have — two ceilings would let the total exceed the one the
    // fence wrapper was sized for.
    const state = ['x'.repeat(90)];
    const pools = [{ entities: [entity({ type: 'decision', title: 'squeezed out' })], foreign: false }];
    const lines = assembleTopologyBlock(state, pools, 'p', { maxChars: 100 });
    expect(lines.join('\n')).not.toContain('squeezed out');
    expect(lines[0]).toBe('x'.repeat(90));
  });

  it('gives global memory only what the project left of the one budget (#434 step 3)', () => {
    const pools = [
      { entities: [entity({ type: 'decision', name: 'project', title: 'project survives' })], foreign: false },
      { entities: [entity({ type: 'directive', name: 'global', title: 'global survives' })], foreign: false, global: true },
    ];

    // Too small for both: the project keeps its line, global is not added on top.
    const tight = assembleTopologyBlock([], pools, 'p', { maxChars: 80, maxLineChars: 160 });
    expect(tight.join('\n')).toContain('project survives');
    expect(tight.join('\n')).not.toContain('global survives');
    expect(tight.join('\n').length).toBeLessThanOrEqual(80);

    const roomy = assembleTopologyBlock([], pools, 'p', { maxChars: 400, maxLineChars: 160 });
    const text = roomy.join('\n');
    expect(text).toContain('project survives');
    expect(text).toContain('global survives');
    expect(text).toContain('Global memory — applies across projects:');
    expect(text.length).toBeLessThanOrEqual(400);
  });

  it('caps the global section independently, even with long fenced content', () => {
    const long = '```` ' + 'global rule '.repeat(40);
    const lines = assembleTopologyBlock(
      [],
      [
        {
          entities: Array.from({ length: 4 }, (_, i) =>
            entity({ type: 'directive', name: `g${i}`, id: i + 1, title: `${long}${i}` })),
          foreign: false,
          global: true,
        },
      ],
      'p',
      { maxChars: 4000, maxLineChars: 160 },
    );
    const rendered = lines.join('\n');
    const block = buildReferenceContext(lines);
    expect(rendered.length).toBeLessThanOrEqual(640);
    expect((rendered.match(/- \[directive\]/g) ?? [])).toHaveLength(3);
    expect(rendered).not.toContain(`${long}0`);
    expect(block).toContain('````');
    expect(block.trimEnd().endsWith('`````')).toBe(true);
  });

  it('strips an ANSI escape, a C1 byte and a bidi override from injected memory (#374)', () => {
    // Imports src/core/work-topology.ts directly (not the scripts/hooks/
    // mirror), so removing the strip from src fails HERE even while the
    // generated mirror still has it. The mirror-side proof is in
    // tests/hooks/reference-context-fence.test.ts.
    const payload = 'before \x1b[31mred\x1b[0m\x9b after\u202e end';
    const block = buildReferenceContext([`note: ${payload}`]);
    expect(block).not.toMatch(/[\x1b\x9b\u202e]/);
    expect(block).toContain('note: before  [31mred [0m  after  end');
  });

  it('stripControlChars replaces a run with one space, never removes it outright (#374)', () => {
    // Both current callers already collapse whitespace of their own
    // (buildReferenceContext's `\\s`-based collapse; topologyLine's clip()),
    // so tab/newline/CR are never this function's job.
    const withWhitespace = 'line one\ttabbed\nline two\rcr-end';
    expect(stripControlChars(withWhitespace)).toBe(withWhitespace);

    // A double space where the text already had one is an accepted cost.
    const dangerous = 'before \x1b[31mred\x1b[0m\x9b after\u202e end\x7fDEL';
    expect(stripControlChars(dangerous)).toBe('before  [31mred [0m  after  end DEL');
  });

  it('topologyLine strips ESC, a C1 byte and a bidi override — including in entity.type (#374)', () => {
    // briefing-index.ts's indexLine() calls topologyLine() too, and its
    // result reaches an agent as BriefingResult.index.lines without passing
    // through buildReferenceContext's fence (MCP briefing tool,
    // `briefing --json`, `briefing --index --json`, HTTP /v1/briefing-index).
    const line = topologyLine(
      entity({ type: 'decisi\x1bon', title: 'before \x1b[31mred\x1b[0m\x9b after\u202e end' }),
      160,
    );
    expect(line).not.toMatch(/[\x1b\x9b\u202e]/);
    expect(line).toContain('before  [31mred [0m  after  end');
    expect(line).toContain('[decisi on]');
  });

  it('keeps one whitelist for the work layer', () => {
    // Both the CEO and the design review landed independently on this: the
    // graph, the memory list and the injection must not each define their own
    // idea of "work". UX-4 consumes this constant.
    expect(WORK_LAYER_TYPES.has('decision')).toBe(true);
    expect(WORK_LAYER_TYPES.has('lesson_learned')).toBe(true);
    // Declared before anything writes them, so the layer line does not move
    // when A1b starts producing them.
    expect(WORK_LAYER_TYPES.has('task-state')).toBe(true);
    expect(WORK_LAYER_TYPES.has('goal')).toBe(true);
    // Mechanical capture is the evidence layer, not the work layer.
    expect(WORK_LAYER_TYPES.has('commit')).toBe(false);
    expect(layerOf('commit')).toBe('evidence');
    expect(layerOf('decision')).toBe('work');
    expect(layerOf('fact')).toBe('knowledge');
  });
});

// A project id is `<label>~<32 lowercase hex>`. Every heading of the briefing
// used to print all of it — 32 characters of hash, three times in a `minimal`
// block — where the reader needs only the label. The hash stays wherever the id
// identifies data; `projectLabel` is the one rule for prose.
describe('projectLabel — the name a heading uses for a project', () => {
  const HASH = '2c0fe491888c8efb9a4894828bbc2733';

  it.each([
    ['a hashed id', `memesh~${HASH}`, 'memesh'],
    ['an older id with no hash', 'memesh', 'memesh'],
    ['a label that itself contains ~', `a~b~${HASH}`, 'a~b'],
    ['a label that ends in ~', `odd~~${HASH}`, 'odd~'],
    ['a label with spaces and non-ASCII', `我的 project~${HASH}`, '我的 project'],
    ['a label with a newline', `line1\nline2~${HASH}`, 'line1\nline2'],
    ['a label with C1 and bidi controls', `line1\u009b\u202eline2~${HASH}`, 'line1 line2'],
    ['exactly one trailing hash is removed', `memesh~${HASH}~${HASH}`, `memesh~${HASH}`],
    ['a ~ followed by something that is not a hash', 'memesh~notahash', 'memesh~notahash'],
    ['a hash that is not at the end', `memesh~${HASH}~tail`, `memesh~${HASH}~tail`],
    ['UPPERCASE hex is not the id format', `memesh~${HASH.toUpperCase()}`, `memesh~${HASH.toUpperCase()}`],
    ['31 hex characters', `memesh~${HASH.slice(1)}`, `memesh~${HASH.slice(1)}`],
    ['33 hex characters', `memesh~${HASH}f`, `memesh~${HASH}f`],
    ['32 characters that are not all hex', `memesh~${HASH.slice(1)}g`, `memesh~${HASH.slice(1)}g`],
    ['a trailing newline after the hash', `memesh~${HASH}\n`, `memesh~${HASH}\n`],
    ['the empty string', '', ''],
    ['a hash with no label (never emitted — returned whole, not as "")', `~${HASH}`, `~${HASH}`],
  ])('%s', (_name, id, label) => {
    expect(projectLabel(id)).toBe(label);
  });

  describe('against the ids getProjectName really produces', () => {
    const dirs: string[] = [];
    afterEach(() => {
      for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
    const scratch = (name: string) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-label-'));
      dirs.push(dir);
      const project = path.join(dir, name);
      fs.mkdirSync(project);
      return project;
    };
    const HASHED = /^(.+)~([0-9a-f]{32})$/;

    it('a plain directory: the label is its name, and label + ~ + hash is the id', () => {
      const id = getProjectName(scratch('my-notes'));
      const match = HASHED.exec(id);
      expect(match, `getProjectName no longer emits <label>~<32 hex>: ${id}`).not.toBeNull();
      expect(projectLabel(id)).toBe('my-notes');
      expect(`${projectLabel(id)}~${match![2]}`).toBe(id);
    });

    it('a git repo with a remote: the label is the repository name', () => {
      const cwd = scratch('checkout-dir');
      execFileSync('git', ['-C', cwd, 'init', '-q']);
      execFileSync('git', ['-C', cwd, 'remote', 'add', 'origin', 'https://github.com/acme/widgets.git']);
      const id = getProjectName(cwd);
      expect(HASHED.test(id), id).toBe(true);
      expect(projectLabel(id)).toBe('widgets');
    });

    it('a label that contains ~ survives', () => {
      const id = getProjectName(scratch('a~b'));
      expect(projectLabel(id)).toBe('a~b');
    });
  });

  it('every heading and section of the block names the project by its label, never the hash', () => {
    const id = `memesh~${HASH}`;
    const lines = assembleTopologyBlock([], [{
      entities: [
        entity({ type: 'decision', name: 'd', title: 'A decision' }),
        entity({ type: 'lesson_learned', name: 'l', title: 'A lesson' }),
        entity({ type: 'reference', name: 'k', title: 'A fact' }),
        entity({ type: 'commit', name: 'c', title: 'A commit' }),
      ],
      foreign: false,
    }], id);
    for (const heading of [
      'Decisions and direction for "memesh":',
      'Lessons from "memesh" — do not repeat these:',
      'What is known about "memesh":',
      'Recent activity in "memesh":',
    ]) expect(lines, heading).toContain(heading);
    expect(lines.join('\n')).not.toContain(HASH);
  });

  describe('decisions first, one budget (#434 step 3)', () => {
    it('the decision layer is the work layer minus lessons and the task state', () => {
      expect([...DECISION_LAYER_TYPES].sort()).toEqual(
        ['decision', 'goal', 'milestone', 'pattern', 'plan', 'product_improvement', 'technical_pattern'],
      );
      for (const type of DECISION_LAYER_TYPES) expect(WORK_LAYER_TYPES.has(type), type).toBe(true);
    });

    it('prioritizeDecisions: decisions take slots first, each id once, same cap', () => {
      const d = [{ id: 7 }, { id: 3 }];
      const ranked = [{ id: 9 }, { id: 3 }, { id: 8 }, { id: 1 }];
      expect(prioritizeDecisions(d, ranked, 4).map((r) => r.id)).toEqual([7, 3, 9, 8]);
      expect(prioritizeDecisions(d, ranked, 1).map((r) => r.id)).toEqual([7]);
      expect(prioritizeDecisions([], ranked, 2).map((r) => r.id)).toEqual([9, 3]);
    });

    it('renders the newest decision first, even when an older one has a higher score', () => {
      const lines = assembleTopologyBlock([], [{
        entities: [
          entity({ type: 'decision', name: 'o', id: 1, title: 'OLDER-HIGH', signalScore: 0.95, recency: '2026-09-20 10:00:00' }),
          entity({ type: 'decision', name: 'n', id: 2, title: 'NEWER-LOW', signalScore: 0.1, recency: '2026-09-23 10:00:00' }),
          entity({ type: 'plan', name: 'u', id: 3, title: 'UNDATED', signalScore: 0.99, recency: null }),
        ],
        foreign: false,
      }], 'p');
      const at = (t: string) => lines.findIndex((l) => l.includes(t));
      expect(at('NEWER-LOW')).toBeGreaterThan(-1);
      expect(at('NEWER-LOW')).toBeLessThan(at('OLDER-HIGH'));
      expect(at('OLDER-HIGH')).toBeLessThan(at('UNDATED'));
    });

    it('sliceWholeChars never ends on half of a surrogate pair', () => {
      expect(sliceWholeChars('ab😀c', 3)).toBe('ab');
      expect(sliceWholeChars('ab😀c', 4)).toBe('ab😀');
      expect(sliceWholeChars('abc', 0)).toBe('');
      expect(sliceWholeChars('abc', -2)).toBe('');
      expect(sliceWholeChars('abc', 9)).toBe('abc');
    });

    it('a ranked line never splits an astral character, wherever the cut falls', () => {
      let cutOnSurrogate = 0;
      for (let k = 0; k < 40; k++) {
        const title = 'a'.repeat(k) + '😀'.repeat(120);
        const line = topologyLine(entity({ type: 'decision', id: 12, title }), 60);
        expect(line, `offset ${k}`).not.toMatch(LONE_SURROGATE);
        expect(line.endsWith(' [mem:12]'), `offset ${k}`).toBe(true);
        const room = 60 - ' [mem:12]'.length;
        const code = title.replace(/\s+/g, ' ').charCodeAt(room - 1);
        if (code >= 0xd800 && code <= 0xdbff) cutOnSurrogate++;
      }
      expect(cutOnSurrogate, 'no offset put the cut on a high surrogate, so this proves nothing').toBeGreaterThan(0);
    });

    it('everything in the block, state lines included, fits one budget', () => {
      const state = ['Task state:', `- goal: ${'g'.repeat(300)}`];
      const many = (n: number, global = false) => Array.from({ length: n }, (_, i) =>
        entity({ type: global ? 'directive' : 'decision', name: `${global ? 'g' : 'd'}${i}`, id: (global ? 500 : 1) + i, title: `${'long title '.repeat(12)}${i}` }));
      for (const maxChars of [4000, 1200, 400] as const) {
        const lines = assembleTopologyBlock(state, [
          { entities: many(30), foreign: false },
          { entities: many(3, true), foreign: false, global: true },
        ], 'p', { maxChars, maxLineChars: 160 });
        expect(lines.join('\n').length, `${maxChars}`).toBeLessThanOrEqual(maxChars);
        expect(lines.slice(0, 2)).toEqual(state);
      }
    });

    it('bounds the state lines as a group: the leading ones stay whole, the rest are counted in one line', () => {
      const handoff = ['Where the last session left off (4 days ago — may be out of date): [mem:1]', 'h'.repeat(800)];
      const task = ['Task state for "p":', ...Array.from({ length: 3 }, (_, i) => `- f${i}: ${'t'.repeat(300)}`)];
      const inbox = Array.from({ length: 5 }, (_, i) => `- ${'r'.repeat(200)} has 1 message waiting in project-${i} — fetch it as ${'r'.repeat(200)}`);
      const lines = assembleTopologyBlock([...handoff, ...task, ...inbox], [{
        entities: [entity({ type: 'decision', name: 'd', id: 9, title: 'STILL-HERE' })], foreign: false,
      }], 'p', DEFAULT_TOPOLOGY_BUDGET);
      const text = lines.join('\n');
      expect(text.length).toBeLessThanOrEqual(DEFAULT_TOPOLOGY_BUDGET.maxChars);
      expect(lines.slice(0, handoff.length + task.length)).toEqual([...handoff, ...task]);
      const cut = text.match(/- … \((\d+) more lines? of session state not shown here, to stay within the memory budget; unread messages among them stay pending until their intake is recorded\)/);
      expect(cut).not.toBeNull();
      const shownInbox = lines.filter((l) => l.includes('message waiting')).length;
      expect(shownInbox + Number(cut![1])).toBe(inbox.length);
      expect(text).toContain('STILL-HERE');
      // Under the cap nothing is touched.
      expect(assembleTopologyBlock(task, [], 'p')).toEqual(task);
    });

    it('bounds the displayed task state, keeps its first line, and says where it was cut', () => {
      const short = ['Task state for "p":', '- goal: ship', '- next: test'];
      expect(boundTaskStateLines(short)).toEqual(short);
      expect(boundTaskStateLines([])).toEqual([]);

      const huge = ['Task state for "p":', `- goal: ${'😀'.repeat(2000)}`, ...Array.from({ length: 40 }, (_, i) => `- step ${i}: ${'x'.repeat(100)}`)];
      const out = boundTaskStateLines(huge);
      expect(out[0]).toBe(huge[0]);
      expect(out.join('\n').length).toBeLessThanOrEqual(TASK_STATE_DISPLAY_MAX_CHARS);
      expect(out.at(-1)).toContain('memesh task');
      expect(out.join('\n')).not.toMatch(LONE_SURROGATE);
      for (const line of out) expect(line.length).toBeLessThanOrEqual(320);

      // A state that fits whole is shown whole: no room is held back for a cut line it does not need.
      // The last line is shorter than the cut line would be, so reserving room for one drops it.
      const fits = ['Task state for "p":', ...Array.from({ length: 4 }, (_, i) => `- f${i}: ${'z'.repeat(284)}`), '- x'];
      expect(fits.join('\n').length).toBeLessThanOrEqual(TASK_STATE_DISPLAY_MAX_CHARS);
      expect(fits.slice(0, -1).join('\n').length + 70).toBeGreaterThan(TASK_STATE_DISPLAY_MAX_CHARS);
      expect(boundTaskStateLines(fits)).toEqual(fits);

      // A single long line after the heading is clipped, not dropped.
      const one = boundTaskStateLines(['Task state for "p":', `- goal: ${'y'.repeat(900)}`]);
      expect(one).toHaveLength(2);
      expect(one[1].endsWith('…')).toBe(true);
    });
  });
});
