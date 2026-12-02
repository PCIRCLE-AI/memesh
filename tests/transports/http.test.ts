import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { openDatabase, closeDatabase, getDatabase } from '../../src/db.js';
import { KnowledgeGraph } from '../../src/knowledge-graph.js';
import { RECALL_RESPONSE_MAX_BYTES } from '../../src/core/recall-agent-view.js';
import { seedOversizedEntity } from '../helpers/recall-size-fixture.js';
import { installLegacyMessageSchema, seedLegacyMessage } from '../helpers/agent-session-fixture.js';

// Import the Express app (not startServer, which opens its own DB and binds a port).
// We open our own isolated DB and start the app on a random port.
import { app, startServer, __setRemoteTokenForTest, isLoopbackRequest } from '../../src/transports/http/server.js';
import { readConfig } from '../../src/core/config.js';
import { shellQuote } from '../../src/core/file-mode.js';

let tmpDir: string;
let server: ReturnType<typeof app.listen>;
let port: number;
let updateCheckPath: string;

beforeAll(async () => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-http-'));
  updateCheckPath = path.join(tmpDir, 'update-check.json');
  process.env.MEMESH_UPDATE_CHECK_PATH = updateCheckPath;
  // Point EVERY config read/write at the tmp dir. The DB was always
  // isolated (explicit path below), but the /v1/config POST tests write
  // through updateConfig(), which resolves ~/.memesh when MEMESH_DIR is
  // unset — so running this file with vitest directly (outside
  // run-tests-isolated's throwaway HOME) mutated the DEVELOPER'S REAL
  // config: sessionLimit overwritten, llm/llmFallbacks wiped by the
  // reset-to-Core-Mode test. That is exactly the class of accident
  // CLAUDE.md's "uses YOUR ~/.memesh" warning describes; isolate here so
  // the warning stops depending on which runner invoked the file.
  process.env.MEMESH_DIR = tmpDir;
  openDatabase(path.join(tmpDir, 'test.db'));

  // Bind on port 0 → OS assigns a free port
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', () => resolve());
  });
  port = (server.address() as any).port;
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
  closeDatabase();
  delete process.env.MEMESH_UPDATE_CHECK_PATH;
  delete process.env.MEMESH_DIR;
  fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

// ── Helper ───────────────────────────────────────────────────────────────────

async function req(method: string, urlPath: string, body?: unknown) {
  const url = `http://127.0.0.1:${port}${urlPath}`;
  const opts: RequestInit = {
    method,
    headers: { 'Content-Type': 'application/json' },
  };
  if (body !== undefined) opts.body = JSON.stringify(body);
  const res = await fetch(url, opts);
  return { status: res.status, body: await res.json() };
}

describe('HTTP Transport: PM analytics query validation (#541)', () => {
  it.each(['abc', '0', '-1'])('refuses invalid window=%s instead of silently using 30 days', async (window) => {
    const res = await req('GET', `/v1/analytics/pm?window=${window}`);
    expect(res.status).toBe(400);
    expect(res.body.errorCode).toBe('validation.bad-param');
  });

  it('accepts a positive whole-day window', async () => {
    expect((await req('GET', '/v1/analytics/pm?window=7')).status).toBe(200);
  });
});

// ── Body-parsing failures answer JSON, never Express's HTML error page ──────

describe('HTTP Transport: body-parsing failures', () => {
  it('malformed JSON answers 400 JSON, not an HTML stack trace', async () => {
    // The P7 audit sent `{not json` and got Express's default error page:
    // HTML, a full stack trace, and this machine's absolute paths — served
    // to remote callers under --allow-remote. Every /v1 error is JSON.
    const res = await fetch(`http://127.0.0.1:${port}/v1/remember`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{definitely not json',
    });
    expect(res.status).toBe(400);
    const text = await res.text();
    expect(text, 'the body must be JSON, not an HTML error page').not.toContain('<');
    expect(text).not.toContain('at ');
    const parsed = JSON.parse(text);
    expect(parsed.success).toBe(false);
    expect(parsed.error).toContain('not valid JSON');
    // Stable code alongside (never replacing) the prose — the dashboard
    // translates codes, scripts branch on them. English sentences are
    // not a machine contract.
    expect(parsed.errorCode).toBe('validation.bad-body');
  });

  it('a non-JSON Content-Type names the header on the hand-rolled routes too', async () => {
    // The review of the first fix found the guard only inside handlePost,
    // while /v1/recall (the single most-used endpoint), /v1/config and
    // /v1/config/test hand-roll their parsing and still emitted Zod's
    // "expected object, received undefined". One owner now; this pins the
    // busiest of the three.
    const res = await fetch(`http://127.0.0.1:${port}/v1/recall`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ query: 'anything' }),
    });
    expect(res.status).toBe(400);
    const parsed = await res.json();
    expect(String(parsed.hint ?? parsed.error)).toContain('Content-Type');
  });

  it('a non-JSON Content-Type names the header as the problem', async () => {
    // express.json() skips other content types, req.body stays undefined,
    // and the old Zod message ("expected object, received undefined") sent
    // users off to fix their body when the problem was the header.
    const res = await fetch(`http://127.0.0.1:${port}/v1/remember`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ name: 'x', type: 'test' }),
    });
    expect(res.status).toBe(400);
    const parsed = await res.json();
    expect(parsed.success).toBe(false);
    expect(String(parsed.hint ?? parsed.error), 'the message must point at Content-Type').toContain('Content-Type');
  });
});

describe('HTTP Transport: Dashboard doctor repairs', () => {
  it('applies retired-config cleanup only after explicit POST and returns a fresh readback', async () => {
    const configPath = path.join(tmpDir, 'config.json');
    fs.writeFileSync(configPath, JSON.stringify({
      llm: { apiKey: 'fixture-secret' },
      autoUpdate: 'patch',
      futureSetting: { keep: true },
    }));

    const before = await req('GET', '/v1/doctor');
    const config = before.body.data.checks.find((check: any) => check.id === 'config');
    expect(config.fixId).toBe('config-retired-settings');
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8')).llm).toBeDefined();

    const fixed = await req('POST', '/v1/doctor/fix', { id: 'config' });
    expect(fixed.status).toBe(200);
    expect(fixed.body.data.after.checks.find((check: any) => check.id === 'config')?.status).toBe('pass');
    expect(JSON.stringify(fixed.body)).not.toContain('fixture-secret');
    expect(JSON.parse(fs.readFileSync(configPath, 'utf8'))).toEqual({ autoUpdate: 'patch', futureSetting: { keep: true } });
    const backups = fs.readdirSync(tmpDir).filter((name) => name.startsWith('config.json.bak-'));
    expect(backups).toHaveLength(1);
  });
});

// ── Health ───────────────────────────────────────────────────────────────────

describe('HTTP Transport: GET /v1/health', () => {
  it('returns 200 with status ok', async () => {
    const res = await req('GET', '/v1/health');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.status).toBe('ok');
  });

  it('includes version, entity_count, and demo_entity_count', async () => {
    const res = await req('GET', '/v1/health');
    expect(typeof res.body.data.version).toBe('string');
    expect(typeof res.body.data.entity_count).toBe('number');
    expect(typeof res.body.data.demo_entity_count).toBe('number');
  });

  it('tracks demo-tagged entities across seed and reset without removing real entities', async () => {
    await req('POST', '/v1/remember', { name: 'health-real-memory', type: 'note' });
    const before = await req('GET', '/v1/health');
    expect(before.body.data.demo_entity_count).toBe(0);

    const seeded = await req('POST', '/v1/demo/seed');
    expect(seeded.status).toBe(200);
    const afterSeed = await req('GET', '/v1/health');
    expect(afterSeed.body.data.demo_entity_count).toBe(30);
    expect(afterSeed.body.data.entity_count).toBe(before.body.data.entity_count + 30);

    const reset = await req('POST', '/v1/demo/reset');
    expect(reset.status).toBe(200);
    const afterReset = await req('GET', '/v1/health');
    expect(afterReset.body.data.demo_entity_count).toBe(0);
    expect(afterReset.body.data.entity_count).toBe(before.body.data.entity_count);
  });
});

// ── Remember ─────────────────────────────────────────────────────────────────

