#!/usr/bin/env node
/* eslint-disable no-console */
'use strict';

/**
 * verify-package.js
 *
 * prepack guard for npm pack and npm publish.
 *
 * package.json declares "main": ".webpack/main", but that folder is produced
 * only by @electron-forge/plugin-webpack while running electron-forge
 * start/package. "npm run build" (tsc + esbuild skills) never creates it, and
 * .gitignore ignores it, so a publish that skipped the forge build would ship a
 * tarball whose advertised entry point does not exist and require('open-axle')
 * would throw for every consumer. This script fails the publish loudly instead.
 */

const fs = require('fs');
const path = require('path');

const root = path.resolve(__dirname, '..');
const failures = [];
const warnings = [];

function toPosix(value) {
	return value.split(path.sep).join('/');
}

function statOf(target) {
	try {
		return fs.statSync(target);
	} catch (err) {
		return null;
	}
}

function isFile(target) {
	const st = statOf(target);
	return !!st && st.isFile();
}

function isDir(target) {
	const st = statOf(target);
	return !!st && st.isDirectory();
}

function rel(target) {
	return toPosix(path.relative(root, target));
}

// Node resolves a directory "main" through its index file, and the webpack
// plugin writes .webpack/main/index.js, so every form is tried.
function resolveEntry(absPath) {
	const candidates = [
		absPath,
		absPath + '.js',
		absPath + '.cjs',
		absPath + '.mjs',
		absPath + '.json',
		path.join(absPath, 'index.js'),
		path.join(absPath, 'index.cjs'),
		path.join(absPath, 'index.json')
	];
	for (const candidate of candidates) {
		if (isFile(candidate)) {
			return candidate;
		}
	}
	return null;
}

const pkgPath = path.join(root, 'package.json');
if (!isFile(pkgPath)) {
	console.error('[verify-package] package.json not found at ' + toPosix(pkgPath));
	process.exit(1);
}

let pkg;
try {
	pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
} catch (err) {
	console.error('[verify-package] package.json is not valid JSON: ' + err.message);
	process.exit(1);
}

// 1. mandatory publish metadata
['name', 'version', 'description', 'license'].forEach((key) => {
	if (typeof pkg[key] !== 'string' || pkg[key].trim() === '') {
		failures.push('package.json is missing the required "' + key + '" field');
	}
});

if (pkg.private === true) {
	failures.push('package.json sets "private": true, so npm refuses to publish it');
}

['repository', 'homepage', 'bugs'].forEach((key) => {
	if (!pkg[key]) {
		warnings.push('package.json has no "' + key + '" field, so the npm page lacks a source or issue link');
	}
});

if (pkg.publishConfig && pkg.publishConfig.access && pkg.publishConfig.access !== 'public') {
	warnings.push('publishConfig.access is "' + pkg.publishConfig.access + '"; a public package needs "public"');
}

// A package listed in both sets is installed from two ranges; npm reports the
// devDependency copy as a duplicated declaration. "electron" is the deliberate
// exception and must stay in both:
//   - devDependencies, because @electron-forge/core-utils resolves the Electron
//     module name from that field only (getElectronModuleName() throws
//     "Could not find any Electron packages in devDependencies" otherwise), so
//     `npm start`, `package` and `make` all break without it;
//   - dependencies, because npm never installs a dependency's devDependencies
//     and bin/open-axle.js does require('electron') at runtime, so a consumer
//     install would otherwise have no runtime to launch.
const INTENTIONAL_DUAL_DEPS = ['electron'];
const depKeys = Object.keys(pkg.dependencies || {});
const devKeys = Object.keys(pkg.devDependencies || {});
const duplicated = depKeys.filter(
	(key) => devKeys.indexOf(key) !== -1 && INTENTIONAL_DUAL_DEPS.indexOf(key) === -1
);
if (duplicated.length > 0) {
	warnings.push('declared in both dependencies and devDependencies: ' + duplicated.join(', '));
}

// The two declarations must not drift: Forge builds with the devDependencies
// range while consumers install the dependencies range, so a mismatch means the
// packaged app and the npm-installed app would run different Electron versions.
INTENTIONAL_DUAL_DEPS.forEach((key) => {
	const depRange = (pkg.dependencies || {})[key];
	const devRange = (pkg.devDependencies || {})[key];
	if (depRange === undefined || devRange === undefined) {
		return;
	}
	if (depRange !== devRange) {
		warnings.push(
			'"' +
				key +
				'" has different ranges in dependencies ("' +
				depRange +
				'") and devDependencies ("' +
				devRange +
				'"), so the packaged app and the npm-installed app would differ'
		);
	}
});

