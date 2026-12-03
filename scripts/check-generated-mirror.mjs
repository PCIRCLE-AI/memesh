import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { isMain } from './lib/verify-core.mjs';
import { npmSync } from './lib/npm-bin.mjs';

/**
 * Fail if any COMMITTED BUILD OUTPUT is stale.
 *
 * `npm run build` regenerates all three of these from source. If someone edited
 * source without regenerating and committing the output, the build just
 * rewrote it and this diff is non-empty.
 *
 *   scripts/hooks/_generated  — the F5 hook mirror of `src/core/paths.ts` and
 *     `src/storage/fts-index.ts`. Drift here is the class of bug behind the P0
 *     FTS omission: a hook wrote an entity but indexed it differently from
 *     core, so the memory was stored and unrecallable.
 *
 *   dist  — the compiled tree. This is not merely a convenience artefact:
 *     plugin-marketplace installs run `dist/` DIRECTLY, because they install
 *     with `--ignore-scripts` and never build. A stale `dist/` therefore ships
 *     code the repository does not describe, to the one install channel that
 *     cannot notice. `prepublishOnly` rebuilds before an npm publish, so npm
 *     users were never exposed — which is exactly why this could go unnoticed.
 *
 *   dashboard/dist — the single-file dashboard the HTTP server serves.
 *
 * Why this did not exist before: `dist/skills-manifest.json` carried a
 * `generated_at` timestamp, so every build produced a different file and "is
 * the committed output current?" had no answer a diff could give. The field was
 * written and never read (`doctor.ts` verifies `entries[].sha256` and nothing
 * else), so it is gone, and the build is now reproducible — verified by
 * building twice and comparing bytes.
 *
 * This script BUILDS, then diffs. It used to only diff, with a comment saying
 * "MUST run after `npm run build`" and nothing enforcing it — so
 * `npm run verify:release` on its own printed "✓ committed build output is
 * current" having built nothing, which is true of any tree whose `dist/`
 * matches `HEAD`, including one whose source was edited and never rebuilt.
 * That is the precise defect the gate exists to catch, reported as a pass. A
 * precondition stated in a comment is not a precondition; running the build
 * here costs ~4s and removes the ordering requirement instead of documenting
 * it.
 *
 * Extracted from an inline block in ci.yml because the publish workflow needs
 * the same gate and did not have it. Two hand-maintained copies of "what must
 * be true before this ships" is how the publish path ended up with fewer
 * checks than the PR path — the same shape as the hook and bin lists in
 * scripts/lib/executable-targets.mjs.
 */
const BUILD_OUTPUTS = ['scripts/hooks/_generated', 'dist'];

const COMPILER_SUFFIXES = ['.d.ts.map', '.d.ts', '.js.map', '.js'];

function filesBelow(root) {
  const files = [];
  const visit = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const absolute = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(absolute);
      else if (entry.isFile()) files.push(absolute);
    }
  };
  visit(root);
  return files;
}

export function findOrphanedTypeScriptOutputs(repoRoot) {
  const sourceRoot = path.join(repoRoot, 'src');
  const distRoot = path.join(repoRoot, 'dist');
  const sourceFamilies = new Set(
    filesBelow(sourceRoot)
      .filter(file => file.endsWith('.ts'))
      .map(file => path.relative(sourceRoot, file).slice(0, -3).split(path.sep).join('/')),
  );
  const orphanFiles = new Map();
  for (const file of filesBelow(distRoot)) {
    const relative = path.relative(distRoot, file).split(path.sep).join('/');
    const suffix = COMPILER_SUFFIXES.find(candidate => relative.endsWith(candidate));
    if (!suffix) continue;
    const family = relative.slice(0, -suffix.length);
    if (sourceFamilies.has(family)) continue;
    const files = orphanFiles.get(family) ?? [];
    files.push(relative);
    orphanFiles.set(family, files);
  }
  return [...orphanFiles]
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([family, files]) => ({ family, files: files.sort() }));
}

function mirrorFiles(root) {
  return new Map(filesBelow(root).map(file => [path.relative(root, file), fs.readFileSync(file)]));
}