describe('HTTP Transport: POST /v1/remember', () => {
  it('keeps the project when an archived memory is remembered again', async () => {
    const name = 'http-scoped-archive';
    const saved = await req('POST', '/v1/remember', {
      name, type: 'note', tags: ['project:http-scope', 'old-tag'], observations: ['before'],
    });
    expect(saved.status).toBe(200);
    const forgotten = await req('POST', '/v1/forget', { name });
    expect(forgotten.status).toBe(200);
    const revived = await req('POST', '/v1/remember', { name, observations: ['after'] });
    expect(revived.status).toBe(200);

    const memory = new KnowledgeGraph(getDatabase()).getEntity(name);
    expect(memory?.tags).toEqual(['project:http-scope']);
    expect(memory?.observations).toEqual(['after']);
  });

  it('stores entity and returns stored=true', async () => {
    const res = await req('POST', '/v1/remember', { name: 'http-alpha', type: 'note' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.stored).toBe(true);
    expect(res.body.data.name).toBe('http-alpha');
  });

  it('stores entity with observations', async () => {
    const res = await req('POST', '/v1/remember', {
      name: 'http-beta',
      type: 'decision',
      why: 'a fixed choice for this case; revisit if it changes',
      observations: ['Use TLS everywhere'],
    });
    expect(res.status).toBe(200);
    // The observation and the stored `Why: …`.
    expect(res.body.data.observations).toBe(2);
  });

  it('stores a decision with no why, and a later call adds the why', async () => {
    const bare = await req('POST', '/v1/remember', { name: 'http-bare-decision', type: 'decision', observations: ['Use TLS everywhere'] });
    expect(bare.status).toBe(200);
    expect(bare.body.data.observations).toBe(1);

    const stored = await req('POST', '/v1/remember', {
      name: 'http-bare-decision', type: 'decision', observations: ['Use TLS everywhere'], why: 'the proxy terminates nothing; revisit if it does',
    });
    expect(stored.status).toBe(200);
    expect(stored.body.data.observations).toBe(2);
  });

  it('stores entity with tags', async () => {
    const res = await req('POST', '/v1/remember', {
      name: 'http-gamma',
      type: 'pattern',
      tags: ['env:prod'],
    });
    expect(res.status).toBe(200);
    expect(res.body.data.tags).toBe(1);
  });

  it('a replace with no observations and no note is refused with 400 and the memory keeps its content', async () => {
    await req('POST', '/v1/remember', { name: 'http-replace-keep', type: 'note', observations: ['first fact', 'second fact'] });
    const res = await req('POST', '/v1/remember', { name: 'http-replace-keep', replace: true, title: 'Better title' });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.errorCode).toBe('validation.bad-body');
    expect(res.body.error).toMatch(/send the observations the memory already has/);
    const stored = (getDatabase().prepare('SELECT o.content FROM observations o JOIN entities e ON e.id = o.entity_id WHERE e.name = ? ORDER BY o.id').all('http-replace-keep') as Array<{ content: string }>).map(o => o.content);
    expect(stored).toEqual(['first fact', 'second fact']);
    // With the observations, the same correction goes through.
    const ok = await req('POST', '/v1/remember', { name: 'http-replace-keep', replace: true, title: 'Better title', observations: ['first fact', 'second fact'] });
    expect(ok.status).toBe(200);
    expect(ok.body.data.replaced).toBe(true);
  });

  it('stamps source_host=http on the stored entity', async () => {
    // The route wrapper injects sourceHost: 'http' — deleting that injection
    // used to leave the whole suite green. Read the stamp back out.
    await req('POST', '/v1/remember', {
      name: 'http-prov',
      type: 'note',
      observations: ['http-prov-unique-obs'],
    });
    const res = await req('POST', '/v1/recall', { query: 'http-prov-unique-obs' });
    const found = res.body.data.entities.find((e: any) => e.name === 'http-prov');
    expect(found.metadata.provenance.source_host).toBe('http');
  });
});

// ── Recall ────────────────────────────────────────────────────────────────────

describe('HTTP Transport: POST /v1/recall', () => {
  beforeAll(async () => {
    await req('POST', '/v1/remember', {
      name: 'recall-target',
      type: 'note',
      observations: ['unique-recall-obs-abc'],
    });
  });

  it('returns matching entities by query', async () => {
    const res = await req('POST', '/v1/recall', { query: 'unique-recall-obs-abc' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.entities).toBeDefined();
    expect(res.body.data.entities.length).toBeGreaterThanOrEqual(1);
    const found = res.body.data.entities.find((e: any) => e.name === 'recall-target');
    expect(found).toBeDefined();
    // R2: every recall envelope reports how it was answered.
    expect(res.body.data.retrieval.mode).toBe('fts');
    expect(res.body.data.retrieval.degraded).toBe(false);
    expect(typeof res.body.data.retrieval.truncated).toBe('boolean');
  });

  it('returns an empty array for a no-match query', async () => {
    const res = await req('POST', '/v1/recall', { query: 'no-match-xyz-999' });
    expect(res.status).toBe(200);
    expect(res.body.data.entities).toBeDefined();
    expect(Array.isArray(res.body.data.entities)).toBe(true);
    expect(res.body.data.entities).toEqual([]);
    for (const e of res.body.data.entities) {
      expect(typeof e.name).toBe('string');
      expect(typeof e.type).toBe('string');
    }
  });

  it('lists entities when no query provided', async () => {
    const res = await req('POST', '/v1/recall', {});
    expect(res.status).toBe(200);
    expect(res.body.data.entities).toBeDefined();
    expect(Array.isArray(res.body.data.entities)).toBe(true);
    expect(res.body.data.entities.length).toBeGreaterThan(0);
  });

  // #494: the size cap applies only to the agent-facing surfaces (MCP
  // `recall`, CLI `memesh recall`). The dashboard's HTTP API must stay
  // exactly as it was — same oversized fixture the MCP/CLI tests use
  // (tests/tools.test.ts, tests/cli/recall-size-caps.test.ts), proving HTTP
  // returns it whole: no per-entity cap, no file:* filtering, no `truncated`
  // / `entities_omitted` fields, and a body that CAN exceed 32 KB.
  it('#494: stays uncapped — full observations, file: tags included, no truncation fields, response can exceed 32 KB', async () => {
    seedOversizedEntity(new KnowledgeGraph(getDatabase()), 'http-recall-size-fixture', 'project:httprecallsize');

    const res = await req('POST', '/v1/recall', { tag: 'project:httprecallsize' });
    expect(res.status).toBe(200);
    const entity = res.body.data.entities.find((e: any) => e.name === 'http-recall-size-fixture');
    expect(entity, 'fixture entity must come back').toBeTruthy();

    expect(entity.observations).toHaveLength(157);
    expect(entity.tags.filter((t: string) => t.startsWith('file:'))).toHaveLength(71);
    expect(entity.truncated).toBeUndefined();
    expect(res.body.data.truncated).toBeUndefined();
    expect(res.body.data.entities_omitted).toBeUndefined();

    const bodyBytes = Buffer.byteLength(JSON.stringify(res.body));
    expect(bodyBytes, 'HTTP must NOT be capped — this fixture is deliberately over the MCP/CLI 32 KB cap').toBeGreaterThan(RECALL_RESPONSE_MAX_BYTES);
  });
});

// ── Get single entity ────────────────────────────────────────────────────────

describe('HTTP Transport: GET /v1/entities/:name', () => {
  beforeAll(async () => {
    await req('POST', '/v1/remember', { name: 'entity-lookup', type: 'test' });
  });

  it('returns entity by name', async () => {
    const res = await req('GET', '/v1/entities/entity-lookup');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.name).toBe('entity-lookup');
  });

  it('returns 404 for missing entity', async () => {
    const res = await req('GET', '/v1/entities/no-such-entity-xyz');
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
  });

  it('shows a credential stored before redaction masked, in the list and the detail, and leaves the row as stored (#523)', async () => {
    // Assembled at runtime so no line in the repository looks like a credential.
    const password = 'hunter2hunter2';
    const url = ['postgres://appuser', `${password}@db:5432/app`].join(':');
    const token = ['token', 'abc123abc123abc123'].join('=');
    // A version whose key header is in its title and its body in an observation:
    // only masking the version as one set hides the body.
    const keyHeader = ['-----BEGIN', 'RSA PRIVATE KEY-----'].join(' ');
    const keyBody = 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7';
    // A guard pattern that itself looks like a credential, so keeping it as
    // given is visible.
    const guardPattern = 'api_key=[A-Za-z0-9_-]+';
    const db = getDatabase();
    // Raw SQL: every writer redacts now, so only a row written this way holds the text.
    const metadata = JSON.stringify({
      note: `see ${token}`,
      guard: { pattern: guardPattern, message: `never commit ${token}` },
      replaced_history: [
        { replaced_at: '2026-01-01T00:00:00.000Z', title: `old ${token}`, observations: [`was ${url}`], tags: [] },
        { replaced_at: '2026-01-02T00:00:00.000Z', title: keyHeader, observations: [keyBody], tags: [] },
      ],
    });
    const id = Number(db.prepare("INSERT INTO entities (name, type, title, metadata) VALUES ('legacy-shown', 'note', ?, ?)").run(`db ${token}`, metadata).lastInsertRowid);
    db.prepare('INSERT INTO observations (entity_id, content) VALUES (?, ?)').run(id, `primary is ${url}`);
    const stored = () => JSON.stringify([
      db.prepare("SELECT title, metadata FROM entities WHERE name = 'legacy-shown'").get(),
      db.prepare('SELECT content FROM observations WHERE entity_id = ?').all(id),
    ]);
    const before = stored();

    const detail = await req('GET', '/v1/entities/legacy-shown');
    expect(detail.status).toBe(200);
    const list = await req('GET', '/v1/entities?limit=5000&status=all');
    const listed = (list.body.data as Array<{ name: string }>).find((e) => e.name === 'legacy-shown');
    expect(listed, 'the list carries the memory').toBeTruthy();
    for (const shown of [detail.body.data, listed]) {
      const text = JSON.stringify(shown);
      expect(text).not.toContain(password);
      expect(text).not.toContain('abc123abc123');
      expect(text).not.toContain(keyBody);
      expect(shown.title).toBe('db ***REDACTED***');
      expect(shown.observations).toEqual(['primary is ***REDACTED***db:5432/app']);
      expect(shown.metadata.replaced_history[0].observations).toEqual(['was ***REDACTED***db:5432/app']);
      expect(shown.metadata.replaced_history[0].replaced_at).toBe('2026-01-01T00:00:00.000Z');
      // A guard's pattern is a matcher, not content: kept as given.
      expect(shown.metadata.guard.pattern).toBe(guardPattern);
    }
    expect(stored()).toBe(before);
  });
});

// ── List entities ─────────────────────────────────────────────────────────────

describe('HTTP Transport: GET /v1/entities', () => {
  it('returns list of entities', async () => {
    const res = await req('GET', '/v1/entities');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(Array.isArray(res.body.data)).toBe(true);
  });

  it('respects limit query param', async () => {
    const res = await req('GET', '/v1/entities?limit=1');
    expect(res.status).toBe(200);
    expect(res.body.data.length).toBeLessThanOrEqual(1);
  });
});

