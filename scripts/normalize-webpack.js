#!/usr/bin/env node
/* eslint-disable no-console */
'use strict';

/**
 * normalize-webpack.js
 *
 * Electron Forge's webpack plugin emits its build into an ARCH subfolder:
 *
 *   .webpack/x64/main/index.js
 *   .webpack/x64/renderer/...
 *
 * but package.json declares "main": ".webpack/main". Electron Forge repairs
 * that only inside the packaged application: its own packageAfterCopy hook
 * moves `.webpack/<arch>` to `.webpack` on the copied build tree. An npm
 * tarball gets none of that, so the published package would advertise an entry
 * point that cannot resolve.
 *
 * This script performs the same relocation in the working tree, which makes
 * `npm pack` / `npm publish` produce a resolvable package. It is idempotent and
 * safe to run at any time:
 *   - no `.webpack` folder yet  -> does nothing (nothing has been built);
 *   - already normalized        -> does nothing;
 *   - exactly one arch build    -> that build is promoted to `.webpack`;
 *   - several arch builds       -> refuses to guess and fails loudly.
 *
 * Every `electron-forge package`/`make` run recompiles `.webpack/<arch>` from
 * scratch before its own relocation, so running this never corrupts a build.
 */

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const webpackDir = path.join(root, '.webpack');
const normalizedMain = path.join(webpackDir, 'main');

function isDir(target) {
	try {
		return fs.statSync(target).isDirectory();
	} catch (err) {
		return false;
	}
}

if (!isDir(webpackDir)) {
	console.log('[normalize-webpack] no .webpack folder yet - skipping (run `npm run package` to build it).');
	process.exit(0);
}

if (isDir(normalizedMain)) {
	console.log('[normalize-webpack] .webpack is already normalized - nothing to do.');
	process.exit(0);
}

const archCandidates = fs
	.readdirSync(webpackDir, { withFileTypes: true })
	.filter((entry) => entry.isDirectory())
	.map((entry) => entry.name)
	.filter((name) => isDir(path.join(webpackDir, name, 'main')));

if (archCandidates.length === 0) {
	console.log('[normalize-webpack] no .webpack/<arch>/main found - nothing to normalize.');
	process.exit(0);
}

if (archCandidates.length > 1) {
	console.error('[normalize-webpack] multiple architecture builds found: ' + archCandidates.join(', '));
	console.error('[normalize-webpack] refusing to guess which one to publish.');
	console.error('[normalize-webpack] delete .webpack and rebuild, e.g. `npx electron-forge package --arch x64`.');
	process.exit(1);
}

const arch = archCandidates[0];
const archDir = path.join(webpackDir, arch);
const entries = fs.readdirSync(archDir, { withFileTypes: true });

entries.forEach((entry) => {
	const from = path.join(archDir, entry.name);
	const to = path.join(webpackDir, entry.name);

	if (fs.existsSync(to)) {
		// A stale folder left by an earlier, interrupted build: the arch build is
		// the fresh one, so replace the leftover.
		fs.rmSync(to, { recursive: true, force: true });
	}

	fs.renameSync(from, to);
	console.log('[normalize-webpack] moved .webpack/' + arch + '/' + entry.name + ' -> .webpack/' + entry.name);
});

try {
	fs.rmdirSync(archDir);
	console.log('[normalize-webpack] removed empty .webpack/' + arch + '/' );
} catch (err) {
	console.warn('[normalize-webpack] could not remove .webpack/' + arch + '/: ' + err.message);
}

console.log('[normalize-webpack] done - ".webpack/main" now resolves.');
