/**
 * Over the real stdio server: task_state with no `project` is bound by the
 * launch root (MEMESH_PROJECT_ROOT) or by the client's workspace root, and is
 * refused when neither binds it. The server runs in an unrelated directory, so
 * a pass cannot come from its own cwd.
 */
import { it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ListRootsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { getProjectName } from '../../src/core/paths.js';
import { openDatabase, closeDatabase } from '../../src/db.js';
import { ingestNoteDirectory } from '../../src/core/note-ingest.js';
import { projectLabel } from '../../src/core/work-topology.js';
import { removeTempDir } from '../helpers/temp-dir.js';

const server = fileURLToPath(new URL('../../dist/mcp/server.js', import.meta.url));

async function session(runtime: string, extraEnv: Record<string, string>, roots: string[] | 'throws' | 'hangs' | null) {
  const env = {
    HOME: runtime, USERPROFILE: runtime, MEMESH_DIR: runtime,
    MEMESH_DB_PATH: path.join(runtime, 'memory.db'),
    MEMESH_AUTO_UPDATE: '0',
    PATH: path.dirname(process.execPath),
    ...extraEnv,
  };
  const client = new Client({ name: 'project-context-test', version: '1' }, roots ? { capabilities: { roots: {} } } : undefined);
  if (roots === 'throws') client.setRequestHandler(ListRootsRequestSchema, async () => { throw new Error('raw client diagnostic'); });
  else if (roots === 'hangs') client.setRequestHandler(ListRootsRequestSchema, () => new Promise<never>(() => {}));
  else if (roots) client.setRequestHandler(ListRootsRequestSchema, async () => ({ roots: roots.map(r => ({ uri: pathToFileURL(r).href })) }));
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(runtime, 'server-cwd-')));
  const transport = new StdioClientTransport({ command: process.execPath, args: [server], cwd, env, stderr: 'pipe' });
  let diagnostics = '';
  transport.stderr?.on('data', (chunk) => { diagnostics += String(chunk); });
  await client.connect(transport);
  const tool = async (name: string, args: Record<string, unknown>) => {
    const r = await client.callTool({ name, arguments: args }, undefined, { timeout: 30000 });
    return { isError: r.isError === true, text: (r.content as Array<{ text?: string }>)[0]?.text ?? '' };
  };
  const call = (args: Record<string, unknown>) => tool('task_state', args);
  return { client, call, tool, diagnostics: () => diagnostics };
}

it('task_state without a project follows the launch root, then the workspace root, and is refused when unbound', async () => {
  const runtime = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-mcp-ctx-')));
  const a = fs.realpathSync(fs.mkdtempSync(path.join(runtime, 'project-a-')));
  const b = fs.realpathSync(fs.mkdtempSync(path.join(runtime, 'project-b-')));
  try {
    const launched = await session(runtime, { MEMESH_PROJECT_ROOT: a }, null);
    try {
      const write = await launched.call({ goal: 'ship A' });
      expect(write.isError, write.text).toBe(false);
    } finally { await launched.client.close(); }

    const rooted = await session(runtime, {}, [b]);
    try {
      expect((await rooted.call({ goal: 'ship B' })).isError).toBe(false);
      // Read back by explicit project: each goal landed in its own project.
      expect(JSON.parse((await rooted.call({ project: getProjectName(a) })).text).state.goal).toBe('ship A');
      expect(JSON.parse((await rooted.call({ project: getProjectName(b) })).text).state.goal).toBe('ship B');
    } finally { await rooted.client.close(); }

    const unbound = await session(runtime, {}, null);
    try {
      const refused = await unbound.call({ goal: 'nowhere' });
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(/^workspace_unavailable: /);
    } finally { await unbound.client.close(); }

    // Roots advertised but not returned: the launch root alone does not bind.
    const unreadable = await session(runtime, { MEMESH_PROJECT_ROOT: a }, 'throws');
    try {
      const refused = await unreadable.call({ goal: 'overwrite A' });
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(/^workspace_unavailable: .*did not return them/);
      expect(JSON.parse((await unreadable.call({ project: getProjectName(a) })).text).state.goal).toBe('ship A');
    } finally { await unreadable.client.close(); }
    // stdout replies and stderr diagnostics travel on separate pipes.
    expect(unreadable.diagnostics()).toContain('roots/list failed');
    expect(unreadable.diagnostics()).not.toContain('raw client diagnostic');
    expect(unreadable.diagnostics().match(/roots\/list failed/g)).toHaveLength(1);

    const timedOut = await session(runtime, { MEMESH_PROJECT_ROOT: a }, 'hangs');
    try {
      const refused = await timedOut.call({ goal: 'overwrite A while roots are unavailable' });
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(/^workspace_unavailable: .*did not return them/);
    } finally { await timedOut.client.close(); }
    expect(timedOut.diagnostics()).toContain('roots/list timed out');

    const conflicting = await session(runtime, { MEMESH_PROJECT_ROOT: a }, [b]);
    try {
      const refused = await conflicting.call({ goal: 'either' });
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(/^workspace_ambiguous: .*MEMESH_PROJECT_ROOT/);
    } finally { await conflicting.client.close(); }
  } finally {
    removeTempDir(runtime);
  }
}, 120000);