describe('HTTP Transport: GET /v1/entities paging and ?project=', () => {
  const names = (res: { body: { data: Array<{ name: string }> } }) => res.body.data.map((e) => e.name);

  beforeAll(async () => {
    for (const n of ['pg-a-1', 'pg-a-2', 'pg-a-3']) {
      await req('POST', '/v1/remember', { name: n, type: 'note', tags: ['project:pg-proj'] });
    }
    await req('POST', '/v1/remember', { name: 'pg-a-arch', type: 'note', tags: ['project:pg-proj'] });
    await req('POST', '/v1/forget', { name: 'pg-a-arch' });
    await req('POST', '/v1/remember', { name: 'pg-b-1', type: 'note', tags: ['project:pg-other'] });
    // Named like pg-proj's lesson, but tagged to another project: the tag wins.
    await req('POST', '/v1/remember', { name: 'lesson-pg-proj-config-error', type: 'lesson_learned', tags: ['project:pg-other'] });
    // No project tag at all: the name says which project it belongs to.
    await req('POST', '/v1/remember', { name: 'lesson-pg-heur-config-error', type: 'lesson_learned' });
    // A project whose name begins with another's: an exact tag match keeps them apart.
    await req('POST', '/v1/remember', { name: 'pg-c-1', type: 'note', tags: ['project:pg-proj-2'] });
    // S2 retains the old handoff entity as an ordinary project memory.
    await req('POST', '/v1/remember', { name: 'session-handoff:pg-proj', type: 'session-handoff', tags: ['project:pg-proj'] });
    // A one-character name is not a project (the chips never read one out of a lesson name).
    await req('POST', '/v1/remember', { name: 'lesson-x-config-error', type: 'lesson_learned' });
  });

  it('pages one project newest-first with limit and offset', async () => {
    const first = await req('GET', '/v1/entities?project=pg-proj&limit=2');
    expect(first.status).toBe(200);
    expect(names(first)).toEqual(['session-handoff:pg-proj', 'pg-a-3']);
    const second = await req('GET', '/v1/entities?project=pg-proj&limit=2&offset=2');
    expect(names(second)).toEqual(['pg-a-2', 'pg-a-1']);
    expect(names(await req('GET', '/v1/entities?project=pg-proj&limit=2&offset=50'))).toEqual([]);
  });

  it('leaves out archived memories unless asked for them (status=all)', async () => {
    expect(names(await req('GET', '/v1/entities?project=pg-proj&limit=50'))).not.toContain('pg-a-arch');
    const withArchived = names(await req('GET', '/v1/entities?project=pg-proj&limit=50&status=all'));
    expect(withArchived).toContain('pg-a-arch');
    expect(withArchived).not.toContain('pg-b-1'); // still only this project's
  });

  it('attributes a memory to a project by the rule /v1/projects counts with', async () => {
    const tagged = names(await req('GET', '/v1/entities?project=pg-proj&limit=50'));
    expect(tagged).not.toContain('lesson-pg-proj-config-error'); // its tag names another project
    expect(tagged).not.toContain('pg-b-1');
    expect(names(await req('GET', '/v1/entities?project=pg-heur&limit=50'))).toEqual(['lesson-pg-heur-config-error']);

    const counted = (await req('GET', '/v1/projects')).body.data as Array<{ name: string; count: number }>;
    for (const project of ['pg-proj', 'pg-other', 'pg-heur', 'pg-proj-2']) {
      const listed = (await req('GET', `/v1/entities?project=${project}&limit=5000`)).body.data.length;
      expect(listed, `${project}: the chip count and the list behind it`).toBe(counted.find((p) => p.name === project)!.count);
    }
    // Names that share a prefix stay apart; the legacy handoff remains in both count and list.
    expect(names(await req('GET', '/v1/entities?project=pg-proj-2&limit=50'))).toEqual(['pg-c-1']);
    expect(names(await req('GET', '/v1/entities?project=pg-proj&limit=50'))).toContain('session-handoff:pg-proj');
    // Too short to be a project from a lesson name: no chip, and no list either.
    expect(counted.find((p) => p.name === 'x')).toBeUndefined();
    expect(names(await req('GET', '/v1/entities?project=x&limit=50'))).toEqual([]);
  });

  it('refuses a type and a project together, and a negative offset', async () => {
    expect((await req('GET', '/v1/entities?type=note&project=pg-proj')).status).toBe(400);
    expect((await req('GET', '/v1/entities?offset=-1')).status).toBe(400);
  });

  it('offset pages the unfiltered and the type-filtered lists too', async () => {
    const all = names(await req('GET', '/v1/entities?limit=50'));
    expect(names(await req('GET', '/v1/entities?limit=2&offset=1'))).toEqual(all.slice(1, 3));
    const notes = names(await req('GET', '/v1/entities?type=note&limit=50'));
    expect(names(await req('GET', '/v1/entities?type=note&limit=1&offset=1'))).toEqual(notes.slice(1, 2));
  });
});

// ── Forget ────────────────────────────────────────────────────────────────────

