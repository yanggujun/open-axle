#!/usr/bin/env node
/* eslint-disable no-console */
'use strict';

/**
 * publish-dynamic.js
 *
 * Publishes the package with the DYNAMIC version computed by scripts/version.js
 * (MAJOR.MINOR.BUILD_NUMBER) instead of the static "version" in package.json.
 *
 * Why this cannot be a lifecycle hook:
 *   npm reads package.json to learn the version BEFORE it runs `prepack`.
 *   In npm/lib/commands/pack.js, `pacote.manifest()` runs first and
 *   `libpack()` (which fires prepack) second. A hook could therefore rewrite
 *   the manifest INSIDE the tarball while npm still reported -- and the
 *   registry still recorded -- the stale static version.
 *
 * What this script does instead, in order:
 *   1. compute the dynamic version from scripts/version.js
 *   2. reject it if it is not valid semver, or if that version already exists
 *      on the registry (best effort: skipped when the registry is unreachable)
 *   3. delete the artifact folders first, exactly like `npm run make` does,
 *      by running `node scripts/clean.js`, so stale build output can never
 *      leak into the tarball; this ALWAYS runs, even for --skip-checks and
 *      --dry-run, because a dry-run still packs the tarball
 *   4. run `npm run prepublishOnly` (lint -> typecheck -> test -> build)
 *      unless --skip-checks is given
 *   5. rewrite ONLY the top-level "version" in package.json, preserving the
 *      file's formatting byte for byte otherwise
 *   6. `npm pack`  ->  out/open-axle-<dynamic>.tgz   (prepack still runs:
 *      mkdir out -> normalize-webpack -> strip-maps -> verify-package)
 *   7. restore package.json EXACTLY as it was, always, via try/finally
 *   8. `npm publish <tarball> --ignore-scripts`, so the artifact that was
 *      verified is precisely the artifact that is uploaded
 *
 * Usage:
 *   npm run publish:dynamic                    # full publish
 *   npm run publish:dynamic -- --dry-run       # everything except the upload
 *   npm run publish:dynamic -- --skip-checks   # skip lint/typecheck/test/build
 *
 * If the process is killed hard, package.json may be left rewritten. It is
 * tracked by git, so `git checkout -- package.json` always recovers it.
 */

const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const { computeVersion } = require('./version');

const root = path.resolve(__dirname, '..');
const pkgPath = path.join(root, 'package.json');
const outDir = path.join(root, 'out');

const argv = process.argv.slice(2);
const dryRun = argv.indexOf('--dry-run') !== -1;
const skipChecks = argv.indexOf('--skip-checks') !== -1 || dryRun;

const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function shellOption() {
  return process.platform === 'win32';
}

/**
 * Run a command in the project root, echoing its output.
 * Throws on a non-zero exit status.
 * @param {string} command
 * @param {string[]} args
 * @param {object} [options]
 * @returns {{ stdout: string, stderr: string }}
 */
function run(command, args, options) {
  const opts = Object.assign(
    { cwd: root, shell: shellOption(), encoding: 'utf8' },
    options || {}
  );
  const result = spawnSync(command, args, opts);

  if (result.error) {
    throw result.error;
  }

  const stdout = result.stdout || '';
  const stderr = result.stderr || '';

  if (stdout) {
    process.stdout.write(stdout);
  }
  if (stderr) {
    process.stderr.write(stderr);
  }

  if (result.status !== 0) {
    throw new Error(
      'command failed with exit code ' + result.status + ': ' + command + ' ' + args.join(' ')
    );
  }

  return { stdout, stderr };
}

/**
 * Replace the top-level "version" value while leaving every other byte alone.
 * @param {string} text
 * @param {string} value
 * @returns {string}
 */
