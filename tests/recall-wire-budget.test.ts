/**
 * #631/#632 — the 32 KiB agent-response promise must include relations and
 * conflicts, not merely observations/tags.  These are deliberately wire tests:
 * the CLI executes built dist and MCP uses the SDK over the built stdio server.
 * They therefore run only after the owner has rebuilt the candidate dist.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { openDatabase, closeDatabase, getDatabase } from '../src/db.js';
import { KnowledgeGraph } from '../src/knowledge-graph.js';
import { RECALL_RESPONSE_MAX_BYTES } from '../src/core/recall-agent-view.js';
import { buildIsolatedRuntimeEnv } from '../scripts/lib/isolated-env.mjs';
import { removeTempDir } from './helpers/temp-dir.js';

const CLI = path.resolve('dist/transports/cli/cli.js');
const MCP = path.resolve('dist/mcp/server.js');
const TARGETS = 120;
const CONFLICT_MEMORIES = 20;

type RecallEnvelope = {
  entities: Array<{
    id: number; name: string; observations: string[]; relations?: unknown[]; reference?: string;
    truncated?: { relations?: { shown: number; total: number } };
  }>;
  results?: Array<{ id: number; status: string; reference?: string }>;
  retrieval: { mode: string; match_strategy?: string };
  conflicts?: string[];
  conflicts_omitted?: { shown: number; total: number };
  truncated?: true;
};

function envFor(runtime: string) {
  return {
    ...buildIsolatedRuntimeEnv({ PATH: process.env.PATH ?? path.dirname(process.execPath) }, {
      runtimeHome: runtime,
      memeshDir: runtime,
      dbPath: path.join(runtime, 'memory.db'),
    }),
    MEMESH_AUTO_UPDATE: 'off',
    MEMESH_AUTO_CAPTURE: 'false',
  };
}

function seed(runtime: string, populate: (graph: KnowledgeGraph) => void) {
  const dbPath = path.join(runtime, 'memory.db');
  openDatabase(dbPath);
  try { populate(new KnowledgeGraph(getDatabase())); }
  finally { closeDatabase(); }
}

function id(name: string): number {
  return (getDatabase().prepare('SELECT id FROM entities WHERE name = ?').get(name) as { id: number }).id;
}

function stdoutBytes(text: string) {
  return Buffer.byteLength(text, 'utf8');
}

describe('built recall response budgets (#631/#632)', () => {
  const runtimes: string[] = [];
  afterEach(() => {
    while (runtimes.length) removeTempDir(runtimes.pop()!);
  });

  it('CLI and MCP keep the matching entity body and id while bounding a large relation list', async () => {
    const runtime = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-recall-wire-cli-')));
    runtimes.push(runtime);
    fs.writeFileSync(path.join(runtime, 'config.json'), JSON.stringify({ updateCheck: false }));
    const root = 'relation-root';
    seed(runtime, graph => {
      // CLI's ID selector scopes itself to its real cwd project. Keep this
      // fixture unprojected so the built CLI can see it without borrowing a
      // fake project identity from the test process.
      graph.createEntity(root, 'note', { observations: ['stable CLI body'] });
      for (let i = 0; i < TARGETS; i++) {
        const target = `visible-relation-${String(i).padStart(3, '0')}-${'r'.repeat(360)}`;
        graph.createEntity(target, 'note');
        graph.createRelation(root, target, 'related_to');
      }
      // This relation must remain hidden to a project-bound recall; byte caps
      // must never turn a foreign endpoint into visible metadata.
      graph.createEntity('foreign-relation-secret', 'note', { tags: ['project:other'] });
      graph.createRelation(root, 'foreign-relation-secret', 'related_to');
    });
    openDatabase(path.join(runtime, 'memory.db'));
    const rootId = id(root);
    closeDatabase();

    const run = spawnSync(process.execPath, [CLI, 'recall', '--ids', String(rootId), '--json'], {
      cwd: runtime, env: envFor(runtime), encoding: 'utf8', timeout: 30000,
    });
    expect(run.status, run.stderr).toBe(0);
    expect(stdoutBytes(run.stdout)).toBeLessThanOrEqual(RECALL_RESPONSE_MAX_BYTES);
    const recalled = JSON.parse(run.stdout) as RecallEnvelope;
    const entity = recalled.entities[0];
    expect(entity, `CLI response was ${stdoutBytes(run.stdout)} UTF-8 bytes`).toMatchObject({ id: rootId, name: root, observations: ['stable CLI body'] });
    expect(entity.truncated?.relations).toEqual({ shown: expect.any(Number), total: TARGETS });
    expect(entity.truncated!.relations!.shown).toBeGreaterThan(0);
    expect(entity.truncated!.relations!.shown).toBeLessThan(TARGETS);
    expect(entity.relations).toHaveLength(entity.truncated!.relations!.shown);
    expect(JSON.stringify(recalled)).not.toContain('foreign-relation-secret');
    expect(recalled.truncated).toBe(true);

    const client = new Client({ name: 'relation-wire-budget-test', version: '1' });
    const transport = new StdioClientTransport({ command: process.execPath, args: [MCP], cwd: runtime, env: envFor(runtime), stderr: 'pipe' });
    try {
      await client.connect(transport, { timeout: 30000 });
      const response = await client.callTool({ name: 'recall', arguments: { ids: [rootId] } }, undefined, { timeout: 30000 });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      const text = (response.content as Array<{ text?: string }>)[0]?.text ?? '';
      expect(stdoutBytes(text)).toBeLessThanOrEqual(RECALL_RESPONSE_MAX_BYTES);
      const mcp = JSON.parse(text) as RecallEnvelope;
      expect(mcp.entities[0]).toMatchObject({ id: rootId, name: root, observations: ['stable CLI body'] });
      expect(mcp.entities[0].truncated?.relations).toEqual({ shown: expect.any(Number), total: TARGETS });
      expect(JSON.stringify(mcp)).not.toContain('foreign-relation-secret');
    } finally {
      await client.close();
      await transport.close();
    }
  });

  it('MCP stdio caps conflicts and returns bounded recall references', async () => {
    const runtime = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-recall-wire-mcp-')));
    runtimes.push(runtime);
    fs.writeFileSync(path.join(runtime, 'config.json'), JSON.stringify({ updateCheck: false }));
    const names: string[] = [];
    seed(runtime, graph => {
      graph.createEntity('ordinary-wire-memory', 'note', { observations: ['ordinary body'], tags: ['project:wire'] });
      for (let i = 0; i < CONFLICT_MEMORIES; i++) {
        const name = `conflict-${String(i).padStart(2, '0')}-${'c'.repeat(180)}`;
        names.push(name);
        graph.createEntity(name, 'note', { observations: [`conflict body ${i}`] });
      }
      for (let from = 0; from < names.length; from++) {
        for (let to = from + 1; to < names.length; to++) graph.createRelation(names[from], names[to], 'contradicts');
      }
    });
    openDatabase(path.join(runtime, 'memory.db'));
    const ids = names.map(id);
    closeDatabase();

    const client = new Client({ name: 'recall-wire-budget-test', version: '1' });
    const transport = new StdioClientTransport({ command: process.execPath, args: [MCP], cwd: runtime, env: envFor(runtime), stderr: 'pipe' });
    const recall = async (arguments_: Record<string, unknown>) => {
      const response = await client.callTool({ name: 'recall', arguments: arguments_ }, undefined, { timeout: 30000 });
      expect(response.isError, JSON.stringify(response)).not.toBe(true);
      const text = (response.content as Array<{ text?: string }>)[0]?.text ?? '';
      expect(stdoutBytes(text)).toBeLessThanOrEqual(RECALL_RESPONSE_MAX_BYTES);
      return JSON.parse(text) as RecallEnvelope;
    };
    try {
      await client.connect(transport, { timeout: 30000 });
      const { tools } = await client.listTools();
      for (const name of ['remember', 'recall', 'learn', 'task_state', 'briefing']) {
        expect(tools.find((tool) => tool.name === name)?.inputSchema.properties?.project).toMatchObject({
          description: expect.stringMatching(/^Full project ID from the .*briefing.*project:<id>/),
        });
      }
      for (const args of [{ name: 'missing-wire-memory' }, { name: 'missing-wire-memory', observation: 'absent' }]) {
        const miss = await client.callTool({ name: 'forget', arguments: args });
        expect(miss.isError).toBe(true);
        expect((miss.content as Array<{ text?: string }>)[0]?.text).toMatch(/recall.*exact.*name/);
      }
      const ordinary = await recall({ query: 'ordinary-wire-memory', project: 'wire' });
      expect(ordinary.entities).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: 'ordinary-wire-memory', observations: ['ordinary body'] }),
      ]));
      expect(ordinary.truncated).toBeUndefined();
      expect(ordinary.conflicts_omitted).toBeUndefined();
      expect(ordinary.entities[0].reference).toBe(`[mem:${ordinary.entities[0].id}]`);
      expect(ordinary.results).toBeUndefined();
      expect(ordinary.retrieval).toMatchObject({ mode: 'fts', match_strategy: 'any_term' });
      const recent = await recall({ project: 'wire', limit: 5 });
      expect(recent.entities.length).toBeGreaterThan(0);
      expect(recent.retrieval).toMatchObject({ match_strategy: 'recent' });
      for (const entity of recent.entities) expect(entity.reference).toBe(`[mem:${entity.id}]`);

      const capped = await recall({ ids, project: 'wire' });
      expect(capped.retrieval).toEqual({ mode: 'ids', degraded: false, truncated: false });
      expect(capped.results?.[0]).toEqual({ id: ids[0], status: 'found', reference: `[mem-fetched:${ids[0]}]` });
      expect(capped.entities[0].reference).toBeUndefined();
      expect(capped.entities[0]).toMatchObject({ id: ids[0], name: names[0], observations: ['conflict body 0'] });
      // Candidate bodies are deliberately short.  The wire cap must remove
      // bulky relation/conflict metadata, not discard one of these requested
      // memories merely because it participates in many contradictions.
      expect(capped.entities.map(entity => entity.observations[0]))
        .toEqual(Array.from({ length: CONFLICT_MEMORIES }, (_, i) => `conflict body ${i}`));
      expect(capped.conflicts_omitted, 'MCP response bytes are asserted by recall() before this shape check')
        .toEqual({ shown: expect.any(Number), total: (CONFLICT_MEMORIES * (CONFLICT_MEMORIES - 1)) / 2 });
      // Under a relation-heavy but otherwise valid result, preserving all
      // requested entities can leave no room for a conflict string.  Zero is
      // truthful here; the required signal is the omitted total, not a fake
      // partial conflict line.
      expect(capped.conflicts_omitted!.shown).toBeGreaterThanOrEqual(0);
      expect(capped.conflicts_omitted!.shown).toBeLessThan(capped.conflicts_omitted!.total);
      expect(capped.conflicts ?? []).toHaveLength(capped.conflicts_omitted!.shown);
      expect(capped.truncated).toBe(true);

      const cli = spawnSync(process.execPath, [CLI, 'recall', 'conflict', '--limit', String(CONFLICT_MEMORIES), '--json'], {
        cwd: runtime, env: envFor(runtime), encoding: 'utf8', timeout: 30000,
      });
      expect(cli.status, cli.stderr).toBe(0);
      expect(stdoutBytes(cli.stdout)).toBeLessThanOrEqual(RECALL_RESPONSE_MAX_BYTES);
      const cliResult = JSON.parse(cli.stdout) as RecallEnvelope;
      expect(cliResult.retrieval).toMatchObject({ mode: 'fts', match_strategy: 'any_term' });
      expect(cliResult.entities.map(entity => entity.observations[0]).sort())
        .toEqual(Array.from({ length: CONFLICT_MEMORIES }, (_, i) => `conflict body ${i}`).sort());
      for (const entity of cliResult.entities) expect(entity.reference).toBe(`[mem:${entity.id}]`);
      expect(cliResult.conflicts_omitted).toEqual({ shown: expect.any(Number), total: (CONFLICT_MEMORIES * (CONFLICT_MEMORIES - 1)) / 2 });
      expect(cliResult.conflicts ?? []).toHaveLength(cliResult.conflicts_omitted!.shown);
      expect(cliResult.truncated).toBe(true);
    } finally {
      await client.close();
      await transport.close();
    }
  }, 60000);
});