describe('HTTP Transport: POST /v1/forget', () => {
  beforeAll(async () => {
    await req('POST', '/v1/remember', { name: 'http-forget-me', type: 'note' });
  });

  it('archives entity and returns archived=true', async () => {
    const res = await req('POST', '/v1/forget', { name: 'http-forget-me' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.archived).toBe(true);
  });

  it('reports a missing entity as a failed request (#596)', async () => {
    const res = await req('POST', '/v1/forget', { name: 'ghost-entity-xyz' });
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(res.body.errorCode).toBe('resource.not-found');
    expect(res.body.error).toContain('ghost-entity-xyz');
    expect(getDatabase().prepare('SELECT id FROM entities WHERE name = ?').get('ghost-entity-xyz')).toBeUndefined();
  });

  it('keeps the existing repeat-archive success contract', async () => {
    const res = await req('POST', '/v1/forget', { name: 'http-forget-me' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.archived).toBe(true);
    expect((getDatabase().prepare('SELECT status FROM entities WHERE name = ?').get('http-forget-me') as { status: string }).status).toBe('archived');
  });

  it('refuses a missing observation and leaves the stored entity unchanged', async () => {
    const name = 'http-forget-observation-absent';
    await req('POST', '/v1/remember', { name, type: 'note', observations: ['keep this fact'] });
    const snapshot = () => JSON.stringify({ row: getDatabase().prepare('SELECT * FROM entities WHERE name = ?').get(name), entity: new KnowledgeGraph(getDatabase()).getEntity(name) });
    const before = snapshot();
    const res = await req('POST', '/v1/forget', { name, observation: 'not stored' });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.errorCode).toBe('operation.failed');
    expect(res.body.error).toContain('has no observation matching that text');
    expect(snapshot()).toBe(before);
  });

  it('reports a missing entity for observation removal without creating it', async () => {
    const name = 'http-forget-observation-no-entity';
    const res = await req('POST', '/v1/forget', { name, observation: 'not stored' });
    expect(res.status).toBe(404);
    expect(res.body.success).toBe(false);
    expect(res.body.errorCode).toBe('resource.not-found');
    expect(getDatabase().prepare('SELECT id FROM entities WHERE name = ?').get(name)).toBeUndefined();
  });

  it('removes the matching observation while retaining the active entity and other text', async () => {
    const name = 'http-forget-observation-present';
    await req('POST', '/v1/remember', { name, type: 'note', observations: ['remove this fact', 'keep this fact'] });
    const res = await req('POST', '/v1/forget', { name, observation: 'remove this fact' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.observation_removed).toBe(true);
    const entity = new KnowledgeGraph(getDatabase()).getEntity(name)!;
    expect((getDatabase().prepare('SELECT status FROM entities WHERE name = ?').get(name) as { status: string }).status).toBe('active');
    expect(entity.observations).toEqual(['keep this fact']);
  });
});

describe('HTTP Transport: POST /v1/import and archived memories (#363)', () => {
  const statusOf = (name: string) =>
    (getDatabase().prepare('SELECT status FROM entities WHERE name = ?').get(name) as { status: string }).status;
  const observationsOf = (name: string) =>
    (getDatabase()
      .prepare('SELECT o.content FROM observations o JOIN entities e ON e.id = o.entity_id WHERE e.name = ? ORDER BY o.id')
      .all(name) as Array<{ content: string }>).map((r) => r.content);
  const bundleFor = (name: string) => ({
    version: '3.1.0', exported_at: '2026-09-20T00:00:00.000Z', entity_count: 1,
    entities: [{ name, type: 'note', namespace: 'personal', observations: ['bundle text'], tags: [], relations: [] }],
  });
  const seedArchived = async (name: string) => {
    await req('POST', '/v1/remember', { name, type: 'note', observations: ['original text'] });
    expect((await req('POST', '/v1/forget', { name })).body.data.archived).toBe(true);
    expect(statusOf(name), 'fixture: entity must start archived').toBe('archived');
  };

  it('leaves an archived entity archived and reports kept_archived', async () => {
    await seedArchived('http-import-kept');
    const res = await req('POST', '/v1/import', { data: bundleFor('http-import-kept'), merge_strategy: 'append' });
    expect(res.status).toBe(200);
    expect(res.body.data.kept_archived).toBe(1);
    expect(res.body.data.appended).toBe(0);
    expect(statusOf('http-import-kept')).toBe('archived');
    expect(observationsOf('http-import-kept')).toEqual(['original text']);
  });

  it('restore_archived: true brings it back', async () => {
    await seedArchived('http-import-restored');
    const res = await req('POST', '/v1/import', {
      data: bundleFor('http-import-restored'), merge_strategy: 'append', restore_archived: true,
    });
    expect(res.status).toBe(200);
    expect(res.body.data.kept_archived).toBe(0);
    expect(res.body.data.appended).toBe(1);
    expect(statusOf('http-import-restored')).toBe('active');
    expect(observationsOf('http-import-restored')).toContain('bundle text');
  });

  it('restore_archived with `skip` reactivates the entity and replaces nothing', async () => {
    await seedArchived('http-import-skip-restore');
    const res = await req('POST', '/v1/import', {
      data: bundleFor('http-import-skip-restore'), merge_strategy: 'skip', restore_archived: true,
    });
    expect(res.status).toBe(200);
    expect(res.body.data.restored).toBe(1);
    expect(statusOf('http-import-skip-restore')).toBe('active');
    expect(observationsOf('http-import-skip-restore')).toEqual(['original text']);
  });

  it('refuses a restore_archived that is not a boolean, and changes nothing', async () => {
    await seedArchived('http-import-not-boolean');
    const res = await req('POST', '/v1/import', {
      data: bundleFor('http-import-not-boolean'), merge_strategy: 'append', restore_archived: 'yes',
    });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(statusOf('http-import-not-boolean')).toBe('archived');
  });
});

// #407: `--trust` is a CLI-only second argument to `importMemories`, never a
// field of `ImportInput`/`ImportSchema`. `POST /v1/import` parses the body
// against `ImportSchema` (`.strict()`) and then calls `importMemories(parsed.data)`
// with exactly one argument (`handlePost`), so there is no way for an HTTP
// caller to reach the trusted path even by naming the field.
describe('HTTP Transport: POST /v1/import cannot reach --trust (#407)', () => {
  const metadataOf = (name: string) =>
    JSON.parse((getDatabase().prepare('SELECT metadata FROM entities WHERE name = ?').get(name) as { metadata: string }).metadata) as Record<string, unknown>;
  const bundleFor = (name: string) => ({
    version: '3.1.0', exported_at: '2026-09-20T00:00:00.000Z', entity_count: 1,
    entities: [{ name, type: 'note', namespace: 'personal', observations: ['bundle text'], tags: [], relations: [] }],
  });

  it('refuses an extra `trust: true` field with the strict-schema 400, and writes nothing', async () => {
    const res = await req('POST', '/v1/import', {
      data: bundleFor('http-import-trust-refused'), merge_strategy: 'skip', trust: true,
    });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.errorCode).toBe('validation.bad-body');
    expect(getDatabase().prepare('SELECT 1 FROM entities WHERE name = ?').get('http-import-trust-refused')).toBeUndefined();
  });

  it('a normal import over HTTP stays untrusted, exactly as the CLI does without --trust', async () => {
    const res = await req('POST', '/v1/import', {
      data: bundleFor('http-import-normal-untrusted'), merge_strategy: 'skip',
    });
    expect(res.status).toBe(200);
    const meta = metadataOf('http-import-normal-untrusted');
    expect(meta.trust).toBe('untrusted');
    expect((meta.provenance as Record<string, unknown>).source).toBe('import');
  });
});

describe('HTTP Transport: GET /v1/update-status', () => {
  it('returns cached update metadata when requested', async () => {
    const now = Date.now();
    const lastSuccessfulCheckAt = new Date(now - 60 * 60 * 1000).toISOString();
    const lastAttemptAt = new Date(now - 45 * 60 * 1000).toISOString();

    // Use the running package's installed version so version-scoped
    // fields (lastError, deprecation) are returned unchanged. With a
    // mismatched currentVersion in the cache, the round-10 fix
    // correctly clears those fields as belonging to a prior install.
    const installedVersion = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version;

    fs.writeFileSync(updateCheckPath, JSON.stringify({
      currentVersion: installedVersion,
      latestVersion: '9.9.9',
      lastAttemptAt,
      lastSuccessfulCheckAt,
      lastError: 'npm unavailable',
      checkSucceeded: false,
    }));

    const res = await req('GET', '/v1/update-status?cached=1');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.currentVersion).toBeDefined();
    expect(res.body.data.latestVersion).toBe('9.9.9');
    expect(res.body.data.updateAvailable).toBe(true);
    expect(res.body.data.checkSucceeded).toBe(false);
    expect(res.body.data.source).toBe('cache');
    expect(res.body.data.checkedAt).toBe(lastAttemptAt);
    expect(res.body.data.lastAttemptAt).toBe(lastAttemptAt);
    expect(res.body.data.lastSuccessfulCheckAt).toBe(lastSuccessfulCheckAt);
    expect(res.body.data.lastError).toBe('npm unavailable');
    expect(res.body.data.freshness).toBe('cached');
    expect(res.body.data.installChannel).toBe('source-checkout');
    expect(res.body.data.canSelfUpdate).toBe(false);
    expect(res.body.data.recommendedCommand).toBeNull();
  });

  it('returns an unavailable state when no successful check has been recorded', async () => {
    const installedVersion = JSON.parse(fs.readFileSync(path.resolve('package.json'), 'utf8')).version;
    fs.writeFileSync(updateCheckPath, JSON.stringify({
      currentVersion: installedVersion,
      latestVersion: null,
      lastAttemptAt: '2026-04-24T11:00:00.000Z',
      lastSuccessfulCheckAt: null,
      lastError: 'registry offline',
      checkSucceeded: false,
    }));

    const res = await req('GET', '/v1/update-status?cached=1');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.currentVersion).toBeDefined();
    expect(res.body.data.latestVersion).toBeNull();
    expect(res.body.data.updateAvailable).toBe(false);
    expect(res.body.data.checkSucceeded).toBe(false);
    expect(res.body.data.source).toBe('cache');
    expect(res.body.data.checkedAt).toBe('2026-04-24T11:00:00.000Z');
    expect(res.body.data.lastAttemptAt).toBe('2026-04-24T11:00:00.000Z');
    expect(res.body.data.lastSuccessfulCheckAt).toBeNull();
    expect(res.body.data.lastError).toBe('registry offline');
    expect(res.body.data.freshness).toBe('unavailable');
    expect(res.body.data.installChannel).toBe('source-checkout');
    expect(res.body.data.canSelfUpdate).toBe(false);
    expect(res.body.data.recommendedCommand).toBeNull();
  });
});

// ── Stats ─────────────────────────────────────────────────────────────────────

describe('HTTP Transport: GET /v1/stats', () => {
  beforeAll(async () => {
    await req('POST', '/v1/remember', { name: 'stats-test', type: 'note', observations: ['data'] });
  });

  it('returns aggregate counts', async () => {
    const res = await req('GET', '/v1/stats');
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.totalEntities).toBeGreaterThanOrEqual(1);
    expect(res.body.data.typeDistribution).toBeDefined();
  });
});

// ── Body limit ────────────────────────────────────────────────────────────────

describe('HTTP Transport: 1MB request body limit', () => {
  it('rejects oversized JSON with a structured 413 (not an HTML error page)', async () => {
    // Build a JSON body > 1MB. The simplest path: a string field whose
    // value is 1.5 MB of repeated characters. JSON.stringify wraps with
    // quotes + the field name; the resulting body comfortably exceeds the cap.
    const filler = 'x'.repeat(1.5 * 1024 * 1024);
    const url = `http://127.0.0.1:${port}/v1/remember`;
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'oversize', type: 'note', observations: [filler] }),
    });
    expect(res.status).toBe(413);
    const contentType = res.headers.get('content-type') ?? '';
    expect(contentType).toMatch(/application\/json/);
    const body = await res.json() as { success: boolean; code?: string; limit?: string; errorCode?: string };
    expect(body.success).toBe(false);
    expect(body.code).toBe('PAYLOAD_TOO_LARGE');
    // `code` predates the errorCode contract and is kept for back-compat;
    // `errorCode` is the field consistent across every error class.
    expect(body.errorCode).toBe('payload.too-large');
    expect(body.limit).toBe('1mb');
  });

  it('accepts a small JSON payload (control — confirms 1MB cap is not too aggressive)', async () => {
    const res = await req('POST', '/v1/remember', {
      name: 'tiny',
      type: 'note',
      observations: ['short observation'],
    });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });
});

// ── Stable errorCode contract ─────────────────────────────────────────────────
//
// Every `success: false` envelope carries a machine `errorCode` ALONGSIDE the
// human `error` string. The prose is English and free to be reworded; the
// code is what the dashboard translates into the user's locale and what
// scripts branch on. These tests pin one representative per error class that
// the auth tests above don't already cover (401s and 413 are pinned in their
// own sections).

describe('HTTP Transport: stable errorCode on error envelopes', () => {
  it('a Zod validation failure carries validation.bad-body', async () => {
    // Empty object — RememberSchema requires name/type at minimum.
    const res = await req('POST', '/v1/remember', {});
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error, 'the human message must survive next to the code').toBeTruthy();
    expect(res.body.errorCode).toBe('validation.bad-body');
  });

  it('the retired /v1/consolidate route carries route.retired on its 410', async () => {
    const res = await req('POST', '/v1/consolidate', {});
    expect(res.status).toBe(410);
    expect(res.body.success).toBe(false);
    // The prose names the replacement; the code is what a client switches on.
    expect(res.body.error).toContain('work_package');
    expect(res.body.errorCode).toBe('route.retired');
  });

  it('the retired /v1/verify route carries route.retired on its 410', async () => {
    const res = await req('POST', '/v1/verify', {});
    expect(res.status).toBe(410);
    expect(res.body.success).toBe(false);
    expect(res.body.error).toContain('/v1/remember');
    expect(res.body.errorCode).toBe('route.retired');
  });

  it('an unknown route carries route.not-found (legacy `code` field preserved)', async () => {
    const res = await req('GET', '/v1/definitely-not-a-route');
    expect(res.status).toBe(404);
    expect(res.body.errorCode).toBe('route.not-found');
    expect(res.body.code, 'pre-existing code field must not be dropped').toBe('NOT_FOUND');
  });
});

// ── Graph ─────────────────────────────────────────────────────────────────────

// ── Learn ─────────────────────────────────────────────────────────────────────