it('learn and a default recall follow the bound project, survive a restart, and are refused when unbound', async () => {
  const runtime = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-mcp-ctx-')));
  const a = fs.realpathSync(fs.mkdtempSync(path.join(runtime, 'project-a-')));
  const b = fs.realpathSync(fs.mkdtempSync(path.join(runtime, 'project-b-')));
  const names = (text: string) => (JSON.parse(text).entities as Array<{ name: string }>).map(e => e.name).sort();
  // A lesson is shared by every project: other projects' sessions see it too.
  const notLesson = (n: string) => !n.startsWith('lesson-');
  const hasLessonOfA = (list: string[]) => list.some(n => n.startsWith(`lesson-${getProjectName(a)}-`));
  const privateTopic = 'Synthetic violet rehearsal';
  const checkTopic = async (host: Awaited<ReturnType<typeof session>>, visible: boolean) => {
    const recall = await host.tool('recall', { query: 'violet' });
    const topics = await host.tool('user_patterns', { categories: ['strengths'] });
    expect(recall.isError || topics.isError).toBe(false);
    expect(recall.text.includes(privateTopic)).toBe(visible);
    expect(topics.text.includes(privateTopic)).toBe(visible);
  };
  try {
    const notes = fs.mkdtempSync(path.join(runtime, 'notes-'));
    fs.writeFileSync(path.join(notes, 'decision.md'), [
      '---', 'name: violet-note', 'description: ' + privateTopic, 'metadata:', '  type: decision',
      '---', 'Why: Rehearse this decision within the project.',
    ].join('\n'));
    openDatabase(path.join(runtime, 'memory.db'));
    try { ingestNoteDirectory({ dir: notes, trusted: true, project: getProjectName(a) }); }
    finally { closeDatabase(); }
    const seed = await session(runtime, { MEMESH_PROJECT_ROOT: a }, null);
    try {
      for (const [name, extra] of [
        ['zebra-a', { tags: [`project:${getProjectName(a)}`] }],
        ['zebra-b', { tags: [`project:${getProjectName(b)}`] }],
        ['zebra-global', { namespace: 'global' }],
      ] as const) {
        const r = await seed.tool('remember', { name, type: 'fact', observations: [`${name} stripes`], ...extra });
        expect(r.isError, r.text).toBe(false);
      }
      const learned = await seed.tool('learn', { error: 'zebra lesson broke', fix: 'zebra lesson fixed' });
      expect(learned.isError, learned.text).toBe(false);
    } finally { await seed.client.close(); }

    // A new server process bound to A reads what the previous one wrote.
    const inA = await session(runtime, {}, [a]);
    try {
      await checkTopic(inA, true);
      const hits = names((await inA.tool('recall', { query: 'zebra' })).text);
      expect(hits.filter(n => !n.startsWith('lesson-'))).toEqual(['zebra-a', 'zebra-global']);
      expect(hits.some(n => n.startsWith(`lesson-${getProjectName(a)}-`))).toBe(true);
    } finally { await inA.client.close(); }

    const inB = await session(runtime, { MEMESH_PROJECT_ROOT: b }, null);
    try {
      await checkTopic(inB, false);
      const seenByB = names((await inB.tool('recall', { query: 'zebra' })).text);
      expect(seenByB.filter(notLesson)).toEqual(['zebra-b', 'zebra-global']);
      expect(hasLessonOfA(seenByB)).toBe(true);
      // Blank selectors, as Gemini CLI sends them, take the same bound path.
      for (const blank of [{ tag: null, cross_project: null }, { tag: '' }]) {
        const r = await inB.tool('recall', { query: 'zebra', ...blank });
        expect(r.isError, r.text).toBe(false);
        expect(names(r.text).filter(notLesson)).toEqual(['zebra-b', 'zebra-global']);
      }
      expect(names((await inB.tool('recall', { query: 'zebra', tag: `project:${getProjectName(a)}` })).text)).toContain('zebra-a');
    } finally { await inB.client.close(); }

    const unbound = await session(runtime, {}, null);
    try {
      const all = () => unbound.tool('recall', { cross_project: true, include_archived: true, limit: 100 });
      await checkTopic(unbound, false);
      const before = names((await all()).text);
      // Unbound, a default recall searches memories with no project and global ones, and says so.
      for (const blank of [{}, { tag: '' }]) {
        const recall = await unbound.tool('recall', { query: 'zebra', ...blank });
        expect(recall.isError, recall.text).toBe(false);
        expect(names(recall.text).filter(notLesson)).toEqual(['zebra-global']);
        expect(hasLessonOfA(names(recall.text))).toBe(true);
        expect(JSON.parse(recall.text).scope.project).toBeNull();
      }
      const learn = await unbound.tool('learn', { error: 'unbound lesson', fix: 'nowhere' });
      expect(learn.isError).toBe(true);
      expect(learn.text).toMatch(/^workspace_unavailable: .*MEMESH_PROJECT_ROOT/);
      expect(names((await all()).text)).toEqual(before);
    } finally { await unbound.client.close(); }
  } finally {
    removeTempDir(runtime);
  }
}, 120000);