export function findGeneratedMirrorDrift(candidateRoot, rebuiltRoot) {
  const candidate = mirrorFiles(candidateRoot);
  const rebuilt = mirrorFiles(rebuiltRoot);
  return [...new Set([...candidate.keys(), ...rebuilt.keys()])]
    .filter(file => !candidate.has(file) || !rebuilt.has(file) || !candidate.get(file).equals(rebuilt.get(file)))
    .sort();
}

function copySourceTree(repoRoot, scratch) {
  fs.mkdirSync(scratch, { recursive: true });
  const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: repoRoot, encoding: 'buffer', stdio: ['ignore', 'pipe', 'pipe'],
  }).toString('utf8').split('\0').filter(Boolean);
  for (const relative of listed) {
    if (relative === 'node_modules' || relative.startsWith('node_modules/')) continue;
    if (BUILD_OUTPUTS.some(output => relative === output || relative.startsWith(`${output}/`))) continue;
    const source = path.join(repoRoot, relative);
    const target = path.join(scratch, relative);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const stat = fs.lstatSync(source, { throwIfNoEntry: false });
    if (!stat) continue;
    if (stat.isSymbolicLink()) fs.symlinkSync(fs.readlinkSync(source), target);
    else fs.copyFileSync(source, target);
  }
  for (const output of BUILD_OUTPUTS) {
    const candidate = path.join(repoRoot, output);
    if (fs.existsSync(candidate)) fs.cpSync(candidate, path.join(scratch, output), { recursive: true });
    else fs.mkdirSync(path.join(scratch, output), { recursive: true });
  }
  const modules = path.join(repoRoot, 'node_modules');
  // Bundlers embed resolved dependency paths in source maps and license inventories.
  if (fs.existsSync(modules)) fs.cpSync(fs.realpathSync(modules), path.join(scratch, 'node_modules'), {
    recursive: true, verbatimSymlinks: true, mode: fs.constants.COPYFILE_FICLONE,
  });
}

export function main() {
  const repoRoot = process.cwd();
  const scratchRoot = mkdtempSync(path.join(tmpdir(), 'memesh-generated-mirror-'));
  const scratch = path.join(scratchRoot, 'tree');
  try {
    copySourceTree(repoRoot, scratch);
    try {
      npmSync(['run', 'build'], { cwd: scratch, stdio: ['ignore', 'pipe', 'pipe'], encoding: 'utf8' });
    } catch (err) {
      const detail = [err.stdout, err.stderr].filter(Boolean).join('').trim() || err.message;
      console.error('✗ build failed, so the staged output cannot be checked against source.\n' + detail);
      return 1;
    }

    const orphans = findOrphanedTypeScriptOutputs(scratch);
    if (orphans.length > 0) {
      console.error('✗ dist contains compiler output whose authoritative src module no longer exists:');
      for (const orphan of orphans) {
        console.error(`  ${orphan.family}: ${orphan.files.join(', ')}`);
      }
      return 1;
    }

    const drift = BUILD_OUTPUTS.flatMap(output => findGeneratedMirrorDrift(path.join(repoRoot, output), path.join(scratch, output)).map(file => `${output}/${file.split(path.sep).join('/')}`));

    // A local rebuild may be current on disk but missing from the staged candidate.
    const unstaged = execFileSync('git', ['ls-files', '--modified', '--others', '--exclude-standard', '--', ...BUILD_OUTPUTS], { encoding: 'utf8' }).trim();
    if (drift.length !== 0 || unstaged !== '') {
      console.error(
        `✗ staged build output is stale — run 'npm run build' and commit the regenerated files.\n` +
          `  plugin-marketplace installs run dist/ as committed; they never build.\n`
      );
      if (drift.length !== 0) console.error(drift.map(file => `  ${file}`).join('\n'));
      if (unstaged !== '') console.error(`unstaged build output:\n${unstaged}`);
      return 1;
    }

    console.log(`✓ staged build output (${BUILD_OUTPUTS.join(', ')}) is current`);
    return 0;
  } catch (err) {
    console.error('✗ could not check build output: ' + err.message.split('\n')[0]);
    return 1;
  } finally {
    rmSync(scratchRoot, { recursive: true, force: true });
  }
}

if (isMain(import.meta.url)) process.exitCode = main();