describe('HTTP Transport: POST /v1/learn', () => {
  it('creates a lesson_learned entity and returns learned=true', async () => {
    const res = await req('POST', '/v1/learn', { error: 'NullPointerException', fix: 'Added null guard', project: 'http-learn' });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.learned).toBe(true);
    expect(res.body.data.type).toBe('lesson_learned');
    expect(res.body.data.name).toContain('lesson-');
  });

  it('stamps source_host=http on the lesson entity', async () => {
    // Same guard as the remember route: the wrapper injection is the only
    // thing carrying provenance here, so its absence must turn a test red.
    await req('POST', '/v1/learn', { error: 'http-learn-prov-unique boom', fix: 'reseat the cable', project: 'http-learn' });
    const res = await req('POST', '/v1/recall', { query: 'http-learn-prov-unique' });
    const found = res.body.data.entities.find((e: any) => e.name.startsWith('lesson-'));
    expect(found.metadata.provenance.source_host).toBe('http');
  });

  it('accepts optional fields', async () => {
    const res = await req('POST', '/v1/learn', {
      error: 'DB timeout on write',
      fix: 'Increased write timeout',
      root_cause: 'Default timeout too low',
      prevention: 'Always configure timeouts explicitly',
      severity: 'major',
      project: 'http-learn',
    });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
  });

  it('returns 400 when error field is missing', async () => {
    const res = await req('POST', '/v1/learn', { fix: 'Some fix', project: 'http-learn' });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });

  it('returns 400 when fix field is missing', async () => {
    const res = await req('POST', '/v1/learn', { error: 'Some error', project: 'http-learn' });
    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
  });
});

describe('HTTP Transport: retired POST /v1/message', () => {
  it('retires messaging actions without trusting a supplied conversation identity', async () => {
    installLegacyMessageSchema(getDatabase());
    const before = getDatabase().prepare('SELECT COUNT(*) AS n FROM agent_messages').get();
    for (const action of ['poll', 'send', 'discover', 'read', 'status', 'fetch', 'intake', 'update', 'delete']) {
      const result = await req('POST', '/v1/message', {
        action, project: 'retired-http-message', recipient: 'recipient', sender: 'sender',
        idempotency_key: 'retired', payload: 'PAYLOAD_MUST_NOT_BE_STORED', wait_ms: 0,
        _meta: { session_id: 'untrusted-session' },
      });
      expect(result.status).toBe(410);
      expect(result.body.errorCode).toBe('route.retired');
      expect(JSON.stringify(result.body)).not.toContain('PAYLOAD_MUST_NOT_BE_STORED');
    }
    expect(getDatabase().prepare('SELECT COUNT(*) AS n FROM agent_messages').get()).toEqual(before);
  });

  it('ordinary startup leaves legacy history untouched instead of running the retired timer', async () => {
    const db = getDatabase();
    const row = seedLegacyMessage(db, { project: 'legacy-http', sender: 'sender', recipient: 'recipient', payload: 'keep history' });
    db.prepare('UPDATE agent_messages SET created_at=? WHERE message_id=?').run(new Date(Date.now() - 2 * 86400000).toISOString(), row.message_id);
    const before = db.prepare('SELECT * FROM agent_messages WHERE message_id=?').get(row.message_id);
    const { startServer } = await import('../../src/transports/http/server.js');
    const listener = startServer('127.0.0.1', 0, { autoUpdateCheck: false });
    try {
      await new Promise(resolve => setTimeout(resolve, 1200));
      expect(db.prepare('SELECT * FROM agent_messages WHERE message_id=?').get(row.message_id)).toEqual(before);
      expect(db.prepare('SELECT COUNT(*) AS n FROM agent_message_expiry_runs').get()?.n).toBe(0);
    } finally { await new Promise<void>(resolve => listener.close(() => resolve())); }
  });
});

describe('HTTP Transport: POST /v1/why', () => {
  it('joins caller-resolved hashes to commit entities and reports typed abstentions', async () => {
    // The route runs NO git — hashes come from the caller (WhySchema's
    // documented contract). Seed an abbrev-named commit entity the way
    // post-commit does, then query with the full sha.
    const fullSha = 'abcdef0123456789abcdef0123456789abcdef01';
    await req('POST', '/v1/remember', {
      name: `commit-${fullSha.slice(0, 7)}`,
      type: 'commit',
      observations: ['feat: why over http'],
    });
    const res = await req('POST', '/v1/why', { file: 'src/auth.ts', commits: [fullSha, 'f'.repeat(40)] });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.data.basename).toBe('auth.ts');
    expect(res.body.data.commits).toHaveLength(2);
    expect(res.body.data.commits[0].entity.name).toBe(`commit-${fullSha.slice(0, 7)}`);
    expect(res.body.data.commits[1].entity).toBeNull();
    expect(res.body.data.commits[1].abstentions).toEqual(['no_commit_entity']);
    expect(res.body.data.file_memories.basis).toBe('file-tag');
  });

  it('rejects a non-hex hash and an unknown key (strict schema)', async () => {
    const bad = await req('POST', '/v1/why', { file: 'a.ts', commits: ['not-a-sha'] });
    expect(bad.status).toBe(400);
    expect(bad.body.success).toBe(false);

    // No repo-path key exists on purpose — the server must never be handed
    // a directory to run git in. Strictness is what keeps that true.
    const sneaky = await req('POST', '/v1/why', { file: 'a.ts', cwd: '/tmp/somewhere' });
    expect(sneaky.status).toBe(400);
    expect(sneaky.body.success).toBe(false);
  });
});