it('bound projects keep same-name memories separate and ordinary user-requested forget works', async () => {
  const runtime = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-mcp-ctx-')));
  const a = fs.realpathSync(fs.mkdtempSync(path.join(runtime, 'project-a-')));
  const b = fs.realpathSync(fs.mkdtempSync(path.join(runtime, 'project-b-')));
  const entities = (text: string) => JSON.parse(text).entities as Array<{ name: string; tags: string[]; type: string; title: string | null; observations: string[]; metadata: unknown; confidence: number; namespace: string }>;
  try {
    const writeA = await session(runtime, { MEMESH_PROJECT_ROOT: a }, null);
    try {
      const r = await writeA.tool('remember', { name: 'okapi-decision', type: 'decision', why: 'a fixed choice for this case; revisit if it changes', observations: ['okapi stripes are for A'] });
      expect(r.isError, r.text).toBe(false);
      const detail = await writeA.tool('remember', { name: 'okapi-detail', type: 'fact', observations: ['okapi stripes detail of A'] });
      expect(detail.isError, detail.text).toBe(false);
    } finally { await writeA.client.close(); }

    // A new server process, bound to A by its workspace root this time.
    const readA = await session(runtime, {}, [a]);
    try {
      const hits = entities((await readA.tool('recall', { query: 'okapi' })).text);
      expect(hits.map(e => e.name).sort()).toEqual(['okapi-decision', 'okapi-detail']);
      expect(hits[0].tags).toContain(`project:${getProjectName(a)}`);
    } finally { await readA.client.close(); }

    const inB = await session(runtime, { MEMESH_PROJECT_ROOT: b }, null);
    try {
      // B sees A's decision (shared, with its project named) and not A's detail.
      const seenByB = entities((await inB.tool('recall', { query: 'okapi' })).text);
      expect(seenByB.map(e => e.name)).toEqual(['okapi-decision']);
      expect(seenByB[0].tags).toContain(`project:${getProjectName(a)}`);
      const across = entities((await inB.tool('recall', { query: 'okapi', cross_project: true })).text);
      expect(across).toHaveLength(2);
      expect(across.map(e => e.name).sort()).toEqual(['okapi-decision', 'okapi-detail']);
      expect(across[0].tags).toContain(`project:${getProjectName(a)}`);

      // Content only: reading through recall itself bumps access counts.
      const all = async () => entities((await inB.tool('recall', { cross_project: true, include_archived: true, limit: 100 })).text)
        .map(({ name, type, title, observations, tags, metadata, confidence, namespace }) => ({ name, type, title, observations, tags, metadata, confidence, namespace }));
      const before = await all();
      const stored = await inB.tool('remember', { name: 'okapi-decision', type: 'decision', why: 'a fixed choice for this case; revisit if it changes', observations: ['B has an independent decision'] });
      expect(stored.isError, stored.text).toBe(false);
      const localName = `okapi-decision@${getProjectName(b)}`;
      expect(JSON.parse(stored.text)).toMatchObject({ stored: true, name: localName });
      const appended = await inB.tool('remember', { name: 'okapi-decision', observations: ['B appends locally'] });
      expect(appended.isError, appended.text).toBe(false);
      expect(JSON.parse(appended.text).name).toBe(localName);
      const after = await all();
      expect(after.filter(e => e.name !== localName)).toEqual(before);
      expect(after.find(e => e.name === localName)).toMatchObject({
        observations: ['B has an independent decision', 'Why: a fixed choice for this case; revisit if it changes', 'B appends locally'],
        tags: [`project:${getProjectName(b)}`],
      });

      // An explicitly named memory is forgettable without a local namesake.
      const foreignForget = await inB.tool('forget', { name: 'okapi-detail' });
      expect(foreignForget.isError, foreignForget.text).toBe(false);
      expect(JSON.parse(foreignForget.text)).toMatchObject({ archived: true, name: 'okapi-detail' });
      // With a local namesake, the original name resolves to B's own row.
      const localForget = await inB.tool('forget', { name: 'okapi-decision' });
      expect(localForget.isError, localForget.text).toBe(false);
      expect(JSON.parse(localForget.text)).toMatchObject({ archived: true, name: localName });
      const remaining = entities((await inB.tool('recall', { cross_project: true })).text);
      expect(remaining.map(e => e.name)).toEqual(['okapi-decision']);
      expect(remaining[0]).toMatchObject(before.find(e => e.name === 'okapi-decision')!);
    } finally { await inB.client.close(); }

    const unbound = await session(runtime, {}, null);
    try {
      const forgotten = await unbound.tool('forget', { name: 'okapi-decision' });
      expect(forgotten.isError, forgotten.text).toBe(false);
      expect(JSON.parse(forgotten.text)).toMatchObject({ archived: true, name: 'okapi-decision' });
      const refused = await unbound.tool('remember', { name: 'nowhere', type: 'fact', observations: ['x'] });
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(/^workspace_unavailable: /);
    } finally { await unbound.client.close(); }
  } finally {
    removeTempDir(runtime);
  }
}, 120000);

