#!/usr/bin/env bash
# upgrade-plugin.sh — puts a verified release of the Claude Code plugin in place.
#
# Not a command to run by hand to "update": `memesh update` is (it checks the release's source and backs up your
# database first, then runs this with the release's commit pinned). Run on its own, without a pin, this only PUTS
# BACK the commit the plugin registry already records (a repair); it does not move to a newer one.
#
# Use (what `memesh update` runs):
#   MEMESH_UPGRADE_PIN_COMMIT=<40-hex release commit> MEMESH_UPGRADE_EXPECT_VERSION=<version> bash scripts/upgrade-plugin.sh
#
# What it does:
#   1. Fetches the marketplace cache under
#      ${CLAUDE_CONFIG_DIR:-~/.claude}/plugins/marketplaces/pcircle-memesh
#      from origin and checks that the pinned commit is part of its history (nothing is moved yet).
#   2. Reads the new version from .claude-plugin/marketplace.json at the exact
#      marketplace commit that will be installed, and checks it against the release; only then is the
#      checkout fast-forwarded to that commit (and a checkout that cannot be is left alone: the install
#      uses the commit's own files).
#   3. Stages a new install cache under the same Claude config root at
#      plugins/cache/pcircle-memesh/memesh/<new-version>/,
#      from `git archive` of the exact recorded commit (never the marketplace
#      checkout's working tree, which can hold uncommitted or tampered files).
#   4. Installs runtime deps inside that cache with `npm ci --omit=dev --ignore-scripts`: the lockfile of that commit decides every version
#      (a missing or out-of-date lock stops the update, rather than resolving newer versions), and nobody is watching a background update,
#      so no dependency may run its own install script.
#   5. Patches plugins/installed_plugins.json under that config root to point at the
#      new version + path, rolling the cache swap back if the write fails,
#      the registry changed underneath it, or a signal interrupts the swap.
#   A same-version refresh (marketplace moved, version did not) is staged next
#   to the live cache and swapped in only after npm install succeeded.
#   The whole run holds a lock directory so two invocations cannot race.
#
# Why this exists:
#   Claude Code's plugin marketplace pins versions at install time and
#   does not auto-update. Without this script, every user on an old
#   version has to uninstall + reinstall from the /plugin UI to pick
#   up a new release — even for security advisories.

set -uo pipefail

# An environment that points git somewhere else (a hook of another repository, a worktree) would make every `git -C` below read the wrong repository.
unset GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE GIT_COMMON_DIR GIT_OBJECT_DIRECTORY GIT_ALTERNATE_OBJECT_DIRECTORIES GIT_PREFIX GIT_NAMESPACE

# A path as one word of a command printed for the owner to paste. Single quotes
# switch off every expansion, so a directory name holding $(...) or a backtick
# cannot run anything; double quotes would not.
shq() { local q="'\\''"; printf "'%s'" "${1//\'/$q}"; }