describe('HTTP Transport: startServer host guard', () => {
  it('rejects non-loopback binds without explicit opt-in', () => {
    expect(() => startServer('0.0.0.0', 0)).toThrow(/Refusing to bind MeMesh HTTP server/);
  });

  // 使用者原話：「還沒查過更新」這件事，伺服器自己就能默默做掉（它本來
  // 就在線上），根本不需要叫使用者打指令。A serving process fills the
  // npm update cache itself; the old flow told the user to run
  // `memesh status` for it — the definition of 脫褲子放屁.
  it('fills the update cache in the background when none exists', async () => {
    let refreshed = 0;
    const server = startServer('127.0.0.1', 0, {
      lastUpdateCheckImpl: (() => null) as never,
      updateCheckImpl: (async () => { refreshed++; return {} as never; }) as never,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(refreshed, 'no cache -> the server must populate it itself').toBe(1);
    } finally {
      server.close();
    }
  });

  it('does not hit the registry when the cache is already fresh', async () => {
    let refreshed = 0;
    const server = startServer('127.0.0.1', 0, {
      lastUpdateCheckImpl: (() => ({ freshness: 'cached' })) as never,
      updateCheckImpl: (async () => { refreshed++; return {} as never; }) as never,
    });
    try {
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(refreshed, 'fresh cache -> no network call').toBe(0);
    } finally {
      server.close();
    }
  });

  it('allows non-loopback binds when explicit opt-in is provided, and demands a bearer token (F3)', async () => {
    const remoteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-http-remote-'));
    const previousDbPath = process.env.MEMESH_DB_PATH;
    const previousToken = process.env.MEMESH_REMOTE_TOKEN;
    process.env.MEMESH_DB_PATH = path.join(remoteTmpDir, 'test.db');
    // Inject a known token so the test doesn't need to read the
    // generated file under the temp dir.
    process.env.MEMESH_REMOTE_TOKEN = 'test-token-deadbeefcafef00d';

    let remoteServer: ReturnType<typeof app.listen> | undefined;
    try {
      remoteServer = startServer('0.0.0.0', 0, { allowRemote: true });
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(remoteServer.listening).toBe(true);

      const remotePort = (remoteServer.address() as any).port;

      // F3: without bearer token → 401 even on /v1/health.
      const noAuth = await fetch(`http://127.0.0.1:${remotePort}/v1/health`);
      expect(noAuth.status).toBe(401);
      // Stable code so the dashboard can translate "you need a token"
      // instead of regex-matching the English sentence.
      const noAuthBody = await noAuth.json() as { errorCode?: string };
      expect(noAuthBody.errorCode).toBe('auth.missing-bearer');

      // F3: with the right bearer token → 200.
      const withAuth = await fetch(`http://127.0.0.1:${remotePort}/v1/health`, {
        headers: { Authorization: 'Bearer test-token-deadbeefcafef00d' },
      });
      expect(withAuth.status).toBe(200);

      // F3: with a wrong token → 401, and timing-safe compare doesn't
      // leak length (we don't assert timing here, just that it rejects).
      const wrongAuth = await fetch(`http://127.0.0.1:${remotePort}/v1/health`, {
        headers: { Authorization: 'Bearer wrong-token' },
      });
      expect(wrongAuth.status).toBe(401);
      // Distinct code from the missing-header case — "typo in the token"
      // and "no token at all" need different UI guidance.
      const wrongAuthBody = await wrongAuth.clone().json() as { errorCode?: string };
      expect(wrongAuthBody.errorCode).toBe('auth.invalid-token');

      // F3 ordering regression: auth must run BEFORE the rate limiter.
      // If a 401 also returned RateLimit-* headers, the limiter is
      // counting unauthed traffic against legitimate clients sharing
      // an IP — a trivial DoS. After the fix the 401 response must
      // NOT include RateLimit-Limit / RateLimit-Remaining headers
      // (rate limiter never ran).
      expect(wrongAuth.headers.get('ratelimit-limit')).toBeNull();
      expect(wrongAuth.headers.get('ratelimit-remaining')).toBeNull();
      expect(wrongAuth.headers.get('x-ratelimit-limit')).toBeNull();

      // Codex challenge regression: auth must also run BEFORE the JSON
      // body parser. If express.json() runs first, an unauthenticated
      // attacker can force up to 1 MB of JSON parsing per request before
      // getting a 401 — pre-auth CPU/memory DoS primitive. Proof:
      // sending a malformed JSON body without auth must return 401
      // (auth rejection), not 400 (body parse error). If the parser
      // ran first it would emit a 400 "invalid JSON" before auth ever
      // saw the request.
      const malformedNoAuth = await fetch(`http://127.0.0.1:${remotePort}/v1/remember`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: '{this is not valid json',
      });
      expect(malformedNoAuth.status).toBe(401);

      // And a valid (but unauthorized) JSON body still gets 401 —
      // proving the JSON parser is gated, not just the schema validator.
      const validJsonNoAuth = await fetch(`http://127.0.0.1:${remotePort}/v1/remember`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'unauthed', type: 'note' }),
      });
      expect(validJsonNoAuth.status).toBe(401);

      // CodeQL js/polynomial-redos regression: the previous header
      // parser used a regex where both quantifiers could match
      // whitespace, so an attacker-controlled header that is all
      // whitespace forced the regex engine to enumerate every split
      // between the two quantifiers (quadratic in input length). The
      // replacement single-pass parser must answer in bounded time
      // even for a 10k-char whitespace header. We measure the latency
      // for that pathological case and assert it returns 401 quickly
      // — no exponential hang.
      const pathological = 'Bearer ' + ' '.repeat(10_000);
      const t0 = Date.now();
      const redosProbe = await fetch(`http://127.0.0.1:${remotePort}/v1/health`, {
        headers: { Authorization: pathological },
      });
      const elapsed = Date.now() - t0;
      expect(redosProbe.status).toBe(401);
      // Generous bound — actual cost is microseconds; anything over
      // 500ms would indicate the old quadratic pattern is back.
      expect(elapsed).toBeLessThan(500);
    } finally {
      if (remoteServer) {
        await new Promise<void>((resolve, reject) => {
          remoteServer!.close((err) => (err ? reject(err) : resolve()));
        });
      }
      closeDatabase();
      // Reset module-level remoteToken so subsequent loopback-only
      // tests in the same suite are not auth-gated.
      __setRemoteTokenForTest(null);
      if (previousDbPath === undefined) delete process.env.MEMESH_DB_PATH;
      else process.env.MEMESH_DB_PATH = previousDbPath;
      if (previousToken === undefined) delete process.env.MEMESH_REMOTE_TOKEN;
      else process.env.MEMESH_REMOTE_TOKEN = previousToken;
      fs.rmSync(remoteTmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  // #520: a remote bind keeps its bearer token in the data folder. Starting
  // the server removes other users' access to that folder, and never gives
  // the owner back a write bit the owner removed. (A loopback `memesh serve`
  // does not touch the folder at all.)
  for (const [start, end] of [[0o555, 0o500], [0o755, 0o700]] as const) {
    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(`a remote start turns a ${start.toString(8)} data folder into ${end.toString(8)}`, async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-http-folder-'));
      const previousDbPath = process.env.MEMESH_DB_PATH;
      const previousToken = process.env.MEMESH_REMOTE_TOKEN;
      process.env.MEMESH_DB_PATH = path.join(dir, 'test.db');
      delete process.env.MEMESH_REMOTE_TOKEN;
      fs.writeFileSync(path.join(dir, 'remote-token'), `${'a'.repeat(64)}\n`, { mode: 0o600 });
      fs.chmodSync(dir, start);
      let remoteServer: ReturnType<typeof app.listen> | undefined;
      try {
        // In the read-only folder the database cannot be created, so the start
        // itself fails; the folder step before it is what this test is about.
        try { remoteServer = startServer('0.0.0.0', 0, { allowRemote: true }); } catch { /* 555: no database */ }
        if (start === 0o755) expect(remoteServer).toBeDefined();
        expect(fs.statSync(dir).mode & 0o777).toBe(end);
      } finally {
        if (remoteServer?.listening) {
          await new Promise<void>((resolve, reject) => {
            remoteServer!.close((err) => (err ? reject(err) : resolve()));
          });
        }
        __setRemoteTokenForTest(null);
        if (previousDbPath === undefined) delete process.env.MEMESH_DB_PATH;
        else process.env.MEMESH_DB_PATH = previousDbPath;
        if (previousToken === undefined) delete process.env.MEMESH_REMOTE_TOKEN;
        else process.env.MEMESH_REMOTE_TOKEN = previousToken;
        fs.chmodSync(dir, 0o700);
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      }
    });
  }

  // #520: an existing remote token is only read — it keeps the owner's bits
  // (a 0400 token stays 0400) and still authenticates; a new one is 0600.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('an existing 0400 remote token stays 0400 and still authenticates; a new one is created 0600', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-http-token-'));
    const previousDbPath = process.env.MEMESH_DB_PATH;
    const previousToken = process.env.MEMESH_REMOTE_TOKEN;
    process.env.MEMESH_DB_PATH = path.join(dir, 'test.db');
    delete process.env.MEMESH_REMOTE_TOKEN;
    const tokenPath = path.join(dir, 'remote-token');
    const servers: Array<ReturnType<typeof app.listen>> = [];
    const stop = async () => {
      for (const server of servers.splice(0)) {
        if (!server.listening) await new Promise((resolve) => server.once('listening', resolve));
        await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
      }
      __setRemoteTokenForTest(null);
    };
    try {
      const token = 'b'.repeat(64);
      fs.writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 });
      fs.chmodSync(tokenPath, 0o400);
      servers.push(startServer('0.0.0.0', 0, { allowRemote: true }));
      await new Promise((resolve) => setTimeout(resolve, 25));
      expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o400);
      const port = (servers[0].address() as { port: number }).port;
      const ok = await fetch(`http://127.0.0.1:${port}/v1/health`, { headers: { Authorization: `Bearer ${token}` } });
      expect(ok.status).toBe(200);
      await stop();

      fs.chmodSync(tokenPath, 0o600);
      fs.rmSync(tokenPath);
      servers.push(startServer('0.0.0.0', 0, { allowRemote: true }));
      expect(fs.statSync(tokenPath).mode & 0o777).toBe(0o600);
    } finally {
      await stop();
      if (previousDbPath === undefined) delete process.env.MEMESH_DB_PATH;
      else process.env.MEMESH_DB_PATH = previousDbPath;
      if (previousToken === undefined) delete process.env.MEMESH_REMOTE_TOKEN;
      else process.env.MEMESH_REMOTE_TOKEN = previousToken;
      try { fs.chmodSync(tokenPath, 0o600); } catch { /* removed */ }
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });

  // Codex challenge regression: previously a second startServer() call
  // bound to loopback would clobber the module-global `remoteToken` to
  // null, silently de-authenticating any already-running remote
  // listener attached to the same app. Auth is now gated per-request
  // by the connection's local address, so a loopback listener cannot
  // break a peer remote listener.
  it('dual-listener safety: loopback start does not de-auth a running remote listener', async () => {
    const remoteTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-http-dual-'));
    const previousDbPath = process.env.MEMESH_DB_PATH;
    const previousToken = process.env.MEMESH_REMOTE_TOKEN;
    process.env.MEMESH_DB_PATH = path.join(remoteTmpDir, 'test.db');
    process.env.MEMESH_REMOTE_TOKEN = 'test-token-dual-0123456789abcdef';

    let remoteServer: ReturnType<typeof app.listen> | undefined;
    let loopbackServer: ReturnType<typeof app.listen> | undefined;
    try {
      remoteServer = startServer('0.0.0.0', 0, { allowRemote: true });
      await new Promise((resolve) => setTimeout(resolve, 25));
      const remotePort = (remoteServer.address() as any).port;

      // Now start a loopback listener on the SAME app — pre-fix this
      // would set remoteToken = null and break the remote listener.
      loopbackServer = startServer('127.0.0.1', 0);
      await new Promise((resolve) => setTimeout(resolve, 25));
      const loopbackPort = (loopbackServer.address() as any).port;

      // Remote still requires the token (loopback start did not break it).
      const remoteNoAuth = await fetch(`http://127.0.0.1:${remotePort}/v1/health`);
      // 127.0.0.1 connecting to a 0.0.0.0-bound socket has the local
      // address of the bound socket; per-request loopback detection
      // sees this as remote-bound and demands auth.
      expect(remoteNoAuth.status).toBe(401);

      const remoteWithAuth = await fetch(`http://127.0.0.1:${remotePort}/v1/health`, {
        headers: { Authorization: 'Bearer test-token-dual-0123456789abcdef' },
      });
      expect(remoteWithAuth.status).toBe(200);

      // And the loopback listener is still no-auth (process-owner trust).
      const loopback = await fetch(`http://127.0.0.1:${loopbackPort}/v1/health`);
      expect(loopback.status).toBe(200);
    } finally {
      const closes: Promise<void>[] = [];
      if (remoteServer) closes.push(new Promise<void>((res, rej) => remoteServer!.close((err) => err ? rej(err) : res())));
      if (loopbackServer) closes.push(new Promise<void>((res, rej) => loopbackServer!.close((err) => err ? rej(err) : res())));
      await Promise.all(closes);
      closeDatabase();
      __setRemoteTokenForTest(null);
      if (previousDbPath === undefined) delete process.env.MEMESH_DB_PATH;
      else process.env.MEMESH_DB_PATH = previousDbPath;
      if (previousToken === undefined) delete process.env.MEMESH_REMOTE_TOKEN;
      else process.env.MEMESH_REMOTE_TOKEN = previousToken;
      fs.rmSync(remoteTmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

// ── Dashboard ─────────────────────────────────────────────────────────────────

describe('HTTP Transport: GET /dashboard', () => {
  it('does not serve the retired web UI', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/dashboard`);
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('json');
    expect((await res.json()).success).toBe(false);
  });

  it('has no standalone browser favicon endpoint', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/favicon.ico`);
    expect(res.status).toBe(404);
  });
});

// ── Startup Validation (F15) ──────────────────────────────────────────────────

describe('HTTP Transport: Startup validation', () => {
  it('throws with actionable error if database cannot be opened', () => {
    // Create a path that fails on both POSIX and Windows: take a regular
    // file, then ask SQLite to open a "child" of that file. Files can't
    // have children, so mkdir-recursive (which db.ts calls) will fail
    // with EEXIST/ENOTDIR. /dev/null worked on POSIX but Windows has no
    // /dev/null analogue, so we make our own.
    const badTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-http-bad-'));
    const blockingFile = path.join(badTmpDir, 'iamafile.txt');
    fs.writeFileSync(blockingFile, 'I am a regular file, not a directory.');
    const badDbPath = path.join(blockingFile, 'cannot-write-here.db');
    const previousDbPath = process.env.MEMESH_DB_PATH;
    process.env.MEMESH_DB_PATH = badDbPath;

    // The beforeAll opened a db at tmpDir/test.db. Close it so startServer's
    // openDatabase() actually tries to open badDbPath instead of returning
    // the cached connection (openDatabase is idempotent: returns existing).
    closeDatabase();

    try {
      const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      let printed = '';
      try {
        expect(() => startServer('127.0.0.1', 0)).toThrow(/Database initialization failed/);
        printed = spy.mock.calls.map((c) => c.join(' ')).join('\n');
      } finally { spy.mockRestore(); }
      // The same diagnosis doctor gives: the "folder" is a file.
      expect(printed).toContain(`${blockingFile} is a file, not a folder`);
      expect(printed).toContain('Fix: Point MEMESH_DB_PATH at a path inside a folder');
      expect(printed).not.toMatch(/Backup and reset|mv /);
    } finally {
      if (previousDbPath === undefined) delete process.env.MEMESH_DB_PATH;
      else process.env.MEMESH_DB_PATH = previousDbPath;
      fs.rmSync(badTmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      // Reopen the original db so subsequent tests in afterAll can closeDatabase
      // and so other concurrent tests are not affected.
      openDatabase(path.join(tmpDir, 'test.db'));
    }
  });

  // A refusal over permissions says its own fix, as doctor does. Moving the
  // database aside would not fix it, and the old text told the owner to.
  describe.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('a permission refusal at startup', () => {
    function startupOutput(setup: (dir: string, dbPath: string) => void): string {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memesh-http-perm-it's-"));
      const dbPath = path.join(dir, 'test.db');
      const previousDbPath = process.env.MEMESH_DB_PATH;
      closeDatabase();
      openDatabase(dbPath);
      closeDatabase();
      for (const s of ['-wal', '-shm']) fs.rmSync(`${dbPath}${s}`, { force: true });
      setup(dir, dbPath);
      process.env.MEMESH_DB_PATH = dbPath;
      const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      try {
        expect(() => startServer('127.0.0.1', 0)).toThrow(/Database initialization failed/);
        return spy.mock.calls.map((c) => c.join(' ')).join('\n');
      } finally {
        spy.mockRestore();
        if (previousDbPath === undefined) delete process.env.MEMESH_DB_PATH;
        else process.env.MEMESH_DB_PATH = previousDbPath;
        for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, dir]) { try { fs.chmodSync(p, 0o700); } catch { /* gone */ } }
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        openDatabase(path.join(tmpDir, 'test.db'));
      }
    }

    it('read-only folder with pages waiting in a -wal: refuses to start, prints the chmod, not the reset advice', () => {
      let dirName = '';
      const out = startupOutput((dir, dbPath) => {
        dirName = dir;
        fs.writeFileSync(`${dbPath}-wal`, Buffer.alloc(64, 1), { mode: 0o600 });
        fs.chmodSync(dir, 0o500);
      });
      expect(out).toContain(`Fix: Run: chmod u+w ${shellQuote(dirName)}`);
      // `mv` as a command word: the random temp-folder suffix can end in `mv` before a space (`…-oH0Bmv is read-only`).
      expect(out).not.toMatch(/Backup and reset|(?:^|\s)mv |Quick fix/);
    });

    it('read-only folder, nothing pending in a -wal: the server STARTS and serves reads; a write is refused naming the folder and the chmod', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), "memesh-http-ro-it's-"));
      const dbPath = path.join(dir, 'test.db');
      const previousDbPath = process.env.MEMESH_DB_PATH;
      closeDatabase();
      openDatabase(dbPath);
      getDatabase().prepare("INSERT INTO entities (name, type) VALUES ('ro-http-seed', 'note')").run();
      closeDatabase();
      for (const s of ['-wal', '-shm']) fs.rmSync(`${dbPath}${s}`, { force: true });
      fs.chmodSync(dir, 0o500);
      process.env.MEMESH_DB_PATH = dbPath;
      const stderr: string[] = [];
      const spy = vi.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => { stderr.push(String(chunk)); return true; });
      let started: ReturnType<typeof app.listen> | undefined;
      try {
        started = startServer('127.0.0.1', 0);
        spy.mockRestore();
        expect(stderr.join(''), 'the open said nothing about the read-only folder').toContain(`chmod u+w ${shellQuote(dir)}`);
        const health = await req('GET', '/v1/health');
        expect(health.status).toBe(200);
        expect(health.body.data.entity_count, 'the stored memory was not readable').toBeGreaterThan(0);
        const refused = await req('POST', '/v1/remember', { name: 'ro-http-new', type: 'note' });
        expect(refused.status).toBeGreaterThanOrEqual(400);
        expect(refused.body.success).toBe(false);
        expect(refused.body.error, 'the refusal does not name the folder').toContain(dir);
        expect(refused.body.error).toContain(`chmod u+w ${shellQuote(dir)}`);
        // An import is refused as a whole, not reported as "imported 0" with per-entity errors that look like bad input.
        const importRefused = await req('POST', '/v1/import', {
          data: {
            version: '3.1.0', exported_at: '2026-09-20T00:00:00.000Z', entity_count: 1,
            entities: [{ name: 'ro-http-imported', type: 'note', namespace: 'personal', observations: ['bundle text'], tags: [], relations: [] }],
          },
          merge_strategy: 'append',
        });
        expect(importRefused.body.success, `an import into a read-only folder was reported as a success: ${JSON.stringify(importRefused.body)}`).toBe(false);
        expect(importRefused.body.error).toContain(dir);
        expect(importRefused.body.error).toContain(`chmod u+w ${shellQuote(dir)}`);
        // The user follows the advice. The running server notices: no restart, and writes work.
        fs.chmodSync(dir, 0o700);
        const accepted = await req('POST', '/v1/remember', { name: 'ro-http-after-the-fix', type: 'note' });
        expect(accepted.status, JSON.stringify(accepted.body)).toBe(200);
        expect(accepted.body.success).toBe(true);
      } finally {
        spy.mockRestore();
        if (started?.listening) await new Promise<void>((resolve) => { started!.close(() => resolve()); });
        closeDatabase();
        if (previousDbPath === undefined) delete process.env.MEMESH_DB_PATH;
        else process.env.MEMESH_DB_PATH = previousDbPath;
        for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, dir]) { try { fs.chmodSync(p, 0o700); } catch { /* gone */ } }
        fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
        openDatabase(path.join(tmpDir, 'test.db'));
      }
    });

    it('a -wal with fewer owner permissions: prints the chmod, not the reset advice', () => {
      let wal = '';
      const out = startupOutput((_dir, dbPath) => {
        wal = `${dbPath}-wal`;
        fs.writeFileSync(wal, '', { mode: 0o400 });
      });
      expect(out).toContain(`Fix: Run: chmod u+w ${shellQuote(wal)}`);
      expect(out).not.toMatch(/Backup and reset|(?:^|\s)mv |Quick fix/);
    });

    it('a database the owner cannot read or write: prints the chmod doctor prints, not the reset advice', () => {
      for (const fileMode of [0o000, 0o200]) {
        let db = '';
        const out = startupOutput((_dir, dbPath) => { db = dbPath; fs.chmodSync(dbPath, fileMode); });
        expect(out, fileMode.toString(8)).toContain(`chmod u+rw ${shellQuote(db)}`);
        expect(out, fileMode.toString(8)).not.toMatch(/Backup and reset|(?:^|\s)mv |Quick fix/);
      }
    });
  });

  it('shows actual bound port instead of input port (F15 port display fix)', async () => {
    const portTmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-http-port-'));
    const previousDbPath = process.env.MEMESH_DB_PATH;
    process.env.MEMESH_DB_PATH = path.join(portTmpDir, 'test.db');

    let testServer: ReturnType<typeof app.listen> | undefined;
    try {
      // Start with port=0 (random port)
      testServer = startServer('127.0.0.1', 0);
      await new Promise((resolve) => setTimeout(resolve, 25));

      const actualPort = (testServer.address() as any).port;
      expect(actualPort).toBeGreaterThan(0);
      expect(actualPort).not.toBe(0); // Should not show ":0" in logs

      // Verify server is actually listening on the reported port
      const res = await fetch(`http://127.0.0.1:${actualPort}/v1/health`);
      expect(res.status).toBe(200);
    } finally {
      if (testServer) await new Promise<void>((res, rej) => testServer!.close((err) => err ? rej(err) : res()));
      closeDatabase();
      if (previousDbPath === undefined) delete process.env.MEMESH_DB_PATH;
      else process.env.MEMESH_DB_PATH = previousDbPath;
      fs.rmSync(portTmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  });
});

