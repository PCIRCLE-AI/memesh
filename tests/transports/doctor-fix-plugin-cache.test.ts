import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const { startReinstall, install } = vi.hoisted(() => ({
  startReinstall: vi.fn((_root: string) => ({ started: true, message: 'A verified reinstall of this version was started in the background.' })),
  install: { serverFile: '' },
}));
vi.mock('../../src/core/auto-update.js', async (importOriginal) => ({ ...(await importOriginal<typeof import('../../src/core/auto-update.js')>()), startReinstall }));

// Load the route with the same package layout it sees in a real install.
vi.mock('url', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:url')>();
  return {
    ...actual,
    fileURLToPath: (url: URL | string) => String(url).endsWith('/src/transports/http/server.ts')
      ? install.serverFile
      : actual.fileURLToPath(url),
  };
});

let root: string;
let server: import('node:http').Server | undefined;

async function dashboard(channel: 'codex' | 'claude-code' | 'npm-global') {
  vi.resetModules();
  startReinstall.mockClear();
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'memesh-doctor-plugin-cache-'));
  const codexHome = path.join(root, 'codex-profile');
  const claudeHome = path.join(root, 'claude-profile');
  const npmPrefix = path.join(root, 'npm-global');
  const version = '4.13.0';
  const codexCache = path.join(codexHome, 'plugins', 'cache', 'pcircle-memesh', 'memesh', version);
  const claudeCache = path.join(claudeHome, 'plugins', 'cache', 'pcircle-memesh', 'memesh', version);
  const globalRoot = path.join(npmPrefix, ...(process.platform === 'win32' ? [] : ['lib']), 'node_modules', '@pcircle', 'memesh');
  const packageRoot = channel === 'npm-global' ? globalRoot : channel === 'codex' ? codexCache : claudeCache;
  vi.stubEnv('HOME', root);
  vi.stubEnv('CODEX_HOME', codexHome);
  vi.stubEnv('CLAUDE_CONFIG_DIR', claudeHome);
  vi.stubEnv('npm_config_prefix', npmPrefix);
  vi.stubEnv('MEMESH_DIR', root);
  vi.stubEnv('MEMESH_DB_PATH', path.join(root, 'test.db'));
  vi.stubEnv('MEMESH_AUTO_UPDATE', 'off');

  fs.mkdirSync(packageRoot, { recursive: true });
  fs.mkdirSync(codexCache, { recursive: true });
  fs.writeFileSync(path.join(packageRoot, 'package.json'), JSON.stringify({ name: '@pcircle/memesh', version }));
  install.serverFile = path.join(packageRoot, 'dist', 'transports', 'http', 'server.js');
  const { app } = await import('../../src/transports/http/server.js');
  await new Promise<void>((resolve) => { server = app.listen(0, '127.0.0.1', () => resolve()); });
  const { port } = server!.address() as { port: number };
  const origin = `http://127.0.0.1:${port}`;
  return {
    packageRoot,
    doctor: async () => (await fetch(`${origin}/v1/doctor`)).json(),
    fix: (id: string) => fetch(`${origin}/v1/doctor/fix`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ id }),
    }),
  };
}

afterEach(async () => {
  if (server) await new Promise<void>((resolve, reject) => server!.close((error) => error ? reject(error) : resolve()));
  server = undefined;
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe('POST /v1/doctor/fix for a plugin cache', () => {
  it.each(['codex', 'claude-code'] as const)('starts an installed %s plugin’s verified background reinstall', async (host) => {
    const { doctor, fix, packageRoot } = await dashboard(host);
    const report = await doctor();
    expect(report.data.checks).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'plugin-cache', fixId: 'plugin-cache-refresh' }),
    ]));

    const response = await fix('plugin-cache');
    const body = await response.json();
    expect(response.status).toBe(200);
    expect(body.success).toBe(true);
    expect(startReinstall).toHaveBeenCalledExactlyOnceWith(packageRoot);
    expect(body.data.action).toMatchObject({
      host, command: 'memesh update --reinstall',
      output: expect.stringContaining('verified reinstall of this version was started in the background'),
    });
    expect(body.data.restartRequired).toBe(true);
  });

  it('leaves repair guidance for a discovered cache without starting an npm-global reinstall', async () => {
    const { doctor, fix } = await dashboard('npm-global');
    const check = (await doctor()).data.checks.find((row: { id: string }) => row.id === 'plugin-cache-codex');
    expect(check.fix).toContain('memesh update --reinstall');
    expect(check).not.toHaveProperty('fixId');

    const response = await fix('plugin-cache-codex');
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ errorCode: 'operation.failed', error: expect.stringContaining('command line') });
    expect(startReinstall).not.toHaveBeenCalled();
  });
});
