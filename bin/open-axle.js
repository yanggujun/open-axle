#!/usr/bin/env node
/* eslint-disable no-console */
'use strict';

/**
 * open-axle launcher (npm entry point)
 *
 * package.json "main" (.webpack/main) is an electron-main bundle: it can only
 * run inside Electron, and the runtime resolves the skills folder
 * (app.getAppPath()/dist/skills) and the window icon
 * (resources/app-icon.png) relative to the installed package root.
 * `npm i open-axle` therefore needs the one thing npm does not provide by
 * itself: a way to start the Electron runtime.
 *
 * This shim is that entry point. It locates the Electron binary, starts it
 * with the package root as the application path, and forwards the exit code
 * and signals so `npx open-axle`, shell pipelines and CI all behave.
 *
 * Nothing is compiled here: the artifacts under .webpack/ and dist/skills are
 * the ones produced at pack/publish time, so installing with
 * --ignore-scripts still yields a runnable package.
 *
 * Resolving the binary is the fragile part: since Electron ships without the
 * prebuilt runtime, requiring "electron" lazily downloads it. That download
 * can fail (proxy, TLS-inspecting firewall, offline machine) and the failure
 * must be reported instead of being mistaken for a missing dependency.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');

// Package root: this file lives in <package>/bin/open-axle.js.
const appRoot = path.resolve(__dirname, '..');

/**
 * Flattens an error and its cause chain into a single readable line. Node's
 * fetch surfaces network failures as a generic "TypeError: fetch failed" and
 * keeps the actionable reason (ENOTFOUND, ECONNREFUSED, certificate errors,
 * ...) in err.cause, which would otherwise never reach the user.
 */
function formatError(err) {
	if (!err) {
		return 'unknown error';
	}
	const parts = [];
	let current = err;
	let depth = 0;
	while (current && depth < 5) {
		const message = current.message ? String(current.message) : String(current);
		if (message && parts.indexOf(message) === -1) {
			parts.push(message);
		}
		current = current.cause;
		depth++;
	}
	if (parts.length === 0) {
		return 'unknown error';
	}
	return parts.join(' -> ');
}

/**
 * Resolves the Electron executable and reports why resolution failed instead
 * of discarding the reason. Returns { binary, error }.
 */
function resolveElectronBinary() {
	try {
		// Electron's main module exports the absolute path to its executable.
		const resolved = require('electron');
		if (typeof resolved !== 'string' || resolved.length === 0) {
			return {
				binary: null,
				error: new Error('the "electron" module did not export an executable path')
			};
		}
		if (!fs.existsSync(resolved)) {
			return {
				binary: null,
				error: new Error('"electron" reported the binary at "' + resolved + '" but that file does not exist')
			};
		}
		return { binary: resolved, error: null };
	} catch (err) {
		return { binary: null, error: err };
	}
}

/**
 * True only when the "electron" module itself is absent, i.e. the package was
 * installed without its runtime dependency. Every other failure is a broken or
 * incomplete install that the installer can repair.
 */
function isMissingModule(err) {
	if (!err) {
		return false;
	}
	if (err.code === 'MODULE_NOT_FOUND') {
		return true;
	}
	return String(err.message || '').indexOf("Cannot find module 'electron'") !== -1;
}

function launch(electronBinary) {
	// The packaged fuses disable ELECTRON_RUN_AS_NODE, but an inherited variable
	// would still turn this launch into a plain Node process, which cannot load an
	// electron-main bundle.
	delete process.env.ELECTRON_RUN_AS_NODE;

	const child = spawn(electronBinary, [appRoot].concat(process.argv.slice(2)), {
		stdio: 'inherit',
		windowsHide: false,
		env: process.env
	});

	child.on('error', (err) => {
		console.error('[open-axle] failed to start Electron: ' + err.message);
		process.exit(1);
	});

	child.on('exit', (code, signal) => {
		if (signal) {
			process.kill(process.pid, signal);
			return;
		}
		process.exit(typeof code === 'number' ? code : 0);
	});

	['SIGINT', 'SIGTERM'].forEach((sig) => {
		process.on(sig, () => {
			if (!child.killed) {
				child.kill(sig);
			}
		});
	});
}

/**
 * Runs Electron's own installer once so a failed on-demand download can be
 * retried with its output visible. Resolves to { ok, error }, or to null when
 * the installer is not present (nothing to repair with).
 */
function attemptRepair() {
	const installer = path.join(appRoot, 'node_modules', 'electron', 'install.js');
	if (!fs.existsSync(installer)) {
		return null;
	}
	console.error('[open-axle] retrying the Electron binary download (node node_modules/electron/install.js) ...');
	return new Promise((resolve) => {
		let settled = false;
		const finish = (result) => {
			if (!settled) {
				settled = true;
				resolve(result);
			}
		};
		try {
			const child = spawn(process.execPath, [installer], {
				cwd: appRoot,
				stdio: 'inherit',
				env: process.env
			});
			child.on('error', (err) => {
				finish({ ok: false, error: 'could not start the Electron installer: ' + err.message });
			});
			child.on('exit', (code) => {
				finish({
					ok: code === 0,
					error: 'the Electron installer exited with code ' + code
				});
			});
		} catch (err) {
			finish({ ok: false, error: 'could not start the Electron installer: ' + err.message });
		}
	});
}

/**
 * Reports an unrecoverable resolution failure together with the actions that
 * actually fix it, instead of claiming the dependency is missing.
 */
function fatal(reason) {
	console.error('[open-axle] The Electron runtime is not available.');
	console.error('[open-axle] Reason: ' + reason);
	console.error('[open-axle] If you are behind a proxy or a TLS-inspecting firewall, use a mirror and a proxy:');
	console.error('[open-axle]   set ELECTRON_MIRROR=https://<mirror>/electron/');
	console.error('[open-axle]   set HTTPS_PROXY=http://<proxy>:<port>');
	console.error('[open-axle] Or install it once from a network-enabled shell:');
	console.error('[open-axle]   npm i -g open-axle --foreground-scripts');
	console.error('[open-axle] Then drop the broken cached copy and retry:');
	console.error('[open-axle]   npm cache clean --force');
	process.exit(1);
}

(async function main() {
	let { binary, error } = resolveElectronBinary();

	if (binary) {
		launch(binary);
		return;
	}

	// A genuinely missing module means the package was installed without its
	// runtime dependency; that is a packaging problem, not a download problem.
	if (isMissingModule(error)) {
		console.error('[open-axle] the "electron" module is missing from node_modules.');
		console.error('[open-axle] "electron" must be a real dependency of open-axle so that `npm install` provides it.');
		process.exit(1);
	}

	const firstError = formatError(error);
	console.error('[open-axle] could not resolve the Electron runtime: ' + firstError);

	const repair = attemptRepair();
	if (!repair) {
		fatal(firstError);
	}

	const result = await repair;
	if (!result.ok) {
		fatal(firstError + ' (' + result.error + ')');
	}

	({ binary, error } = resolveElectronBinary());
	if (!binary) {
		fatal(formatError(error));
	}

	console.error('[open-axle] Electron runtime restored, starting ...');
	launch(binary);
}());