// 2. the entry point the tarball will advertise
const mainField = pkg.main;
if (typeof mainField !== 'string' || mainField.trim() === '') {
	failures.push('package.json has no "main" field, so consumers have no entry point');
} else if (!resolveEntry(path.join(root, mainField))) {
	// The webpack plugin emits into an arch subfolder (.webpack/<arch>/main),
	// and only Forge's own packageAfterCopy relocates it inside the packaged
	// app. scripts/normalize-webpack.js performs that same move for packing, so
	// distinguish the two cases: a build that merely needs normalizing versus a
	// build that does not exist at all.
	const archNestedMain = (() => {
		const dotWebpack = path.join(root, '.webpack');
		if (!isDir(dotWebpack)) {
			return null;
		}
		const found = fs
			.readdirSync(dotWebpack, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name)
			.find((name) => resolveEntry(path.join(dotWebpack, name, 'main')));
		return found || null;
	})();

	if (mainField.indexOf('.webpack') === 0) {
		if (archNestedMain) {
			failures.push('"main" points at "' + mainField + '", but the webpack build is still arch-nested at .webpack/' + archNestedMain + '/main. Run `npm run normalize:webpack` (prepack does this automatically) and re-run.');
		} else {
			failures.push('"main" points at "' + mainField + '", which does not exist: that folder is emitted by the electron-forge webpack plugin, not by npm run build. Run `npm run package` (build + electron-forge package) then `npm run normalize:webpack` before packing.');
		}
	} else {
		failures.push('"main" points at "' + mainField + '", which does not exist in this tree');
	}
}

// 3. the runtime payload shipped next to the entry point
const skillsDir = path.join(root, 'dist', 'skills');

// scripts/build.ts records which bundling mode produced dist/skills, and the
// two modes need OPPOSITE payload shapes:
//   bundled  - drivers inlined into each skill bundle; the @sap/hana-client
//              natives must therefore sit in dist/skills/prebuilt, because the
//              inlined loader resolves them relative to the bundle's __dirname;
//   external - drivers required from node_modules, where each resolves its own
//              prebuilt/ tree, so dist/skills/prebuilt must NOT exist: the
//              dependency already ships those natives (~92 MB) and duplicating
//              them is pure waste in the tarball.
// Both directions are checked, so a build that recorded a mode but shipped the
// other shape fails here instead of at a user's first connection.
let externalDrivers = false;
const manifestPath = path.join(skillsDir, 'build-manifest.json');
if (isFile(manifestPath)) {
	try {
		const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
		externalDrivers = manifest.externalDrivers === true;
	} catch (err) {
		warnings.push('could not parse ' + rel(manifestPath) + ' (' + err.message + '); assuming the bundled payload shape');
	}
} else if (isDir(skillsDir)) {
	warnings.push('missing ' + rel(manifestPath) + ' - run npm run build:skills so the bundling mode is recorded; assuming the bundled payload shape');
}

if (!isDir(skillsDir)) {
	failures.push('missing ' + rel(skillsDir) + '/ - run npm run build:skills; the forge extraResource ships this folder');
} else {
	const prebuiltDir = path.join(skillsDir, 'prebuilt');

	if (externalDrivers) {
		// External mode: a leftover copy means a previous bundled build was not
		// cleaned up and ~92 MB of natives would be packed for nothing.
		if (isDir(prebuiltDir)) {
			failures.push(
				'unexpected ' +
					rel(prebuiltDir) +
					'/ in an external-driver build - @sap/hana-client already ships these natives; ' +
					're-run `npm run package` (it passes --external-drivers) so the copy is removed'
			);
		}
		// Nothing is inlined in this mode, so the driver has to be a real
		// dependency or consumers receive no HANA support at all.
		if (!(pkg.dependencies && pkg.dependencies['@sap/hana-client'])) {
			failures.push(
				'"@sap/hana-client" is not in package.json dependencies, but an external-driver build requires it at runtime'
			);
		}
	} else {
		// The prebuilt natives must ship next to the compiled skills. The
		// db-accessor skill inlines @sap/hana-client, whose loader locates its
		// binding with `path.join(modpath, 'prebuilt', pb_subdir)`; evaluated from
		// the inlined bundle that resolves to dist/skills/prebuilt rather than to
		// the copy in node_modules, so publishing without it breaks every SAP HANA
		// connection with "No prebuilt node driver found for platform: ...".
		if (!isDir(prebuiltDir)) {
			failures.push('missing ' + rel(prebuiltDir) + '/ - the @sap/hana-client native copy in scripts/build.ts did not run; re-run npm run build:skills');
		} else {
			// scripts/build.ts copies only the platform folders the current --hana-target
			// needs, and `make:*` on purpose keeps just its own platform. A published
			// tarball built in bundled mode is different: one tarball serves users on
			// every OS, so shipping a host-filtered set silently breaks SAP HANA
			// everywhere else. Warn (do not fail) because a host-filtered working tree
			// is the normal state.
			const HANA_ALL_DIRS = [
				'darwinarm64',
				'darwinintel64',
				'linuxaarch64',
				'linuxppc64le',
				'linuxx86_64',
				'linuxx86_64_alpine',
				'ntamd64'
			];
			const shipped = fs.readdirSync(prebuiltDir, { withFileTypes: true })
				.filter((entry) => entry.isDirectory())
				.map((entry) => entry.name);
			const missingPlatforms = HANA_ALL_DIRS.filter((dir) => shipped.indexOf(dir) === -1);
			if (missingPlatforms.length > 0) {
				warnings.push(
					rel(prebuiltDir) +
						'/ is incomplete for a published tarball (missing: ' +
						missingPlatforms.join(', ') +
						'); run `npm run build:skills:all` so the package works on every OS'
				);
			}
		}
	}
	// The build emits one compiled module per skill folder
	// (dist/skills/<name>/<name>.js), so this check has to recurse. The
	// prebuilt folder is skipped: it holds native platform binaries, not code.
	const countCompiledJs = (dir) => {
		let total = 0;
		fs.readdirSync(dir, { withFileTypes: true }).forEach((entry) => {
			if (entry.isDirectory()) {
				if (entry.name !== 'prebuilt') {
					total += countCompiledJs(path.join(dir, entry.name));
				}
			} else if (entry.name.endsWith('.js') && !entry.name.endsWith('.js.map')) {
				total += 1;
			}
		});
		return total;
	};
	const compiled = countCompiledJs(skillsDir);
	if (compiled === 0) {
		failures.push('no compiled .js under ' + rel(skillsDir) + '/ - the runtime loads only .js from resources/skills');
	}
}

