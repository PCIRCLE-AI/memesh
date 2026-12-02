/**
 * R2 — honest retrieval metadata.
 *
 * Exercise the search and listing facts at the recall response boundary.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

let dir: string;
let closeDatabase: typeof import('../src/db.js').closeDatabase;
let recallEnhanced: typeof import('../src/core/operations.js').recallEnhanced;
let remember: typeof import('../src/core/operations.js').remember;

beforeEach(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-retrieval-meta-'));
  const db = await import('../src/db.js');
  closeDatabase = db.closeDatabase;
  db.openDatabase(path.join(dir, 'test.db'));
  ({ recallEnhanced, remember } = await import('../src/core/operations.js'));
  remember({ name: 'auth-decision', type: 'decision', why: 'one login flow for every client; revisit if we add SSO', observations: ['Use OAuth PKCE for the auth flow'] });
  remember({ name: 'auth-lesson', type: 'lesson_learned', observations: ['Validate the OAuth state parameter'] });
  remember({ name: 'db-note', type: 'note', observations: ['SQLite WAL mode for concurrent auth reads'] });
  vi.stubGlobal('fetch', vi.fn(() => {
    throw new Error('FTS recall must not make a provider or network request');
  }));
});

afterEach(() => {
  closeDatabase();
  vi.unstubAllGlobals();
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('Feature: recall reports how it was answered', () => {
  it('reports exact FTS provenance and never degrades into a hidden second path', async () => {
    const { entities, retrieval } = await recallEnhanced({ query: 'auth' });
    expect(entities.length).toBeGreaterThan(0);
    expect(entities.every((entity) => entity.match?.source === 'keyword')).toBe(true);
    expect(retrieval).toEqual({ mode: 'fts', degraded: false, match_strategy: 'any_term', truncated: false });
    expect(fetch).not.toHaveBeenCalled();
  });

  it('a limit-full window says truncated; a roomy window does not', async () => {
    const tight = await recallEnhanced({ query: 'auth', limit: 2 });
    expect(tight.entities).toHaveLength(2);
    expect(tight.retrieval.truncated).toBe(true);

    const roomy = await recallEnhanced({ query: 'auth', limit: 10 });
    expect(roomy.entities.length).toBeLessThan(10);
    expect(roomy.retrieval.truncated).toBe(false);
  });

  it.each([undefined, '  '])('distinguishes a listing from an index lookup (query=%s)', async (query) => {
    const listed = await recallEnhanced({ query, limit: 2 });
    expect(listed.retrieval.mode).toBe('fts');
    expect(listed.retrieval).toHaveProperty('match_strategy', 'recent');
    expect(listed.retrieval.degraded).toBe(false);
    expect(listed.retrieval.truncated).toBe(true); // 3 entities, window of 2
    expect(listed.entities.every((entity) => entity.match === undefined)).toBe(true);
    expect(fetch).not.toHaveBeenCalled();
  });

  it('does not turn a query with no searchable terms into a listing', async () => {
    const result = await recallEnhanced({ query: '???' });
    expect(result.entities).toEqual([]);
    expect(result.retrieval).toMatchObject({ match_strategy: 'no_searchable_terms', truncated: false });
  });

  it('#405 keeps a useful partial match when an incidental commit matches the whole question', async () => {
    remember({
      name: 'isolated-test-database', type: 'note', title: 'Use an isolated MeMesh database for tests',
      observations: ['Run tests using a throwaway database. Set MEMESH_DIR to a temporary folder before opening SQLite.'],
    });
    remember({
      name: 'draft-review', type: 'commit',
      observations: ['How to run tests without touching the real MeMesh database was a question in a draft release review.'],
    });
    const { entities, retrieval } = await recallEnhanced({ query: 'how to run tests without touching the real memesh database', limit: 3 });
    expect(entities.map((entity) => entity.name)).toEqual(expect.arrayContaining(['isolated-test-database', 'draft-review']));
    expect(retrieval).toMatchObject({ mode: 'fts', match_strategy: 'any_term' });
  });
});