function replaceVersion(text, value) {
  const pattern = /("version"\s*:\s*")[^"]*(")/;

  if (!pattern.test(text)) {
    throw new Error('could not find a "version" field in package.json');
  }

  const patched = text.replace(pattern, function (_match, prefix, suffix) {
    return prefix + value + suffix;
  });

  // Guard against having patched something other than the top-level version.
  const parsed = JSON.parse(patched);
  if (parsed.version !== value) {
    throw new Error('version rewrite did not take effect; package.json layout changed?');
  }

  return patched;
}

const rawPkg = fs.readFileSync(pkgPath, 'utf8');
const pkg = JSON.parse(rawPkg);
const version = computeVersion();

console.log('[publish-dynamic] package: ' + pkg.name);
console.log('[publish-dynamic] static version in package.json: ' + pkg.version);
console.log('[publish-dynamic] dynamic version to apply: ' + version);

if (!SEMVER.test(version)) {
  console.error('[publish-dynamic] computed version "' + version + '" is not valid semver; check scripts/version.js.');
  process.exit(1);
}

if (pkg.version === version) {
  console.log('[publish-dynamic] note: dynamic version equals the static one; package.json needs no rewrite.');
}

// Best effort duplicate guard: only the registry can answer this.
const probe = spawnSync(
  'npm',
  ['view', pkg.name + '@' + version, 'version', '--json'],
  { cwd: root, shell: shellOption(), encoding: 'utf8' }
);
const probed = (probe.stdout || '').trim();
if (probe.status === 0 && probed && probed !== 'null' && probed !== '[]') {
  console.error('[publish-dynamic] ' + pkg.name + '@' + version + ' is already published.');
  console.error('[publish-dynamic] bump MAJOR/MINOR in package.json, or wait for a new BUILD_NUMBER.');
  process.exit(1);
}

// Like `make`, start from a clean slate so stale artifacts can never leak into
// the tarball. This always runs -- including for --dry-run, which still packs.
// scripts/clean.js owns the list of artifact folders.
console.log('[publish-dynamic] cleaning artifacts before publish...');
run('node', ['scripts/clean.js']);

if (!skipChecks) {
  console.log('[publish-dynamic] running prepublishOnly (lint, typecheck, test, build)...');
  run('npm', ['run', 'prepublishOnly']);
} else {
  console.log('[publish-dynamic] skipping prepublishOnly (--skip-checks / --dry-run).');
}

let tarballPath = null;

fs.writeFileSync(pkgPath, replaceVersion(rawPkg, version), 'utf8');

try {
  console.log('[publish-dynamic] packing...');
  run('npm', ['pack']);
} finally {
  // Always restore, even if the pack failed or the guard rejected the payload.
  fs.writeFileSync(pkgPath, rawPkg, 'utf8');
  const restored = fs.readFileSync(pkgPath, 'utf8');
  if (restored === rawPkg) {
    console.log('[publish-dynamic] package.json restored unchanged.');
  } else {
    console.error('[publish-dynamic] WARNING: package.json was not restored byte-identically. Run `git checkout -- package.json`.');
  }
}

const expectedName = pkg.name.replace(/^@/, '').replace(/\//g, '-') + '-' + version + '.tgz';
const expectedPath = path.join(outDir, expectedName);

if (fs.existsSync(expectedPath)) {
  tarballPath = expectedPath;
} else if (fs.existsSync(outDir)) {
  // pack-destination may have been overridden; fall back to a scan by version.
  const found = fs
    .readdirSync(outDir)
    .filter(function (name) {
      return name.endsWith('.tgz') && name.indexOf(version) !== -1;
    })
    .map(function (name) {
      return path.join(outDir, name);
    });

  if (found.length > 0) {
    tarballPath = found[0];
  }
}

if (!tarballPath) {
  console.error('[publish-dynamic] could not locate the packed tarball for version ' + version + '.');
  console.error('[publish-dynamic] expected: ' + expectedPath);
  process.exit(1);
}

const sizeMb = (fs.statSync(tarballPath).size / (1024 * 1024)).toFixed(1);
console.log('[publish-dynamic] tarball: ' + path.relative(root, tarballPath) + ' (' + sizeMb + ' MB)');

if (dryRun) {
  console.log('[publish-dynamic] --dry-run: nothing uploaded. Would run:');
  console.log('  npm publish "' + tarballPath + '" --ignore-scripts');
  process.exit(0);
}

console.log('[publish-dynamic] publishing ' + pkg.name + '@' + version + ' ...');
run('npm', ['publish', tarballPath, '--ignore-scripts']);
console.log('[publish-dynamic] published ' + pkg.name + '@' + version + '.');