// 4. runtime entry points and assets the installed package needs
// "main" is a webpack electron-main bundle, so it cannot be require()d or run
// by plain Node: "bin" is what makes `npx open-axle` launch the app. npm only
// generates the .bin shim for a target that exists AND starts with a shebang,
// and it skips a bad target silently, so both are checked here.
const binMap = pkg.bin && typeof pkg.bin === 'object' ? pkg.bin : null;
if (!binMap || Object.keys(binMap).length === 0) {
	failures.push('package.json has no "bin" entry, so `npx ' + (pkg.name || 'the-package') + '` cannot launch the app');
} else {
	Object.keys(binMap).forEach((name) => {
		const target = binMap[name];
		if (typeof target !== 'string' || target.trim() === '') {
			failures.push('package.json "bin.' + name + '" is not a file path');
			return;
		}

		const absTarget = path.join(root, target);
		if (!isFile(absTarget)) {
			failures.push('package.json "bin.' + name + '" points at "' + target + '", which does not exist');
			return;
		}

		let firstLine = '';
		try {
			firstLine = fs.readFileSync(absTarget, 'utf8').split('\n')[0];
		} catch (err) {
			failures.push('could not read ' + rel(absTarget) + ': ' + err.message);
			return;
		}
		if (firstLine.indexOf('#!') !== 0) {
			failures.push(rel(absTarget) + ' does not start with a shebang, so npm generates no launcher for it');
		}
	});
}

// src/main.ts getAppIconPath() resolves resources/app-icon.png inside the
// package on the npm-installed path, so the icon has to be in "files".
const appIcon = path.join(root, 'resources', 'app-icon.png');
if (!isFile(appIcon)) {
	failures.push('missing ' + rel(appIcon) + ' - the runtime loads it as the window icon, so it must be shipped');
}

// 5. files whitelist sanity
const filesList = Array.isArray(pkg.files) ? pkg.files : [];
if (filesList.length === 0) {
	warnings.push('no "files" whitelist, so every tracked file (including src/) would be packed');
} else {
	filesList.forEach((entry) => {
		const cleaned = entry.endsWith('/') ? entry.slice(0, -1) : entry;
		if (!statOf(path.join(root, cleaned))) {
			warnings.push('"files" entry "' + entry + '" does not exist yet and will be silently skipped by npm');
		}
	});
}

// 6. report
if (warnings.length > 0) {
	console.warn('[verify-package] warnings:');
	warnings.forEach((message) => console.warn('  - ' + message));
}

if (failures.length > 0) {
	console.error('[verify-package] refusing to pack ' + (pkg.name || 'unnamed') + '@' + (pkg.version || 'no-version') + ':');
	failures.forEach((message) => console.error('  - ' + message));
	console.error('[verify-package] nothing was packed. Fix the items above and re-run.');
	process.exit(1);
}

console.log('[verify-package] OK - ' + pkg.name + '@' + pkg.version + ' payload is complete (entry: ' + mainField + ').');
