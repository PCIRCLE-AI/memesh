import { ESLint } from 'eslint';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

describe('entry-point guard lint rule', () => {
  it('rejects the argv spellings that lose a symlinked entry point', async () => {
    const eslint = new ESLint({ cwd: repoRoot });
    for (const [filePath, code] of [
      ['scripts/future-entry.mjs', "if (process.argv[1] === import.meta.url) start();"],
      ['benchmarks/future-entry.mjs', "if (process.argv.at(1) === import.meta.url) start();"],
      ['src/transports/future-entry.ts', "const [, entry] = process.argv; if (entry) start();"],
    ]) {
      const [result] = await eslint.lintText(code, { filePath });
      expect(result.messages.filter(message => message.ruleId === 'no-restricted-syntax'), code).toHaveLength(1);
    }
  });

  it('keeps the shared helper free to read the entry path', async () => {
    const eslint = new ESLint({ cwd: repoRoot });
    const [result] = await eslint.lintFiles(['src/core/is-main-module.ts']);
    expect(result.errorCount).toBe(0);
  });
});