describe('isLoopbackRequest (rate-limit skip boundary)', () => {
  // This predicate decides whether the rate limiter is SKIPPED, so it is the
  // security boundary: a public IP must never be treated as loopback, or an
  // exposed (--allow-remote) instance loses its abuse control. `trust proxy`
  // is left at Express's default (false), so `req.ip` is the raw socket address
  // and cannot be forged via X-Forwarded-For — these cases lock that in.
  it('returns true for every loopback form the stack can produce', () => {
    expect(isLoopbackRequest({ ip: '127.0.0.1' })).toBe(true);
    expect(isLoopbackRequest({ ip: '::1' })).toBe(true);
    expect(isLoopbackRequest({ ip: '::ffff:127.0.0.1' })).toBe(true);
  });

  it('returns false for public and private-but-remote addresses', () => {
    // Break-test: widen the predicate to `true` and each of these goes red.
    expect(isLoopbackRequest({ ip: '203.0.113.5' })).toBe(false); // public
    expect(isLoopbackRequest({ ip: '10.0.0.7' })).toBe(false); // LAN, still remote
    expect(isLoopbackRequest({ ip: '::ffff:203.0.113.5' })).toBe(false); // mapped public
    expect(isLoopbackRequest({ ip: '127.0.0.1:54321' })).toBe(false); // ip never carries a port
    expect(isLoopbackRequest({})).toBe(false); // missing ip is not loopback
    expect(isLoopbackRequest({ ip: '' })).toBe(false);
  });
});

