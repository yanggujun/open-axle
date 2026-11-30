#!/usr/bin/env node
/* eslint-disable no-console */
'use strict';

/**
 * strip-maps.js
 *
 * Removes source maps from the build output so they are never shipped.
 *
 * Why this exists:
 *  - `npm publish` already excludes them: .npmignore lists `*.map`.
 *  - `npm run package` and `npm run make` do NOT. They copy the compiled
 *    `dist/` tree into the application (and dist/skills is handed to Forge as
 *    an extraResource), while tsconfig.json sets `sourceMap: true`, so tsc
 *    and the skills build emit a .js.map next to every module. Without this
 *    step those maps end up inside the installer and inside app.asar.
 *
 * Usage:
 *   node scripts/strip-maps.js            # strips dist and .webpack
 *   node scripts/strip-maps.js dist       # strips only the given roots
 *
 * A missing root is skipped silently, which matters because `.webpack` exists
 * only after an electron-forge webpack build has run.
 */

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const targets = process.argv.length > 2 ? process.argv.slice(2) : ['dist', '.webpack'];

let removed = 0;

function toPosix(value) {
	return value.split(path.sep).join('/');
}

function stripMapsIn(dir) {
	let entries;
	try {
		entries = fs.readdirSync(dir, { withFileTypes: true });
	} catch (err) {
		// Missing or unreadable folder: nothing to strip.
		return;
	}

	entries.forEach((entry) => {
		const full = path.join(dir, entry.name);

		if (entry.isDirectory()) {
			stripMapsIn(full);
			return;
		}

		if (!entry.name.endsWith('.map')) {
			return;
		}

		try {
			fs.unlinkSync(full);
			removed += 1;
			console.log('[strip-maps] removed ' + toPosix(path.relative(root, full)));
		} catch (err) {
			console.error('[strip-maps] failed to remove ' + toPosix(path.relative(root, full)) + ': ' + err.message);
			process.exitCode = 1;
		}
	});
}

targets.forEach((target) => {
	const abs = path.isAbsolute(target) ? target : path.join(root, target);
	stripMapsIn(abs);
});

console.log('[strip-maps] done - ' + removed + ' map file(s) removed.');