// #511 over the real server: a `project:<plain name>` tag on a call that names no
// `project` is stored as the bound project's id and reported in `retagged`. The
// server used to skip the binding whenever any `project:` tag was present, so
// the tag reached the core with no project to compare against and was stored as
// written, under a project no briefing for this repository reads.
it('remember with only a project:<plain name> tag stores the bound project id and reports retagged; another project\'s tag and an empty tag are not rewritten', async () => {
  const runtime = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-mcp-ctx-')));
  const a = fs.realpathSync(fs.mkdtempSync(path.join(runtime, 'project-a-')));
  const id = getProjectName(a);
  const plain = projectLabel(id);
  // Without a `~hash` suffix there is nothing to rewrite and this test proves nothing.
  expect(plain, 'the fixture project id has no hash suffix').not.toBe(id);
  const tagsOf = async (s: Awaited<ReturnType<typeof session>>, name: string) => {
    const r = await s.tool('recall', { query: name, cross_project: true, include_archived: true });
    return (JSON.parse(r.text).entities as Array<{ name: string; tags: string[] }>).find(e => e.name === name)?.tags;
  };
  try {
    const bound = await session(runtime, { MEMESH_PROJECT_ROOT: a }, null);
    try {
      const tagOnly = await bound.tool('remember', { name: 'tagonly', type: 'fact', observations: ['tagonly stripes'], tags: [`project:${plain}`] });
      expect(tagOnly.isError, tagOnly.text).toBe(false);
      expect(JSON.parse(tagOnly.text).retagged).toEqual({ from: `project:${plain}`, to: `project:${id}` });
      expect(await tagsOf(bound, 'tagonly')).toEqual([`project:${id}`]);

      // A tag that names a different project keeps its existing behaviour: stored as written.
      const other = await bound.tool('remember', { name: 'othertag', type: 'fact', observations: ['othertag stripes'], tags: ['project:some-other-repo'] });
      expect(other.isError, other.text).toBe(false);
      expect(JSON.parse(other.text).retagged).toBeUndefined();
      expect(await tagsOf(bound, 'othertag')).toEqual(['project:some-other-repo']);

      // An empty `project:` tag names nothing: the write is refused, not stored under an empty project.
      const empty = await bound.tool('remember', { name: 'emptytag', type: 'fact', observations: ['emptytag stripes'], tags: ['project:'] });
      expect(empty.isError, empty.text).toBe(true);
      expect(await tagsOf(bound, 'emptytag')).toBeUndefined();
    } finally { await bound.client.close(); }

    // Unbound, the empty tag cannot stand in for a project either.
    const unbound = await session(runtime, {}, null);
    try {
      const refused = await unbound.tool('remember', { name: 'emptyunbound', type: 'fact', observations: ['x'], tags: ['project:'] });
      expect(refused.isError).toBe(true);
      expect(refused.text).toMatch(/^workspace_unavailable: /);
      // A real tag still needs no binding.
      const tagged = await unbound.tool('remember', { name: 'taggedunbound', type: 'fact', observations: ['x'], tags: [`project:${plain}`] });
      expect(tagged.isError, tagged.text).toBe(false);
      expect(JSON.parse(tagged.text).retagged).toBeUndefined();
    } finally { await unbound.client.close(); }
  } finally {
    removeTempDir(runtime);
  }
}, 120000);
