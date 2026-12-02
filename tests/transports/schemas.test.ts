import { describe, it, expect } from 'vitest';
import {
  RememberSchema,
  RecallSchema,
  ForgetSchema,
  LearnSchema,
  ImportSchema,
  BriefingSchema,
} from '../../src/transports/schemas.js';

// ── RememberSchema ──────────────────────────────────────────────────────────

describe('RememberSchema', () => {
  it('accepts valid input', () => {
    const result = RememberSchema.safeParse({
      name: 'test-entity',
      type: 'note',
      observations: ['obs1'],
      tags: ['tag1'],
    });
    expect(result.success).toBe(true);
  });

  it('accepts minimal valid input (name + type only)', () => {
    const result = RememberSchema.safeParse({ name: 'x', type: 'note' });
    expect(result.success).toBe(true);
  });

  it('rejects name longer than 255 chars', () => {
    const result = RememberSchema.safeParse({
      name: 'a'.repeat(256),
      type: 'note',
    });
    expect(result.success).toBe(false);
  });

  it('rejects more than 100 observations', () => {
    const result = RememberSchema.safeParse({
      name: 'test',
      type: 'note',
      observations: Array.from({ length: 101 }, (_, i) => `obs-${i}`),
    });
    expect(result.success).toBe(false);
  });

  it('rejects oversized invalid observations before accumulating per-item errors', () => {
    const result = RememberSchema.safeParse({
      name: 'oversized-input',
      type: 'note',
      observations: Array(10000).fill(0),
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      expect(result.error.issues).toEqual([
        expect.objectContaining({ code: 'too_big', path: ['observations'], maximum: 100 }),
      ]);
    }
  });

  it('rejects empty name', () => {
    const result = RememberSchema.safeParse({ name: '', type: 'note' });
    expect(result.success).toBe(false);
  });

  it('keeps ordinary Unicode names while neutralizing controls and bidi formatting', () => {
    const result = RememberSchema.safeParse({ name: '記憶\u009b\u202e名稱', type: 'note' });
    expect(result.success).toBe(true);
    expect(result.data?.name).toBe('記憶 名稱');
  });

  it('allows an omitted type for the guarded writer to inherit from an existing name', () => {
    const result = RememberSchema.safeParse({ name: 'test' });
    expect(result.success).toBe(true);
  });
});

// ── RecallSchema ────────────────────────────────────────────────────────────

describe('RecallSchema', () => {
  it('accepts empty object', () => {
    const result = RecallSchema.safeParse({});
    expect(result.success).toBe(true);
  });

  it('accepts valid query and limit', () => {
    const result = RecallSchema.safeParse({ query: 'search term', limit: 10 });
    expect(result.success).toBe(true);
  });

  it('rejects query longer than 1000 chars', () => {
    const result = RecallSchema.safeParse({ query: 'a'.repeat(1001) });
    expect(result.success).toBe(false);
  });

  it('rejects limit greater than 100', () => {
    const result = RecallSchema.safeParse({ limit: 101 });
    expect(result.success).toBe(false);
  });

  it('rejects limit of 0', () => {
    const result = RecallSchema.safeParse({ limit: 0 });
    expect(result.success).toBe(false);
  });

  it('accepts include_archived boolean', () => {
    const result = RecallSchema.safeParse({ include_archived: true });
    expect(result.success).toBe(true);
  });
});

// ── ForgetSchema ────────────────────────────────────────────────────────────

describe('ForgetSchema', () => {
  it('accepts { name: "test" }', () => {
    const result = ForgetSchema.safeParse({ name: 'test' });
    expect(result.success).toBe(true);
  });

  it('accepts name with optional observation', () => {
    const result = ForgetSchema.safeParse({ name: 'test', observation: 'obs' });
    expect(result.success).toBe(true);
  });

  it('rejects empty name', () => {
    const result = ForgetSchema.safeParse({ name: '' });
    expect(result.success).toBe(false);
  });

  it('rejects missing name', () => {
    const result = ForgetSchema.safeParse({});
    expect(result.success).toBe(false);
  });
});

// ── LearnSchema ─────────────────────────────────────────────────────────────

describe('LearnSchema', () => {
  it('accepts { error: "x", fix: "y" }', () => {
    const result = LearnSchema.safeParse({ error: 'x', fix: 'y' });
    expect(result.success).toBe(true);
  });

  it('rejects missing error', () => {
    const result = LearnSchema.safeParse({ fix: 'y' });
    expect(result.success).toBe(false);
  });

  it('rejects missing fix', () => {
    const result = LearnSchema.safeParse({ error: 'x' });
    expect(result.success).toBe(false);
  });

  it('accepts all optional fields', () => {
    const result = LearnSchema.safeParse({
      error: 'build failed',
      fix: 'fixed tsconfig',
      root_cause: 'wrong paths',
      prevention: 'validate config before build',
      severity: 'major',
    });
    expect(result.success).toBe(true);
  });

  it('rejects invalid severity value', () => {
    const result = LearnSchema.safeParse({
      error: 'x',
      fix: 'y',
      severity: 'low',
    });
    expect(result.success).toBe(false);
  });

  it('rejects empty error string', () => {
    const result = LearnSchema.safeParse({ error: '', fix: 'y' });
    expect(result.success).toBe(false);
  });
});

// ── ImportSchema ────────────────────────────────────────────────────────────

describe('ImportSchema', () => {
  const validData = {
    version: '3.0.0',
    exported_at: new Date().toISOString(),
    entity_count: 0,
    entities: [],
  };

  it('accepts valid import with skip strategy', () => {
    const result = ImportSchema.safeParse({ data: validData, merge_strategy: 'skip' });
    expect(result.success).toBe(true);
  });

  it('accepts valid import with overwrite strategy', () => {
    const result = ImportSchema.safeParse({ data: validData, merge_strategy: 'overwrite' });
    expect(result.success).toBe(true);
  });

  it('accepts valid import with append strategy', () => {
    const result = ImportSchema.safeParse({ data: validData, merge_strategy: 'append' });
    expect(result.success).toBe(true);
  });

  it('rejects invalid merge_strategy', () => {
    const result = ImportSchema.safeParse({ data: validData, merge_strategy: 'invalid' });
    expect(result.success).toBe(false);
  });

  it('rejects missing merge_strategy', () => {
    const result = ImportSchema.safeParse({ data: validData });
    expect(result.success).toBe(false);
  });

  it('accepts restore_archived as a boolean and refuses anything else (#363)', () => {
    expect(ImportSchema.safeParse({ data: validData, merge_strategy: 'append', restore_archived: true }).success).toBe(true);
    expect(ImportSchema.safeParse({ data: validData, merge_strategy: 'append', restore_archived: false }).success).toBe(true);
    for (const wrong of ['yes', 'true', 1, null]) {
      expect(ImportSchema.safeParse({ data: validData, merge_strategy: 'append', restore_archived: wrong }).success, String(wrong)).toBe(false);
    }
  });

  // #407: `--trust` is a CLI-only second argument to `importMemories`, never
  // a field of this schema — `.strict()` is what makes that true for MCP
  // `import` and `POST /v1/import`, which both parse the request body
  // against this exact schema before calling the core function with one
  // argument.
  it('refuses an extra `trust` field — MCP and HTTP cannot reach --trust (#407)', () => {
    const result = ImportSchema.safeParse({ data: validData, merge_strategy: 'append', trust: true });
    expect(result.success).toBe(false);
  });
});

describe('BriefingSchema scope identifiers', () => {
  it('preserves validation of the optional legacy recipient without requiring it', () => {
    const parsed = BriefingSchema.parse({ project: 'memesh', recipient: 'cafe\u0301-reviewer' });
    expect(parsed.recipient).toBe('caf\u00e9-reviewer');
    const bad = BriefingSchema.safeParse({ project: 'memesh', recipient: '/root' });
    expect(bad.success).toBe(false);
    const message = bad.success ? '' : bad.error.issues.map((i) => i.message).join(' | ');
    expect(message).toContain('recipient must be a stable identifier, not a filesystem path');
    // Both fields stay optional: a generic briefing has no recipient identity.
    expect(BriefingSchema.safeParse({}).success).toBe(true);
  });
});
