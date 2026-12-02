import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { executedEntryPath, isMainModule } from '../../src/core/is-main-module.js';

const dirs: string[] = [];

afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

describe('isMainModule', () => {
  it('accepts an entry reached through a symlink', (ctx) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-main-module-'));
    dirs.push(dir);
    const target = path.join(dir, 'target.mjs');
    const link = path.join(dir, 'link.mjs');
    fs.writeFileSync(target, 'export {};\n');
    try {
      fs.symlinkSync(target, link);
    } catch {
      ctx.skip();
      return;
    }

    expect(isMainModule(pathToFileURL(fs.realpathSync(target)).href, link, [])).toBe(true);
  });

  it('allows an app started with node . to import a MeMesh entry without launching it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-import-entry-'));
    dirs.push(dir);
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ main: 'index.mjs' }));
    const host = new URL('../../dist/host-runtime/claude.js', import.meta.url).href;
    fs.writeFileSync(path.join(dir, 'index.mjs'), 'await import(' + JSON.stringify(host) + '); console.log("imported")');
    const child = spawnSync(process.execPath, ['.'], { cwd: dir, encoding: 'utf8', timeout: 10000 });
    expect(child.status, child.stderr).toBe(0);
    expect(child.stdout.trim()).toBe('imported');
  });

  it('does not mistake eval and stdin execution for a module entry', () => {
    expect(isMainModule(pathToFileURL(import.meta.url).href, 'ignored.mjs', ['-e'])).toBe(false);
    expect(isMainModule(pathToFileURL(import.meta.url).href, '-', [])).toBe(false);
  });

  it('throws when an apparent entry path cannot be resolved', () => {
    expect(() => isMainModule(pathToFileURL(import.meta.url).href, '/no/such/entry.mjs', [])).toThrow();
  });

  it('keeps the typed path for child-process ownership', () => {
    expect(executedEntryPath('file:///module.mjs', '/typed/entry.mjs')).toBe('/typed/entry.mjs');
    const modulePath = path.join(os.tmpdir(), 'memesh-module-entry.mjs');
    expect(executedEntryPath(pathToFileURL(modulePath).href, null as never)).toBe(modulePath);
  });
});