describe('HTTP Transport: agent-only workflows', () => {
  it.each([
    ['GET', '/v1/reindex'], ['POST', '/v1/reindex'],
    ['POST', '/v1/config/test'], ['GET', '/v1/telemetry'], ['POST', '/v1/dream/run'],
  ])('rejects removed %s %s without provider requests', async (method, route) => {
    const nativeFetch = globalThis.fetch;
    const calls = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      expect(String(input).startsWith(`http://127.0.0.1:${port}/`)).toBe(true);
      return nativeFetch(input, init);
    });
    try {
      const res = await req(method, route, method === 'POST' ? {} : undefined);
      expect(res.status).toBe(404);
      expect(res.body.errorCode).toBe('route.not-found');
      expect(calls).toHaveBeenCalledTimes(1);
    } finally { calls.mockRestore(); }
  });

  it('round-trips ordinary config and rejects every removed provider field without writes', async () => {
    const saved = await req('POST', '/v1/config', { autoCapture: false, sessionLimit: 8 });
    expect(saved.status).toBe(200);
    expect((await req('GET', '/v1/config')).body.data).toMatchObject({ config: { autoCapture: false, sessionLimit: 8 } });
    const before = readConfig();
    for (const field of ['llm', 'llmFallbacks', 'embedder', 'language', 'transcriptMining']) {
      const res = await req('POST', '/v1/config', { [field]: null });
      expect(res.status).toBe(400);
      expect(res.body.errorCode).toBe('validation.bad-body');
      expect(readConfig()).toEqual(before);
    }
    expect((await req('GET', '/v1/config')).body.data).not.toHaveProperty('capabilities');
  });

  // Codex review round 1, item 2: GET /v1/config used to re-validate the
  // read through the same strict `z.enum` POST validates against, so a
  // stored value outside the known levels (hand-edited config.json, or an
  // older/newer memesh version's value) made the read itself throw and
  // answer 500 — a user with a bad value on disk could not even see it to
  // fix it. `briefing` is validated on WRITE only; GET returns it as-is.
  it('#360: GET /v1/config survives an invalid stored briefing level (200, raw value) — POST still rejects it (400)', async () => {
    // Simulate a value already on disk that predates (or postdates) this
    // version's known levels — written directly, bypassing POST validation,
    // the same way an older memesh or a hand edit would leave it.
    fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({ briefing: 'banana' }));

    const got = await req('GET', '/v1/config');
    expect(got.status).toBe(200);
    expect(got.body.data.config.briefing).toBe('banana');

    const posted = await req('POST', '/v1/config', { briefing: 'banana' });
    expect(posted.status).toBe(400);
    expect(posted.body.errorCode).toBe('validation.bad-body');
    // The invalid POST must not have overwritten the stored value with
    // something else, and GET must still answer 200 afterward.
    expect((await req('GET', '/v1/config')).body.data.config.briefing).toBe('banana');

    // A valid POST still works and GET reflects it — the write path is not
    // broken, only the read path's over-validation was.
    const fixed = await req('POST', '/v1/config', { briefing: 'minimal' });
    expect(fixed.status).toBe(200);
    expect((await req('GET', '/v1/config')).body.data.config.briefing).toBe('minimal');
  });

  // #360 round 4 (Codex round 3 re-review, item 2): the case above only
  // covers a string that is not a known level. `readConfig()`'s old
  // `typeof === 'string'` gate discarded every OTHER JSON type before
  // `ConfigReadBody` ever saw it, so this exact 500-avoidance fix was never
  // exercised for a number, boolean, null, array or object — the real shape
  // a hand-edited config.json or an older/newer memesh can leave behind.
  // GET must answer 200 with the raw value for every one of them; POST must
  // still reject every one with 400 (the enum belongs on write only).
  it.each([42, true, [], { nested: 'object' }])(
    '#360: GET /v1/config survives a non-string stored briefing (%j) — POST still rejects it (400)',
    async (value) => {
      fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({ briefing: value }));

      const got = await req('GET', '/v1/config');
      expect(got.status).toBe(200);
      expect(got.body.data.config.briefing).toEqual(value);

      const posted = await req('POST', '/v1/config', { briefing: value });
      expect(posted.status).toBe(400);
      expect(posted.body.errorCode).toBe('validation.bad-body');
      expect((await req('GET', '/v1/config')).body.data.config.briefing).toEqual(value);
    },
  );

  // `null` is its own case: round 5 (Codex round 4 re-review, item 2) made
  // `resolveBriefingLevel` classify an explicit stored `null` as an INVALID
  // value (default level + a recorded reason on hook/CLI/MCP) — the SAME
  // treatment as `42` or `"banana"`, not "not set" (only the key being
  // genuinely absent means that). GET surviving it without a 500 is a
  // DIFFERENT, narrower thing — all THIS schema is responsible for is not
  // re-validating the raw stored value on read. POST still rejects `null`
  // (the write-side enum has no null member).
  it('#360: GET /v1/config survives an explicit null stored briefing — POST still rejects it (400)', async () => {
    fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({ briefing: null }));

    const got = await req('GET', '/v1/config');
    expect(got.status).toBe(200);
    expect(got.body.data.config.briefing).toBeNull();

    const posted = await req('POST', '/v1/config', { briefing: null });
    expect(posted.status).toBe(400);
    expect(posted.body.errorCode).toBe('validation.bad-body');
  });

  // `updateConfig()` writes the file first, and its result used to be
  // re-parsed with the WRITE-side strict level enum. So changing an unrelated
  // setting while an unrecognised `briefing` was stored saved the change to
  // disk and then answered 400: the client showed a failure for a write that
  // had happened. The response is a read of what is stored; it must survive
  // the same values GET survives, and must leave the stored value alone.
  it.each(['banana', 'Standard', 42, null])(
    '#360: POST of another setting succeeds when the stored briefing is %j, and leaves that value alone',
    async (value) => {
      fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({ briefing: value }));

      const posted = await req('POST', '/v1/config', { autoUpdate: 'patch' });
      expect(posted.status).toBe(200);
      expect(posted.body.data.autoUpdate).toBe('patch');
      expect(posted.body.data.briefing).toEqual(value);

      const got = await req('GET', '/v1/config');
      expect(got.body.data.config.autoUpdate).toBe('patch');
      expect(got.body.data.config.briefing).toEqual(value);
    },
  );

  // #431 — `sessionLimit` gets the same read-side treatment as `briefing`
  // above: GET answers 200 with the raw stored value, unfiltered — the
  // effective value and why live in `config list`/`get` (CLI) and the
  // SessionStart hook's own record, not in this response. POST still
  // rejects a new out-of-range value and never touches the value already
  // stored.
  it('reports a malformed stored limit and refuses it on write', async () => {
    fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({ sessionLimit: '50' }));
    const response = await req('GET', '/v1/config');
    expect(response.status).toBe(200);
    expect(response.body.data.config.sessionLimit).toBe('50');
    expect((await req('POST', '/v1/config', { sessionLimit: '50' })).status).toBe(400);
  });

  it('#431: GET /v1/config survives a stored sessionLimit above 100 (200, raw value) — POST still rejects 101 (400), accepts 100', async () => {
    fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({ sessionLimit: 500 }));

    const got = await req('GET', '/v1/config');
    expect(got.status).toBe(200);
    expect(got.body.data.config.sessionLimit).toBe(500);
    expect(got.body.data.config).not.toHaveProperty('sessionLimitOutOfRange');

    const posted = await req('POST', '/v1/config', { sessionLimit: 101 });
    expect(posted.status).toBe(400);
    expect(posted.body.errorCode).toBe('validation.bad-body');
    // The rejected write must not have touched the value already stored.
    const stillStored = await req('GET', '/v1/config');
    expect(stillStored.body.data.config.sessionLimit).toBe(500);

    // The documented upper bound is still accepted.
    const fixed = await req('POST', '/v1/config', { sessionLimit: 100 });
    expect(fixed.status).toBe(200);
    expect(fixed.body.data.sessionLimit).toBe(100);
    const after = await req('GET', '/v1/config');
    expect(after.body.data.config.sessionLimit).toBe(100);
  });

  // The issue's second symptom: a stored out-of-range value used to make
  // ANY write to config.json 500 on its readback, so changing an unrelated
  // field (autoUpdate) looked like it failed even though the write itself
  // succeeded. POST of another field must still succeed and leave the
  // out-of-range sessionLimit exactly as it was.
  it('#431: POST of an unrelated field succeeds when a stored sessionLimit is out of range, and leaves it alone', async () => {
    fs.writeFileSync(path.join(tmpDir, 'config.json'), JSON.stringify({ sessionLimit: 500 }));

    const posted = await req('POST', '/v1/config', { autoUpdate: 'patch' });
    expect(posted.status).toBe(200);
    expect(posted.body.data.autoUpdate).toBe('patch');
    expect(posted.body.data.sessionLimit).toBe(500);

    const got = await req('GET', '/v1/config');
    expect(got.status).toBe(200);
    expect(got.body.data.config.autoUpdate).toBe('patch');
    expect(got.body.data.config.sessionLimit).toBe(500);
  });

  it('#431: an in-range sessionLimit round-trips unchanged', async () => {
    const saved = await req('POST', '/v1/config', { sessionLimit: 50 });
    expect(saved.status).toBe(200);
    const got = await req('GET', '/v1/config');
    expect(got.body.data.config.sessionLimit).toBe(50);
  });
});