# D9: removes every OTHER stale version directory under $root, not just the
# one an upgrade just swapped out. Before the atomic-swap rename elsewhere in
# this script, an interrupted or pre-this-mechanism upgrade could leave a
# version directory behind with nothing left to remove it later — measured
# on a real machine: 9 old version directories, 1.2 GB, accumulated with no
# bound. Only entries whose full name is exactly `<major>.<minor>.<patch>`
# are touched, so a `.staging-*`/`.previous-*` marker from a genuinely
# concurrent run (should be impossible under $LOCK_DIR, but this check does
# not rely on that) or anything else unexpected under $root is left alone.
# $keep_version is always excluded; an optional $also_keep protects a second
# name — the registry's OWN recorded install path (however it is spelled),
# so the noncanonical-path repair in section 2 below can keep leaving that
# one directory alone for a human to clean up, exactly as it already did
# before this function existed.
#
# Defined this early, and callable on its own, so
# `tests/upgrade-plugin-cache-sweep.test.ts` can source this file with
# MEMESH_UPGRADE_PLUGIN_SOURCE_ONLY=1 (below) and call it directly against a
# throwaway root — testing the shipped function, not a hand-copied
# reimplementation of it — without running the rest of this script, which
# talks to a real Claude Code marketplace checkout.
sweep_stale_cache_versions() {
  local root="$1" keep_version="$2" also_keep="${3:-}" entry name
  [ -d "$root" ] || return 0
  for entry in "$root"/*; do
    [ -d "$entry" ] || continue
    name="$(basename "$entry")"
    [ "$name" = "$keep_version" ] && continue
    [ -n "$also_keep" ] && [ "$name" = "$also_keep" ] && continue
    if printf '%s' "$name" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+$'; then
      rm -rf "$entry" 2>/dev/null
      if [ -e "$entry" ]; then
        echo "WARNING: could not remove stale cached version at $entry — remove it manually." >&2
      fi
    fi
  done
}

# Test-only escape hatch: source this file with this variable set to load
# `sweep_stale_cache_versions` (and any other function defined above this
# guard) without running the rest of the script. `return` exits a sourced
# file without killing the parent shell; `|| exit 0` is the fallback for the
# (unsupported, but harmless to guard) case of someone executing the script
# directly with the variable set.
if [ "${MEMESH_UPGRADE_PLUGIN_SOURCE_ONLY:-0}" = "1" ]; then
  return 0 2>/dev/null || exit 0
fi

if [ -n "${CLAUDE_CONFIG_DIR:-}" ]; then
  CLAUDE_CONFIG_ROOT="$CLAUDE_CONFIG_DIR"
elif [ -n "${HOME:-}" ]; then
  CLAUDE_CONFIG_ROOT="$HOME/.claude"
else
  echo "ERROR: neither CLAUDE_CONFIG_DIR nor HOME is set, so the Claude Code config root cannot be resolved safely." >&2
  echo "       Set CLAUDE_CONFIG_DIR to the active Claude Code config directory, then retry." >&2
  exit 1
fi
MARKETPLACE_DIR="$CLAUDE_CONFIG_ROOT/plugins/marketplaces/pcircle-memesh"
INSTALL_REGISTRY="$CLAUDE_CONFIG_ROOT/plugins/installed_plugins.json"
CACHE_ROOT="$CLAUDE_CONFIG_ROOT/plugins/cache/pcircle-memesh/memesh"
LOCK_DIR="$CACHE_ROOT.lock"
# Doctor supplies the digest of the one installed entry it selected and verified.
REPAIR_ENTRY_SHA256="${MEMESH_UPGRADE_REPAIR_ENTRY_SHA256:-}"
if [ -n "$REPAIR_ENTRY_SHA256" ] && {
  ! [[ "$REPAIR_ENTRY_SHA256" =~ ^[0-9a-f]{64}$ ]] \
  || ! [[ "${MEMESH_UPGRADE_PIN_COMMIT:-}" =~ ^[0-9a-f]{40}$ ]] \
  || ! [[ "${MEMESH_UPGRADE_EXPECT_VERSION:-}" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$ ]];
}; then
  echo "ERROR: scoped repair requires a selected registry entry and an exact release pin and version." >&2
  exit 1
fi
# Use the checker shipped beside this upgrade script, not a file newly staged
# from the target commit. This keeps upgrades from legacy marketplace commits
# testable and prevents a target archive from disabling its own validation.
UPGRADE_SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
PLUGIN_ARTIFACT_CHECKER="$UPGRADE_SCRIPT_DIR/check-plugin-hook-artifact.mjs"

# ─── Pre-flight ────────────────────────────────────────────────────────────
if [ ! -d "$MARKETPLACE_DIR" ]; then
  echo "ERROR: marketplace cache not found at $MARKETPLACE_DIR" >&2
  echo "       Install the plugin from the Claude Code /plugin UI first." >&2
  exit 1
fi
if [ -L "$INSTALL_REGISTRY" ]; then
  echo "ERROR: installed_plugins.json is a symlink at $INSTALL_REGISTRY — refusing to replace a host-owned link." >&2
  echo "       Restore a regular Claude Code registry file, then retry." >&2
  exit 1
fi
if [ ! -f "$INSTALL_REGISTRY" ]; then
  echo "ERROR: installed_plugins.json not found at $INSTALL_REGISTRY" >&2
  echo "       Install the plugin from the Claude Code /plugin UI first." >&2
  exit 1
fi
if ! command -v node >/dev/null 2>&1; then
  echo "ERROR: node is not on PATH (needed to read/write JSON safely)." >&2
  exit 1
fi
if ! command -v npm >/dev/null 2>&1; then
  echo "ERROR: npm is not on PATH (needed to install runtime deps)." >&2
  exit 1
fi
if ! command -v git >/dev/null 2>&1; then
  echo "ERROR: git is not on PATH (needed to fetch and archive the marketplace commit)." >&2
  exit 1
fi
if ! command -v tar >/dev/null 2>&1; then
  echo "ERROR: tar is not on PATH (needed to unpack the exact marketplace commit)." >&2
  exit 1
fi

# ─── Lock: one upgrade at a time ───────────────────────────────────────────
# `mkdir` is atomic on POSIX. Refuse immediately instead of waiting on an
# ownerless directory whose process identity cannot be proven.
STAGE_PATH=""
PREVIOUS_PATH=""
NEW_INSTALL_PATH=""
HAD_LIVE_CACHE=0
SWAP_PENDING=0
LOCK_HELD=0
cleanup_on_exit() {
  exit_status=$?
  trap - EXIT INT TERM HUP
  if [ "$SWAP_PENDING" = 1 ]; then
    should_rollback=0
    if [ -e "$PREVIOUS_PATH" ] || [ -L "$PREVIOUS_PATH" ]; then
      should_rollback=1
    elif [ "$HAD_LIVE_CACHE" = 0 ] && { [ -e "$NEW_INSTALL_PATH" ] || [ -L "$NEW_INSTALL_PATH" ]; }; then
      should_rollback=1
    fi
    if [ "$should_rollback" = 1 ]; then
      echo "ERROR: upgrade interrupted during the cache swap — restoring the previous state." >&2
      SWAP_PENDING=0
      if ! rollback_swap; then
        echo "ERROR: automatic rollback failed; follow the recovery instructions above." >&2
      fi
    fi
  fi
  [ -n "$STAGE_PATH" ] && rm -rf "$STAGE_PATH"
  [ "$LOCK_HELD" = 1 ] && rmdir "$LOCK_DIR" 2>/dev/null
  exit "$exit_status"
}
handle_signal() { exit "$1"; }
install_signal_traps() {
  trap 'handle_signal 130' INT
  trap 'handle_signal 143' TERM
  trap 'handle_signal 129' HUP
}
trap cleanup_on_exit EXIT
install_signal_traps

if ! mkdir "$LOCK_DIR" 2>/dev/null; then
  if [ -d "$LOCK_DIR" ]; then
    echo "ERROR: could not acquire the upgrade lock at $LOCK_DIR — another upgrade may be running." >&2
    echo "       If nothing else is actually running (a previous run crashed and left the lock behind): rmdir $(shq "$LOCK_DIR")" >&2
  else
    echo "ERROR: could not create the upgrade lock at $LOCK_DIR." >&2
    echo "       Its parent must exist and be writable: ${LOCK_DIR%/*}" >&2
  fi
  exit 1
fi
LOCK_HELD=1

# ─── 1. The marketplace checkout ──────────────────────────────────────────
# This script has two jobs, and only one of them may move to another release.
#
#   * With MEMESH_UPGRADE_PIN_COMMIT (the automatic updater and `memesh update`, after they checked the release's
#     provenance): fetch, check that the pinned commit is part of the marketplace history, and only then fast-forward
#     the checkout to THAT commit (never to whatever origin's branch holds now).
#   * Without it (`memesh upgrade-plugin`, the repair buttons of doctor): this puts back the commit the install
#     already records, and nothing else. The checkout is not fetched and not moved: a release nobody verified must not
#     be installed because it happens to be the newest thing on main. To change version, use `memesh update`.
if [ -n "${MEMESH_UPGRADE_PIN_COMMIT:-}" ]; then
# The form of the pin is checked before anything is asked of the network.
MARKETPLACE_SHA="$MEMESH_UPGRADE_PIN_COMMIT"
if ! [[ "$MARKETPLACE_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "ERROR: MEMESH_UPGRADE_PIN_COMMIT is not a full 40-hex commit: $MARKETPLACE_SHA" >&2
  exit 1
fi
# The release is fetched from, and its commit is checked against, the checkout's origin: that origin has to BE the official
# repository (the raw configured address; git's url.<base>.insteadOf rewrites only what a fetch then asks, not this value).
ORIGIN_URL="$(git -C "$MARKETPLACE_DIR" config --get remote.origin.url 2>/dev/null)" || ORIGIN_URL=""
case "$ORIGIN_URL" in
  https://github.com/PCIRCLE-AI/memesh.git|https://github.com/PCIRCLE-AI/memesh|git@github.com:PCIRCLE-AI/memesh.git|git@github.com:PCIRCLE-AI/memesh) ;;
  # The repository was called memesh-llm-memory before it was renamed (GitHub redirects the old name), and installs made then keep it.
  https://github.com/PCIRCLE-AI/memesh-llm-memory.git|https://github.com/PCIRCLE-AI/memesh-llm-memory|git@github.com:PCIRCLE-AI/memesh-llm-memory.git|git@github.com:PCIRCLE-AI/memesh-llm-memory) ;;
  *)
    echo "ERROR: the marketplace checkout's origin is ${ORIGIN_URL:-not set}, not the official repository (https://github.com/PCIRCLE-AI/memesh.git), so a release pinned from it cannot be trusted. The marketplace checkout was not changed." >&2
    exit 1
    ;;
esac
echo "==> Fetching the pinned release from marketplace origin..."
(
  cd "$MARKETPLACE_DIR" || exit 1
  CURRENT_BRANCH="$(git symbolic-ref --quiet --short HEAD 2>/dev/null)" || {
    echo "ERROR: marketplace cache is on a detached HEAD — refusing to guess which branch to update." >&2
    exit 1
  }
  FETCH_ERROR="$(git fetch --quiet origin "refs/heads/$CURRENT_BRANCH:refs/remotes/origin/$CURRENT_BRANCH" 2>&1)" || {
    echo "ERROR: git fetch failed in $MARKETPLACE_DIR: $FETCH_ERROR" >&2
    exit 1
  }
) || exit 1

# ─── 1b. Check the pin BEFORE anything in the checkout moves ──────────────
# A pin that is refused must leave the marketplace checkout exactly where it was.
PIN_BRANCH="$(git -C "$MARKETPLACE_DIR" symbolic-ref --quiet --short HEAD 2>/dev/null)" || PIN_BRANCH=""
if [ -z "$PIN_BRANCH" ] \
  || ! git -C "$MARKETPLACE_DIR" cat-file -e "$MARKETPLACE_SHA^{commit}" 2>/dev/null \
  || ! git -C "$MARKETPLACE_DIR" merge-base --is-ancestor "$MARKETPLACE_SHA" "origin/$PIN_BRANCH" 2>/dev/null; then
  echo "ERROR: the release's commit $MARKETPLACE_SHA is not part of the marketplace history — refusing to install something that is not that release. The marketplace checkout was not changed." >&2
  exit 1
fi
# What is archived and recorded is a commit, even if the pin named an annotated tag's object.
MARKETPLACE_SHA="$(git -C "$MARKETPLACE_DIR" rev-parse "$MARKETPLACE_SHA^{commit}" 2>/dev/null)" || {
  echo "ERROR: could not resolve the release's commit $MEMESH_UPGRADE_PIN_COMMIT in the marketplace checkout." >&2
  exit 1
}
echo "==> Release commit: $MARKETPLACE_SHA"
else
  # Repair: the commit to put back comes from the registry (below); the checkout stays where it is.
  MARKETPLACE_SHA="$(git -C "$MARKETPLACE_DIR" rev-parse HEAD 2>/dev/null)" || {
    echo "ERROR: could not read the marketplace checkout's commit ($MARKETPLACE_DIR)" >&2
    exit 1
  }
fi

# ─── 2. Bind the exact marketplace commit and read its version ────────────
# MARKETPLACE_SHA is the commit that is archived below: the release's pinned commit (checked in 1b), or, for a repair,
# the commit the registry records (chosen further down). It is never "whatever the branch holds now".
if ! [[ "$MARKETPLACE_SHA" =~ ^[0-9a-f]{40}$ ]]; then
  echo "ERROR: marketplace HEAD is not a full 40-hex commit: $MARKETPLACE_SHA" >&2
  exit 1
fi

# Which registry entry is THIS install? Claude Code keeps one entry per scope
# (user / project / local); reading entries[0] on a machine with two of them
# reports another cache's version and sha, and section 5 would then rewrite
# the wrong entry. Pick the entry whose installPath sits under this cache
# root; fall back only to a sole legacy entry with no installPath; refuse when
# a path points elsewhere or the registry is ambiguous. Resolve authority and
# capture its index/version/sha and the complete registry digest in this ONE
# read. The index is used later only after the registry's exact bytes still
# match this digest, so a concurrent reorder cannot redirect the write.
read_entry_snapshot() {
  INSTALL_REGISTRY="$INSTALL_REGISTRY" CACHE_ROOT="$CACHE_ROOT" NEW_VERSION="$1" \
    CLAUDE_CONFIG_ROOT="$CLAUDE_CONFIG_ROOT" REPAIR_ENTRY_SHA256="$REPAIR_ENTRY_SHA256" node -e "
  const fs = require('fs'), path = require('path'), crypto = require('crypto');
  const registryPath = process.env.INSTALL_REGISTRY;
  let before, fd;
  try {
    before = fs.lstatSync(registryPath, { bigint: true });
    if (!before.isFile() || before.isSymbolicLink()) {
      process.stdout.write('identity-changed');
      process.exit(0);
    }
    fd = fs.openSync(registryPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  } catch (error) {
    const raceCodes = new Set(['ELOOP', 'ENOENT', 'ENOTDIR']);
    process.stdout.write(raceCodes.has(error && error.code) ? 'identity-changed' : 'unreadable');
    process.exit(0);
  }
  let opened, registryText;
  try {
    opened = fs.fstatSync(fd, { bigint: true });
    registryText = fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
  const after = fs.lstatSync(registryPath, { bigint: true });
  const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
  if (!before.isFile() || before.isSymbolicLink() || !sameFile(before, opened) || !sameFile(opened, after)) {
    process.stdout.write('identity-changed');
    process.exit(0);
  }
  const registrySha256 = crypto.createHash('sha256').update(registryText).digest('hex');
  const j = JSON.parse(registryText);
  const raw = j && j.plugins ? j.plugins['memesh@pcircle-memesh'] : undefined;
  const entries = raw === undefined ? [] : raw;
  const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!Array.isArray(entries) || entries.some(entry => !isRecord(entry))) {
    process.stdout.write('malformed');
    process.exit(0);
  }
  if (entries.length === 0) { process.stdout.write('none'); process.exit(0); }
  const root = path.resolve(process.env.CACHE_ROOT) + path.sep;
  const underRoot = entries
    .map((e, i) => i)
    .filter(i => {
      const e = entries[i];
      return typeof e.installPath === 'string'
        && path.isAbsolute(e.installPath)
        && (path.resolve(e.installPath) + path.sep).startsWith(root);
    });
  // Exactly one entry lives under this cache root: use it. A sole legacy
  // entry with no usable installPath is also identifiable. Anything else — none
  // matching with several entries present, or more than one matching — is
  // ambiguous; guessing which scope to touch is how the wrong one gets
  // rewritten.
  let index;
  if (underRoot.length === 1) index = underRoot[0];
  const sole = entries.length === 1 ? entries[0] : null;
  const soleHasPath = sole && typeof sole.installPath === 'string' && sole.installPath.length > 0;
  if (underRoot.length === 0 && sole && !soleHasPath) index = 0;
  if (underRoot.length === 0 && soleHasPath) { process.stdout.write('outside-root'); process.exit(0); }
  // Two different, accurate refusals: several entries live under this root
  // (which one is THIS install?) vs. none do and there is more than one
  // entry (nothing to disambiguate by at all). Collapsing both into one
  // 'ambiguous' value produced a message that said 'none of them lives
  // under \$CACHE_ROOT' even when the real problem was the opposite —
  // several of them did.
  if (index === undefined) {
    process.stdout.write(underRoot.length > 1 ? 'ambiguous-multiple' : 'ambiguous-none');
    process.exit(0);
  }
  const entry = entries[index];
  const version = typeof entry.version === 'string' && !/[\\r\\n\\t]/.test(entry.version)
    ? entry.version
    : 'unknown';
  const sha = typeof entry.gitCommitSha === 'string' && /^[0-9a-f]{40}$/.test(entry.gitCommitSha)
    ? entry.gitCommitSha
    : 'unknown';
  const expectedPath = path.join(path.resolve(process.env.CACHE_ROOT), process.env.NEW_VERSION);
  const installPathState = typeof entry.installPath === 'string'
    && path.isAbsolute(entry.installPath)
    && path.resolve(entry.installPath) === expectedPath
    ? 'canonical'
    : 'noncanonical';
  if (process.env.REPAIR_ENTRY_SHA256) {
    const entryDigest = crypto.createHash('sha256').update(JSON.stringify(entry)).digest('hex');
    if (entries.length !== 1 || version !== process.env.NEW_VERSION || installPathState !== 'canonical'
      || entryDigest !== process.env.REPAIR_ENTRY_SHA256) {
      process.stdout.write('repair-target-changed');
      process.exit(0);
    }
    try {
      const configRoot = process.env.CLAUDE_CONFIG_ROOT;
      const expectedRealPath = path.join(fs.realpathSync(configRoot), path.relative(configRoot, expectedPath));
      if (!fs.lstatSync(expectedPath).isDirectory() || fs.realpathSync(expectedPath) !== expectedRealPath) {
        throw new Error('not a canonical directory');
      }
    } catch {
      process.stdout.write('repair-target-changed');
      process.exit(0);
    }
  }
  // D9's cache sweep must never remove a directory the registry ITSELF
  // still points to, canonical or not — this is the one directory the
  // 'noncanonical … repairing it' path above (section 2) deliberately
  // leaves in place. Reported as a bare basename, and only when that
  // basename resolves back under this same cache root with no '..'
  // segment, so a crafted absolute installPath from a tampered registry
  // cannot smuggle an arbitrary path into the sweep's exclusion list.
  const rootDir = path.resolve(process.env.CACHE_ROOT);
  let recordedBasename = '';
  if (typeof entry.installPath === 'string' && path.isAbsolute(entry.installPath)) {
    const resolved = path.resolve(entry.installPath);
    const base = path.basename(resolved);
    if (path.join(rootDir, base) === resolved && !/[\\r\\n\\t]/.test(base)) {
      recordedBasename = base;
    }
  }
  process.stdout.write(['selected', index, version, sha, registrySha256, installPathState, String(opened.dev), String(opened.ino), recordedBasename || '-'].join('\\t'));
"
}

# Without a pin this is a repair: it puts back the commit the registry says is installed, so that the files are those
# of a release that was installed through the verified path, whatever the checkout now holds. A registry that does
# not say which commit that is gives nothing verified to restore: refuse.
RECORDED_VERSION=""
if [ -z "${MEMESH_UPGRADE_PIN_COMMIT:-}" ]; then
  RECORDED_SNAPSHOT="$(read_entry_snapshot 0.0.0)" || {
    echo "ERROR: could not read the installed memesh entries from $INSTALL_REGISTRY" >&2
    exit 1
  }
  IFS=$'\t' read -r RECORDED_STATE _ RECORDED_VERSION RECORDED_SHA _ <<< "$RECORDED_SNAPSHOT"
  if [ "$RECORDED_STATE" != "selected" ]; then
    # identity-changed, unreadable, malformed, none, ambiguous...: the registry does not say which install this is, so which commit is
    # recorded for it is not known either. Going on would archive the checkout's current commit, which nobody verified.
    echo "ERROR: the plugin registry does not say which commit is installed ($RECORDED_STATE), so there is nothing verified to put back." >&2
    echo "       To update to the newest verified release: memesh update" >&2
    exit 1
  fi
  if ! [[ "$RECORDED_SHA" =~ ^[0-9a-f]{40}$ ]] || ! git -C "$MARKETPLACE_DIR" cat-file -e "$RECORDED_SHA^{commit}" 2>/dev/null; then
    echo "ERROR: this plugin install does not record a commit that is available in the marketplace checkout, so there is nothing verified to put back." >&2
    echo "       To update to the newest verified release: memesh update" >&2
    exit 1
  fi
  MARKETPLACE_SHA="$RECORDED_SHA"
fi

# Read from the same immutable commit that section 3 archives. A dirty tracked
# marketplace.json must never redirect committed bytes into a different
# version directory or produce a version/commit pair that never coexisted.
NEW_VERSION="$(
  git -C "$MARKETPLACE_DIR" show "$MARKETPLACE_SHA:.claude-plugin/marketplace.json" |
  node -e "
  const fs = require('fs');
  const j = JSON.parse(fs.readFileSync(0, 'utf8'));
  const e = (j.plugins || []).find(x => x && x.name === 'memesh');
  if (!e || typeof e.version !== 'string') { process.exit(2); }
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(e.version);
  const prerelease = match && match[4] ? match[4].split('.') : [];
  if (!match || prerelease.some(x => /^\d+$/.test(x) && x.length > 1 && x.startsWith('0'))) {
    console.error('ERROR: marketplace.json reported an unsafe version string: ' + e.version);
    process.exit(3);
  }
  process.stdout.write(e.version);
  "
)" || {
  echo "ERROR: could not read memesh version from marketplace.json at commit $MARKETPLACE_SHA" >&2
  exit 1
}

if [ -n "${MEMESH_UPGRADE_EXPECT_VERSION:-}" ] && [ "$NEW_VERSION" != "$MEMESH_UPGRADE_EXPECT_VERSION" ]; then
  echo "ERROR: the marketplace commit holds version $NEW_VERSION, but the release being installed is $MEMESH_UPGRADE_EXPECT_VERSION." >&2
  exit 1
fi

if [ -z "${MEMESH_UPGRADE_PIN_COMMIT:-}" ] && [ -n "$RECORDED_VERSION" ] && [ "$RECORDED_VERSION" != "unknown" ] && [ "$NEW_VERSION" != "$RECORDED_VERSION" ]; then
  echo "ERROR: the commit this install records holds version $NEW_VERSION but the registry says $RECORDED_VERSION — refusing to guess. To update to the newest verified release: memesh update" >&2
  exit 1
fi

# Everything that can refuse has refused. Only now is the marketplace checkout moved to the release (so that it and the install agree
# for Claude Code and for `memesh doctor`). The install itself is the commit's own files (git archive, below), so a checkout that cannot be
# fast-forwarded (edited tracked files, local commits) is left alone, with a warning, and does not stop it.
if [ -n "${MEMESH_UPGRADE_PIN_COMMIT:-}" ] && [ -z "$REPAIR_ENTRY_SHA256" ]; then
  FF_ERROR="$(git -C "$MARKETPLACE_DIR" merge --ff-only "$MARKETPLACE_SHA" --quiet 2>&1)" || {
    echo "WARNING: the marketplace checkout was not moved to the release ($FF_ERROR); it stays where it is. The install uses the release's own files." >&2
  }
fi

echo "==> Target version: $NEW_VERSION"
NEW_INSTALL_PATH="$CACHE_ROOT/$NEW_VERSION"

ENTRY_SNAPSHOT="$(read_entry_snapshot "$NEW_VERSION")" || {
  echo "ERROR: could not read the installed memesh entries from $INSTALL_REGISTRY" >&2
  exit 1
}
IFS=$'\t' read -r ENTRY_STATE ENTRY_INDEX CURRENT_VERSION INSTALLED_SHA ORIGINAL_REGISTRY_SHA256 INSTALL_PATH_STATE ORIGINAL_REGISTRY_DEV ORIGINAL_REGISTRY_INO RECORDED_INSTALL_BASENAME <<< "$ENTRY_SNAPSHOT"
[ "$RECORDED_INSTALL_BASENAME" = "-" ] && RECORDED_INSTALL_BASENAME=""
case "$ENTRY_STATE" in
  repair-target-changed)
    echo "ERROR: scoped repair requires the original canonical cache and registry entry at $NEW_INSTALL_PATH." >&2
    exit 1
    ;;
  identity-changed)
    echo "ERROR: installed_plugins.json changed file identity while this upgrade was reading it — refusing to continue." >&2
    exit 1
    ;;
  unreadable)
    echo "ERROR: installed_plugins.json could not be opened safely at $INSTALL_REGISTRY — refusing to continue." >&2
    exit 1
    ;;
  ambiguous-multiple)
    echo "ERROR: installed_plugins.json lists several memesh entries under $CACHE_ROOT — refusing to guess which one to upgrade." >&2
    exit 1
    ;;
  ambiguous-none)
    echo "ERROR: installed_plugins.json lists several memesh entries and none of them lives under $CACHE_ROOT — refusing to guess which one to upgrade." >&2
    exit 1
    ;;
  outside-root)
    echo "ERROR: the only memesh entry in installed_plugins.json lives outside $CACHE_ROOT — refusing to guess which scope to upgrade." >&2
    exit 1
    ;;
  malformed)
    echo "ERROR: installed_plugins.json has a malformed memesh@pcircle-memesh entry — refusing to guess which scope to upgrade." >&2
    exit 1
    ;;
  none)
    # Refuse before touching the filesystem: section 6 has no entry to update.
    echo "ERROR: installed_plugins.json has no memesh@pcircle-memesh entry — nothing to upgrade in place." >&2
    echo "       Reinstall the plugin from the Claude Code /plugin UI." >&2
    exit 1
    ;;
esac
if [ "$ENTRY_STATE" != "selected" ] \
  || ! [[ "$ENTRY_INDEX" =~ ^[0-9]+$ ]] \
  || ! [[ "$ORIGINAL_REGISTRY_SHA256" =~ ^[0-9a-f]{64}$ ]] \
  || ! [[ "$ORIGINAL_REGISTRY_DEV" =~ ^[0-9]+$ ]] \
  || ! [[ "$ORIGINAL_REGISTRY_INO" =~ ^[0-9]+$ ]] \
  || { [ "$INSTALL_PATH_STATE" != "canonical" ] && [ "$INSTALL_PATH_STATE" != "noncanonical" ]; }; then
  echo "ERROR: could not select one installed memesh entry from $INSTALL_REGISTRY" >&2
  exit 1
fi

echo "==> Currently installed: $CURRENT_VERSION"

# Same version is NOT "same code". Claude Code keys the plugin cache by
# version, and so did this script — which is exactly how a machine that
# auto-updated between the `release: prepare v4.8.2` commit and the two fix
# PRs that merged under the same version kept serving a 4.8.2 that lacked
# them, and was told "Already at 4.8.2 — nothing to do." The registry
# records the commit the cache was staged from (section 5 below); compare
# that, not the version string. CURRENT_VERSION and INSTALLED_SHA came from
# the same authority-bound registry snapshot above.

if [ -n "$REPAIR_ENTRY_SHA256" ]; then
  echo "==> Repairing the selected $NEW_VERSION cache."
elif [ "$CURRENT_VERSION" = "$NEW_VERSION" ]; then
  if [ "$INSTALLED_SHA" = "$MARKETPLACE_SHA" ] \
    && [ "$INSTALL_PATH_STATE" = "canonical" ] \
    && [ -d "$NEW_INSTALL_PATH" ] \
    && [ ! -L "$NEW_INSTALL_PATH" ]; then
    echo "==> Already at $NEW_VERSION (commit ${MARKETPLACE_SHA:0:8}) — nothing to do."
    exit 0
  fi
  if [ "$INSTALLED_SHA" != "$MARKETPLACE_SHA" ]; then
    echo "==> $NEW_VERSION is installed, but the plugin cache was built from commit ${INSTALLED_SHA:0:8}"
    echo "    and the marketplace is at ${MARKETPLACE_SHA:0:8} — refreshing the cache in place."
  elif [ "$INSTALL_PATH_STATE" != "canonical" ]; then
    echo "==> $NEW_VERSION is recorded at a noncanonical cache path — repairing it at $NEW_INSTALL_PATH."
  else
    echo "==> $NEW_VERSION is recorded at $NEW_INSTALL_PATH, but that path is missing or not a real directory — repairing it."
  fi
fi

# ─── 3. Stage into a sibling, never into the live cache ───────────────────
# A same-version refresh targets the directory Claude Code is running from.
# Staging straight into it and then a failed npm install would leave new
# code with old or missing dependencies and the old registry sha — a broken
# install that the next restart loads. So: build the whole thing next to the
# live cache, and only swap once every step has succeeded.
STAGE_PATH="$CACHE_ROOT/.staging-$NEW_VERSION-$$"
PREVIOUS_PATH="$CACHE_ROOT/.previous-$NEW_VERSION-$$"

# Remove the failed candidate before restoring the previous cache. Never move
# the previous cache while the failed live path still exists: `mv` would nest
# it below that directory and make the postcondition look successful.
rollback_swap() {
  # Cache removal + restoration is one short recovery transaction. A second
  # signal after the failed candidate is removed but before the previous cache
  # is restored must not strand the install with only .previous-* left behind.
  trap '' INT TERM HUP
  rm -rf "$NEW_INSTALL_PATH" 2>/dev/null
  if [ -e "$NEW_INSTALL_PATH" ] || [ -L "$NEW_INSTALL_PATH" ]; then
    echo "ERROR: could not remove the broken cache at $NEW_INSTALL_PATH." >&2
    if [ -e "$PREVIOUS_PATH" ] || [ -L "$PREVIOUS_PATH" ]; then
      echo "       The previous cache is still intact at $PREVIOUS_PATH; installed_plugins.json remains unchanged." >&2
      echo "       Remove the broken cache, then restore the previous cache manually:" >&2
      echo "       rm -rf $(shq "$NEW_INSTALL_PATH")" >&2
      echo "       mv $(shq "$PREVIOUS_PATH") $(shq "$NEW_INSTALL_PATH")" >&2
    else
      echo "       installed_plugins.json was not updated to point at it, so it is orphaned. Remove it manually:" >&2
      echo "       rm -rf $(shq "$NEW_INSTALL_PATH")" >&2
    fi
    return 1
  fi
  if [ -e "$PREVIOUS_PATH" ] || [ -L "$PREVIOUS_PATH" ]; then
    mv "$PREVIOUS_PATH" "$NEW_INSTALL_PATH" 2>/dev/null
    if { [ -e "$NEW_INSTALL_PATH" ] || [ -L "$NEW_INSTALL_PATH" ]; } \
      && [ ! -e "$PREVIOUS_PATH" ] \
      && [ ! -L "$PREVIOUS_PATH" ]; then
      echo "Rollback succeeded: restored the previous cache; installed_plugins.json remains unchanged." >&2
      return 0
    fi
    echo "ERROR: could not restore the previous cache." >&2
    if [ -e "$PREVIOUS_PATH" ] || [ -L "$PREVIOUS_PATH" ]; then
      echo "       It is still intact at $PREVIOUS_PATH — move it back manually:" >&2
      echo "       mv $(shq "$PREVIOUS_PATH") $(shq "$NEW_INSTALL_PATH")" >&2
    else
      echo "       It is gone from $PREVIOUS_PATH and $NEW_INSTALL_PATH is also missing. This should not happen — check $CACHE_ROOT by hand." >&2
    fi
    return 1
  fi
  echo "Cleanup succeeded: no failed cache remains; installed_plugins.json remains unchanged." >&2
  return 0
}

echo "==> Staging $NEW_VERSION next to the cache..."
if ! rm -rf "$STAGE_PATH"; then
  echo "ERROR: could not clear the staging path at $STAGE_PATH — the live cache was not touched." >&2
  exit 1
fi
if ! mkdir -p "$STAGE_PATH"; then
  echo "ERROR: could not create the staging directory at $STAGE_PATH — the live cache was not touched." >&2
  exit 1
fi
# `git archive`, not `rsync` of the working tree: rsync would copy whatever
# is sitting in $MARKETPLACE_DIR right now, including files nobody committed
# — so a machine with a tampered or half-merged marketplace checkout could
# have those bytes installed while MARKETPLACE_SHA (recorded above, and
# written into the registry in section 6) truthfully names a clean commit
# that never contained them. `git archive` extracts exactly the tree at
# $MARKETPLACE_SHA; nothing untracked or uncommitted can reach the cache.
# node_modules and .git are never tracked, so they never appear in the
# archive; tests/benchmarks are tracked (real source) and are removed after
# extraction to keep the shipped cache the same shape as before.
git -C "$MARKETPLACE_DIR" archive "$MARKETPLACE_SHA" | tar -x -C "$STAGE_PATH" || {
  echo "ERROR: git archive failed — the live cache at $NEW_INSTALL_PATH was not touched" >&2
  exit 1
}
if ! rm -rf "$STAGE_PATH/tests" "$STAGE_PATH/benchmarks"; then
  echo "ERROR: could not remove development-only files from the staging copy — the live cache was not touched." >&2
  exit 1
fi

# ─── 4. Install runtime deps in the staging copy ──────────────────────────
echo "==> Installing runtime deps (this may take a minute)..."
# `npm ci`, not `npm install`: the lockfile of the commit decides every version, and a lock that is missing or does not match package.json stops the
# update. `npm install` would resolve the newest versions the registry has that day, and rewrite the lock.
if [ ! -f "$STAGE_PATH/package-lock.json" ] && [ ! -f "$STAGE_PATH/npm-shrinkwrap.json" ]; then
  echo "ERROR: this release carries no package-lock.json, so its runtime dependencies cannot be pinned — the live cache at $NEW_INSTALL_PATH was not touched" >&2
  exit 1
fi
NPM_OUTPUT="$(cd "$STAGE_PATH" && npm ci --omit=dev --ignore-scripts --no-audit --no-fund 2>&1)" || {
  echo "ERROR: npm ci failed in the staging copy — the live cache at $NEW_INSTALL_PATH was not touched" >&2
  printf '%s\n' "$NPM_OUTPUT" | head -n 12 >&2
  exit 1
}

# Validate a real staged plugin before moving it into the live cache. The
# host registry may load hooks immediately after the swap; a manifest that
# names a missing script would otherwise surface as a frightening `127` in the
# user's next session. Tiny legacy marketplace fixtures (and genuinely old
# plugin archives) have no plugin wiring to validate, so preserve their
# historical cache-refresh behavior; once wiring is present, the checker is
# mandatory and fail-closed. The checker itself comes from this script's
# installed release, never from the target archive being validated.
if [ -f "$STAGE_PATH/hooks/hooks.json" ] || [ -f "$STAGE_PATH/.claude-plugin/plugin.json" ] || [ -f "$STAGE_PATH/.codex-plugin/plugin.json" ]; then
  if [ ! -f "$PLUGIN_ARTIFACT_CHECKER" ]; then
    echo "ERROR: plugin artifact checker is missing beside the upgrade script — the live cache at $NEW_INSTALL_PATH was not touched" >&2
    exit 1
  fi
  if ! node "$PLUGIN_ARTIFACT_CHECKER" --root "$STAGE_PATH" --skip-pack; then
    echo "ERROR: staged plugin artifact integrity check failed — the live cache at $NEW_INSTALL_PATH was not touched" >&2
    exit 1
  fi
fi

# ─── 5. Swap the staged copy in ───────────────────────────────────────────
if [ -n "$REPAIR_ENTRY_SHA256" ]; then
  if [ "$(read_entry_snapshot "$NEW_VERSION")" != "$ENTRY_SNAPSHOT" ]; then
    echo "ERROR: the scoped repair target or registry changed during staging — the live cache was not touched." >&2
    exit 1
  fi
  # A host may have started while the repair was staging dependencies.
  if ! node --input-type=module -e '
    import { pathToFileURL } from "node:url";
    const { liveHostPids, updateControlDir } = await import(pathToFileURL(process.argv[1]));
    const live = liveHostPids(updateControlDir());
    process.exit(live !== null && live.length === 0 ? 0 : 1);
  ' "$UPGRADE_SCRIPT_DIR/../dist/core/auto-update.js"; then
    echo "ERROR: scoped repair could not confirm that MeMesh hosts are closed — the live cache was not touched." >&2
    exit 1
  fi
fi
if [ -e "$NEW_INSTALL_PATH" ] || [ -L "$NEW_INSTALL_PATH" ]; then
  HAD_LIVE_CACHE=1
fi
SWAP_PENDING=1
if [ "$HAD_LIVE_CACHE" = 1 ]; then
  mv "$NEW_INSTALL_PATH" "$PREVIOUS_PATH" || {
    SWAP_PENDING=0
    echo "ERROR: could not move the live cache aside — nothing was changed" >&2
    exit 1
  }
fi
mv "$STAGE_PATH" "$NEW_INSTALL_PATH" || {
  echo "ERROR: could not move the staged copy into place." >&2
  SWAP_PENDING=0
  rollback_swap
  exit 1
}

# ─── 6. Patch installed_plugins.json (last: the registry names a cache that exists) ──
# Compare the complete registry snapshot captured during authority selection,
# then write and rename in one Node process. Re-check the snapshot immediately
# before rename to detect host writes observed up to that point. Ignore signals
# only for this short registry critical section;
# before it, the signal trap restores the cache, and after it the registry and
# live path already agree.
if [ -n "$REPAIR_ENTRY_SHA256" ] && [ "$INSTALLED_SHA" = "$MARKETPLACE_SHA" ]; then
  echo "==> Checking installed_plugins.json..."
else
  echo "==> Updating installed_plugins.json..."
fi
trap '' INT TERM HUP
NEW_INSTALL_PATH="$NEW_INSTALL_PATH" \
NEW_VERSION="$NEW_VERSION" \
INSTALL_REGISTRY="$INSTALL_REGISTRY" \
MARKETPLACE_SHA="$MARKETPLACE_SHA" \
ORIGINAL_REGISTRY_SHA256="$ORIGINAL_REGISTRY_SHA256" \
ORIGINAL_REGISTRY_DEV="$ORIGINAL_REGISTRY_DEV" \
ORIGINAL_REGISTRY_INO="$ORIGINAL_REGISTRY_INO" \
ENTRY_INDEX="$ENTRY_INDEX" \
REPAIR_ENTRY_SHA256="$REPAIR_ENTRY_SHA256" \
node -e "
  const fs = require('fs'), path = require('path'), crypto = require('crypto');
  const registryPath = process.env.INSTALL_REGISTRY;
  const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');
  const expectedDev = BigInt(process.env.ORIGINAL_REGISTRY_DEV);
  const expectedIno = BigInt(process.env.ORIGINAL_REGISTRY_INO);
  const assertOriginalFile = stat => {
    if (!stat.isFile() || stat.isSymbolicLink() || stat.dev !== expectedDev || stat.ino !== expectedIno) {
      throw new Error('registry file identity changed since this upgrade started');
    }
  };
  const readOriginalFile = () => {
    const before = fs.lstatSync(registryPath, { bigint: true });
    assertOriginalFile(before);
    const fd = fs.openSync(registryPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      assertOriginalFile(opened);
      const text = fs.readFileSync(fd, 'utf8');
      assertOriginalFile(fs.lstatSync(registryPath, { bigint: true }));
      return { text, mode: Number(opened.mode & 0o777n) };
    } finally {
      fs.closeSync(fd);
    }
  };
  const original = readOriginalFile();
  const registryText = original.text;
  if (sha256(registryText) !== process.env.ORIGINAL_REGISTRY_SHA256) {
    console.error('the complete registry changed since this upgrade started');
    process.exit(2);
  }
  const j = JSON.parse(registryText);
  const registryMode = original.mode;
  const entries = j.plugins && j.plugins['memesh@pcircle-memesh'];
  const idx = Number(process.env.ENTRY_INDEX);
  const entry = Array.isArray(entries) ? entries[idx] : undefined;
  if (!Number.isSafeInteger(idx) || idx < 0 || entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
    console.error('the authority-selected registry entry is no longer structurally valid');
    process.exit(2);
  }
  // A same-commit scoped repair changes the cache bytes only.
  if (process.env.REPAIR_ENTRY_SHA256 && entry.gitCommitSha === process.env.MARKETPLACE_SHA) process.exit(0);
  entry.installPath = process.env.NEW_INSTALL_PATH;
  entry.version = process.env.NEW_VERSION;
  entry.lastUpdated = new Date().toISOString();
  // Read once above (MARKETPLACE_SHA); the staleness check compares against it next run.
  entry.gitCommitSha = process.env.MARKETPLACE_SHA;
  entries[idx] = entry;
  const sameFile = (a, b) => a.dev === b.dev && a.ino === b.ino;
  let tmpDir, tmpDirIdentity, tmpPath, tmpFd, tmpIdentity;
  const cleanupTemp = () => {
    if (tmpFd !== undefined) {
      try { fs.closeSync(tmpFd); } catch {}
      tmpFd = undefined;
    }
    if (tmpPath && tmpIdentity) {
      try {
        const named = fs.lstatSync(tmpPath, { bigint: true });
        if (named.isFile() && !named.isSymbolicLink() && sameFile(named, tmpIdentity)) {
          fs.unlinkSync(tmpPath);
        }
      } catch {}
    }
    if (tmpDir && tmpDirIdentity) {
      try {
        const named = fs.lstatSync(tmpDir, { bigint: true });
        if (named.isDirectory() && !named.isSymbolicLink() && sameFile(named, tmpDirIdentity)) {
          fs.rmdirSync(tmpDir);
        }
      } catch {}
    }
  };
  const assertTempDir = () => {
    const named = fs.lstatSync(tmpDir, { bigint: true });
    if (!named.isDirectory() || named.isSymbolicLink() || !sameFile(named, tmpDirIdentity)) {
      throw new Error('registry temporary directory identity changed before the atomic write');
    }
  };
  const assertTempFile = stat => {
    if (!stat.isFile() || stat.isSymbolicLink() || !sameFile(stat, tmpIdentity)) {
      throw new Error('registry temporary file identity changed before the atomic write');
    }
  };
  try {
    const registryDir = path.dirname(registryPath);
    tmpDir = fs.mkdtempSync(path.join(registryDir, '.' + path.basename(registryPath) + '.tmp-'));
    tmpDirIdentity = fs.lstatSync(tmpDir, { bigint: true });
    if (!tmpDirIdentity.isDirectory() || tmpDirIdentity.isSymbolicLink()) {
      throw new Error('registry temporary location is not a real directory');
    }
    tmpPath = path.join(tmpDir, 'registry.json');
    const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL
      | (fs.constants.O_NOFOLLOW || 0);
    tmpFd = fs.openSync(tmpPath, flags, registryMode);
    tmpIdentity = fs.fstatSync(tmpFd, { bigint: true });
    assertTempDir();
    assertTempFile(fs.lstatSync(tmpPath, { bigint: true }));
    fs.writeFileSync(tmpFd, JSON.stringify(j, null, 4) + '\n', 'utf8');
    fs.fchmodSync(tmpFd, registryMode);
    fs.fsyncSync(tmpFd);
    assertTempFile(fs.fstatSync(tmpFd, { bigint: true }));
    assertTempFile(fs.lstatSync(tmpPath, { bigint: true }));
    fs.closeSync(tmpFd);
    tmpFd = undefined;
    if (sha256(readOriginalFile().text) !== process.env.ORIGINAL_REGISTRY_SHA256) {
      throw new Error('the complete registry changed immediately before the atomic write');
    }
    assertOriginalFile(fs.lstatSync(registryPath, { bigint: true }));
    assertTempDir();
    assertTempFile(fs.lstatSync(tmpPath, { bigint: true }));
    fs.renameSync(tmpPath, registryPath);
    // rename is the commit point. Cleanup after it must never turn an applied
    // registry update into a reported failure and trigger a cache rollback.
    try { fs.rmdirSync(tmpDir); } catch {}
  } catch (err) {
    cleanupTemp();
    throw err;
  }
"
REGISTRY_STATUS=$?
if [ "$REGISTRY_STATUS" = 0 ]; then
  SWAP_PENDING=0
fi
install_signal_traps
if [ "$REGISTRY_STATUS" != 0 ]; then
  echo "ERROR: failed to update installed_plugins.json." >&2
  SWAP_PENDING=0
  rollback_swap
  exit 1
fi
rm -rf "$PREVIOUS_PATH" 2>/dev/null
if [ -e "$PREVIOUS_PATH" ] || [ -L "$PREVIOUS_PATH" ]; then
  echo "WARNING: upgrade succeeded, but the previous cache could not be removed at $PREVIOUS_PATH." >&2
  echo "         Remove it manually when no Claude Code process is using it: rm -rf $(shq "$PREVIOUS_PATH")" >&2
fi

# D9: sweep every OTHER stale version directory under $CACHE_ROOT, not just
# the one this run just swapped out — see `sweep_stale_cache_versions`'s own
# definition near the top of this file for why.
if [ -z "$REPAIR_ENTRY_SHA256" ]; then
  sweep_stale_cache_versions "$CACHE_ROOT" "$NEW_VERSION" "$RECORDED_INSTALL_BASENAME"
fi

# ─── 7. Done ─────────────────────────────────────────────────────────────
echo ""
echo "✓ MeMesh upgraded: $CURRENT_VERSION (${INSTALLED_SHA:0:8}) -> $NEW_VERSION (${MARKETPLACE_SHA:0:8})"
echo "  Install path: $NEW_INSTALL_PATH"
echo ""
echo "Next step: restart Claude Code so the new MCP server picks up."
