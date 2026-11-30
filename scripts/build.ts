// scripts/build.ts
// Reliable skill bundler written in TypeScript.
//
// Recursively scans src/skills for *.ts entry files and bundles each into
// dist/skills preserving folder structure. Using an explicit entryPoints
// array (from a Node directory scan) avoids the unreliable CLI '**' glob
// expansion on Windows, which can match zero files and emit nothing.
//
// Shared modules imported by a skill (e.g. ../../core/executor) are followed
// by esbuild and INLINED into each skill's output, so the runtime file:// //
// dynamic import loads a self-contained module (no broken relative requires).
//
// Additionally, src/common/common.ts is bundled with esbuild into
// dist/common/common.js so the common folder sits on the same level as
// dist/skills in the output (output/skills + output/common side by side),
// letting skill executors resolve the shared common module from the released
// package. For this bundle the dependencies of common.ts (e.g. ssh2) are
// INLINED into the output as well; only the Electron runtime stays external.
//
// Markdown documentation (*.md) placed next to the skill sources under
// src/skills is copied into dist/skills at the same relative path so the
// released package keeps skill code and docs together.
//
// Run with tsx:      npx tsx scripts/build.ts
// or with ts-node:   npx ts-node scripts/build.ts
// (wire it into package.json build:skills, e.g. "tsx scripts/build.ts").

import { build, BuildOptions, Metafile } from 'esbuild';
import { readdirSync, statSync, existsSync, Dirent, mkdirSync, cpSync, copyFileSync, rmSync, writeFileSync } from 'fs';
import path, { join, sep } from 'path';

const OUT_ROOT = 'dist';
const SRC_SKILLS = 'src/skills';
const OUT_DIR = `${OUT_ROOT}/skills`;

// Shared common entry: bundled separately with esbuild into dist/common,
// which sits on the same level as dist/skills so skill executors can find
// the released common module (dist/skills + dist/common side by side).
const SRC_COMMON_DIR = 'src/common';
const COMMON_ENTRY = join(SRC_COMMON_DIR, 'common.ts');
const OUT_COMMON_DIR = `${OUT_ROOT}/common`;
// This script runs in two modes, selected by `--external-drivers` (or
// AXLE_EXTERNAL_DRIVERS=1):
//
//   bundled (default)  every dependency of a skill is inlined into its bundle,
//                      including the database drivers, and the @sap/hana-client
//                      natives are copied to dist/skills/prebuilt because the
//                      inlined loader resolves its binding relative to its own
//                      __dirname. This is what `npm run play` and `npm run make`
//                      use; they pass no flags, so their behaviour is unchanged.
//
//   external           the heavy drivers stay `require`d from node_modules, so
//                      the loader finds the driver's own prebuilt/ tree and no
//                      copy is needed. Used ONLY by `npm run package`, whose
//                      `prepack` produces the published tarball: it drops both
//                      the ~6.6 MB inlined driver and the ~92 MB native copy.
//
// The npm tarball and the installer therefore use different resolution
// strategies on purpose. Converging them would require verifying that
// @electron-forge/plugin-auto-unpack-natives lifts the `.node` files out of
// app.asar, which has not been confirmed yet.
const BASE_EXTERNALS: string[] = ['electron', 'openai', '*.node'];

/** Driver packages kept out of the bundles in external mode. */
const EXTERNAL_DRIVER_PACKAGES: string[] = [
  '@sap/hana-client',
  'mssql',
  'mysql2',
  'pg',
  'oracledb',
  'ssh2',
];

/** True when the caller explicitly asked for the external-driver build. */
function isExternalDriversRequested(): boolean {
  const args = process.argv.slice(2);
  // The explicit opt-out wins over the environment variable, so a session-wide
  // AXLE_EXTERNAL_DRIVERS=1 cannot override a single deliberate bundled run.
  if (args.indexOf('--no-external-drivers') !== -1) {
    return false;
  }
  if (args.indexOf('--external-drivers') !== -1) {
    return true;
  }
  const fromEnv = (process.env.AXLE_EXTERNAL_DRIVERS ?? '').trim().toLowerCase();
  return fromEnv === '1' || fromEnv === 'true' || fromEnv === 'yes';
}

/** The esbuild `external` list for the selected mode. */
function getSkillExternals(externalDrivers: boolean): string[] {
  return externalDrivers ? BASE_EXTERNALS.concat(EXTERNAL_DRIVER_PACKAGES) : BASE_EXTERNALS.slice();
}

/**
 * Put (bundled mode) or remove (external mode) the @sap/hana-client natives.
 *
 * Bundled mode: the driver's JavaScript is inside db-accessor.js, so its loader
 * computes `path.join(modpath, 'prebuilt', pb_subdir)` from the bundle's
 * __dirname and needs dist/skills/prebuilt.
 *
 * External mode: the driver is require()d from node_modules, where `modpath` is
 * the package root and its own prebuilt/ resolves, so keeping a copy here would
 * duplicate ~92 MB for nothing. The destination is wiped because a previous
 * bundled run would otherwise leave that copy behind to be packed silently.
 */
function syncHanaNatives(externalDrivers: boolean): void {
  if (!externalDrivers) {
    copyHanaClientNatives();
    return;
  }

  const destRoot = path.resolve(__dirname, '..', 'dist', 'skills', 'prebuilt');
  if (existsSync(destRoot)) {
    rmSync(destRoot, { recursive: true, force: true });
    console.log('[build] External-driver build: removed the duplicated dist/skills/prebuilt copy.');
  }
  console.log(
    '[build] External-driver build: database drivers are required from node_modules, ' +
      'each resolving its own prebuilt/ tree.'
  );
}

/** Record which mode produced dist/skills so scripts/verify-package.js can check it. */
function writeBuildManifest(externalDrivers: boolean): void {
  const outDir = path.resolve(__dirname, '..', OUT_DIR);
  mkdirSync(outDir, { recursive: true });
  const manifest = {
    externalDrivers,
    externals: getSkillExternals(externalDrivers),
    generatedAt: new Date().toISOString(),
  };
  const manifestPath = path.join(outDir, 'build-manifest.json');
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
  console.log(`[build] Wrote ${manifestPath.split(sep).join('/')} (externalDrivers: ${externalDrivers}).`);
}


// For the shared common bundle only the Electron runtime stays external.
// Dependencies of common.ts (e.g. ssh2) are bundled with it so the released
// package contains a self-contained common module.
const COMMON_EXTERNALS: string[] = ['electron'];

// Directories that should never be scanned for entry points.
const SKIP_DIRS = new Set<string>(['node_modules', '.git', 'dist', 'build', '__pycache__']);

/** Recursively collect all .ts entry files under a directory (excluding .d.ts). */
function collectTsFiles(dir: string, out: string[] = []): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      collectTsFiles(full, out);
    } else if (entry.isFile() && entry.name.endsWith('.ts') && !entry.name.endsWith('.d.ts')) {
      out.push(full);
    }
  }
  return out;
}

/** Recursively collect all *.md files under a directory. */
function collectMdFiles(dir: string, out: string[] = []): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      collectMdFiles(full, out);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      out.push(full);
    }
  }
  return out;
}

/** Copy every *.md file under src/skills into dist/skills at the same relative path. */
function copyMdFiles(): void {
  const mdFiles = collectMdFiles(SRC_SKILLS);
  console.log(`[build] Found ${mdFiles.length} markdown file(s) under ${SRC_SKILLS}`);
  for (const src of mdFiles) {
    const rel = path.relative(SRC_SKILLS, src);
    const dest = join(OUT_DIR, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    console.log(`[build]   copied md: ${rel.split(sep).join('/')}`);
  }
}

/** Bundle src/common/common.ts into dist/common (esbuild, CJS, bundled deps). */
async function bundleCommon(): Promise<void> {
  if (!existsSync(COMMON_ENTRY)) {
    console.error(`[build] Common entry not found: ${COMMON_ENTRY}`);
    process.exit(1);
  }

  const options: BuildOptions = {
    entryPoints: [COMMON_ENTRY],
    outbase: SRC_COMMON_DIR,
    outdir: OUT_COMMON_DIR,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    sourcemap: true,
    logLevel: 'info',
    // Dependencies like ssh2 are intentionally NOT external here so esbuild
    // bundles them together with common.ts into a self-contained output.
    external: COMMON_EXTERNALS,
    metafile: true,
  };

  const result = await build(options);

  const metafile: Metafile | undefined = result.metafile;
  const outputs = metafile ? Object.keys(metafile.outputs) : [];
  console.log(`[build] Wrote ${outputs.length} common output file(s) under ${OUT_COMMON_DIR}:`);
  for (const o of outputs) {
    console.log(`[build]   output: ${o.split('/').join(sep)}`);
  }
}

async function main(): Promise<void> {
  if (!existsSync(SRC_SKILLS) || !statSync(SRC_SKILLS).isDirectory()) {
    console.error(`[build] Source directory not found: ${SRC_SKILLS}`);
    process.exit(1);
  }

  const entryPoints = collectTsFiles(SRC_SKILLS);
  console.log(`[build] Found ${entryPoints.length} skill entry point(s) under ${SRC_SKILLS}`);
  for (const ep of entryPoints) {
    console.log(`[build]   entry: ${ep}`);
  }

  if (entryPoints.length === 0) {
    console.error('[build] No entry points matched. Verify src/skills contains *.ts files (e.g. src/skills/cmd-runner/cmd-runner.ts).');
    process.exit(1);
  }

  // Select the bundling mode once so the esbuild call and the native handling
  // can never disagree about which strategy was used.
  const externalDrivers = isExternalDriversRequested();
  const externals = getSkillExternals(externalDrivers);
  console.log(
    `[build] Mode: ${externalDrivers ? 'external-driver' : 'bundled'} ` +
      `(external: ${externals.join(', ')})`
  );

  const options: BuildOptions = {
    entryPoints,
    outbase: SRC_SKILLS,
    outdir: OUT_DIR,
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    sourcemap: true,
    logLevel: 'info',
    external: externals,
    metafile: true,
  };

  const result = await build(options);

  const metafile: Metafile | undefined = result.metafile;
  const outputs = metafile ? Object.keys(metafile.outputs) : [];
  console.log(`[build] Wrote ${outputs.length} output file(s):`);
  for (const o of outputs) {
    console.log(`[build]   output: ${o.split('/').join(sep)}`);
  }

  // Build the shared common module into dist/common (same level as dist/skills).
  // await bundleCommon();

  // Ship the skill *.md docs next to the compiled skills in dist/skills.
  copyMdFiles();

  // Copy raster image/icon assets (except .svg) from resources/ into build/
  // BEFORE any electron-forge package/make run consumes them.
  copyImageAssets();

  // In bundled mode the db-accessor skill needs the HANA natives copied next
  // to its own output folder; in external mode the driver resolves its own
  // prebuilt/ tree from node_modules and the copy is removed instead. Either
  // way the choice is recorded in dist/skills/build-manifest.json so
  // scripts/verify-package.js can check the matching payload shape.
  syncHanaNatives(externalDrivers);
  writeBuildManifest(externalDrivers);

  console.log('[build] Skill bundling complete.');
}

// --- Image / icon asset copy -------------------------------------------------
// The packaged app and the electron-forge makers expect the raster icons to sit
// in the project-root 'build' folder. resources/app-icon.svg is intentionally
// NOT copied: an SVG cannot be used as a window/exe/bundle icon, it is only the
// rasterization source for scripts/make-icons.js.

const SRC_RESOURCES = 'resources';
const OUT_BUILD = 'build';

/** Image/icon extensions that are copied from resources/ into build/. */
const IMAGE_EXTS = new Set<string>([
  '.png',
  '.ico',
  '.icns',
  '.jpg',
  '.jpeg',
  '.gif',
  '.bmp',
  '.webp',
  '.tif',
  '.tiff',
  '.avif',
]);

/** Recursively collect image/icon files under a directory, skipping *.svg. */
function collectImageFiles(dir: string, out: string[] = []): string[] {
  let entries: Dirent[];
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      collectImageFiles(full, out);
    } else if (entry.isFile()) {
      const ext = path.extname(entry.name).toLowerCase();
      if (ext === '.svg') continue; // never copy SVG sources
      if (IMAGE_EXTS.has(ext)) out.push(full);
    }
  }
  return out;
}

/**
 * Copy every image/icon file (except .svg) from resources/ into build/,
 * creating build/ and any intermediate folders and preserving the relative
 * subfolder structure of resources/.
 */
function copyImageAssets(): void {
  if (!existsSync(SRC_RESOURCES) || !statSync(SRC_RESOURCES).isDirectory()) {
    console.log(`[build] No ${SRC_RESOURCES}/ folder found, skipping image asset copy.`);
    return;
  }

  const files = collectImageFiles(SRC_RESOURCES);
  console.log(`[build] Found ${files.length} image/icon file(s) under ${SRC_RESOURCES} (svg excluded)`);

  let copied = 0;
  for (const src of files) {
    const rel = path.relative(SRC_RESOURCES, src);
    const dest = join(OUT_BUILD, rel);
    mkdirSync(path.dirname(dest), { recursive: true });
    copyFileSync(src, dest);
    copied++;
    console.log(`[build]   copied image: ${rel.split(sep).join('/')} -> ${dest.split(sep).join('/')}`);
  }

  console.log(`[build] Copied ${copied} image/icon file(s) into ${OUT_BUILD}/`);
}

// --- SAP HANA native binaries -----------------------------------------------
//
// Why this copy is REQUIRED (and why deleting it breaks SAP HANA only):
//
//   src/db/db.ts imports @sap/hana-client, and this script runs esbuild with
//   `bundle: true` and does NOT list @sap/hana-client in EXTERNALS, so the
//   driver's JavaScript is INLINED into dist/skills/db-accessor/db-accessor.js.
//   Inside the driver the native binding is located with
//
//       var pb_path = path.join(modpath, 'prebuilt', pb_subdir);
//
//   (node_modules/@sap/hana-client/lib/index.js). In node_modules, `modpath`
//   is the package root, so `<pkg>/prebuilt` resolves on its own. Evaluated
//   from the inlined bundle, `modpath` is derived from the bundle's __dirname
//   -- dist/skills/db-accessor -- so the same expression looks for
//   dist/skills/prebuilt, NOT node_modules/@sap/hana-client/prebuilt.
//
//   Keeping `*.node` external in esbuild does not help: the modpath computation
//   is plain path.join on __dirname, so the natives must physically sit next to
//   the skill output. Without this copy every HANA connection fails at runtime
//   with: "No prebuilt node driver found for platform: ...".
//
// WHICH platform folders get copied is decided by --hana-target (or the
// AXLE_HANA_TARGET env var). Copying all seven into every installer wastes tens
// of MB, and a given installer can only ever run one of them:
//
//   all             every platform. REQUIRED for a published npm tarball,
//                   because one tarball serves users on all platforms.
//   win32           ntamd64
//   darwin          darwinarm64 + darwinintel64
//   linux           linuxaarch64 + linuxppc64le + linuxx86_64
//                   + linuxx86_64_alpine
//   <os>-<arch>     narrower: win32-x64, darwin-x64, darwin-arm64, linux-x64,
//                   linux-arm64, linux-ppc64
//
// With no target the HOST platform is used, which is right for `npm start` and
// for a plain `npm run build`. It is NOT right for two cases, and both pass an
// explicit target instead:
//   - `make:win` cross-packaged on macOS/Linux: process.platform would still
//     say the host OS, so the script would embed the wrong native and the
//     installer would only fail on the user's machine;
//   - `npm pack` / `npm publish`: prepack builds with `--hana-target all` so the
//     tarball stays usable everywhere.

/** Platform folder names as shipped inside @sap/hana-client/prebuilt. */
const HANA_DIRS_BY_PLATFORM: Record<string, string[]> = {
  win32: ['ntamd64'],
  darwin: ['darwinarm64', 'darwinintel64'],
  linux: ['linuxaarch64', 'linuxppc64le', 'linuxx86_64', 'linuxx86_64_alpine'],
};

/** Narrower selection for an explicit <platform>-<arch> target. */
const HANA_DIRS_BY_PLATFORM_ARCH: Record<string, string[]> = {
  'win32-x64': ['ntamd64'],
  'darwin-x64': ['darwinintel64'],
  'darwin-arm64': ['darwinarm64'],
  'linux-x64': ['linuxx86_64', 'linuxx86_64_alpine'],
  'linux-arm64': ['linuxaarch64'],
  'linux-ppc64': ['linuxppc64le'],
};

/** Read `--hana-target <value>` or `--hana-target=<value>` from argv. */
function readHanaTargetArg(): string {
  const args = process.argv.slice(2);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--hana-target') {
      return (args[i + 1] ?? '').trim();
    }
    if (arg.startsWith('--hana-target=')) {
      return arg.slice('--hana-target='.length).trim();
    }
  }
  return '';
}

/** Decide which prebuilt folders to copy; throws on an unusable target. */
function resolveHanaTargets(available: string[]): string[] {
  const requested = (readHanaTargetArg() || process.env.AXLE_HANA_TARGET || '').trim();

  if (requested.toLowerCase() === 'all') {
    return available;
  }

  // No target given: default to the host platform. An unrecognised host copies
  // everything rather than failing, so a new OS can never break the build.
  if (requested === '') {
    const hostWanted = HANA_DIRS_BY_PLATFORM[process.platform];
    if (!hostWanted) {
      console.log(
        `[build] Host platform '${process.platform}' has no known @sap/hana-client folder; copying all HANA natives.`
      );
      return available;
    }
    const hostMatched = available.filter((dir) => hostWanted.includes(dir));
    if (hostMatched.length === 0) {
      console.log(
        `[build] No HANA native folder matches host '${process.platform}'; copying all of them.`
      );
      return available;
    }
    return hostMatched;
  }

  const key = requested.toLowerCase();
  const wanted = HANA_DIRS_BY_PLATFORM_ARCH[key] ?? HANA_DIRS_BY_PLATFORM[key];
  if (!wanted) {
    throw new Error(
      `[build] Unsupported --hana-target "${requested}". ` +
        'Use "all", "win32", "darwin", "linux", or "<platform>-<arch>" such as win32-x64, darwin-arm64, linux-x64.'
    );
  }

  const matched = available.filter((dir) => wanted.includes(dir));
  if (matched.length === 0) {
    throw new Error(
      `[build] No HANA prebuilt folder matches --hana-target "${requested}" ` +
        `(wanted: ${wanted.join(', ')}; found in package: ${available.join(', ')}).`
    );
  }
  return matched;
}

/**
 * Copy the @sap/hana-client natives the current target needs into
 * dist/skills/prebuilt (see the block comment above for why they must live
 * there and how the target is chosen).
 */
function copyHanaClientNatives(): void {
  const srcRoot = path.resolve(__dirname, '..', 'node_modules', '@sap', 'hana-client', 'prebuilt');
  const destRoot = path.resolve(__dirname, '..', 'dist', 'skills', 'prebuilt');

  if (!existsSync(srcRoot) || !statSync(srcRoot).isDirectory()) {
    throw new Error(
      `[build] @sap/hana-client prebuilt natives not found at ${srcRoot}. ` +
        'Run `npm install` first (and approve its install script if scripts are blocked): ' +
        'without these binaries every SAP HANA connection fails at runtime.'
    );
  }

  const available = readdirSync(srcRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();

  if (available.length === 0) {
    throw new Error(
      `[build] ${srcRoot} contains no platform folders; reinstall @sap/hana-client.`
    );
  }

  const selected = resolveHanaTargets(available);

  // Wipe the destination before copying. A previous `--hana-target all` run
  // would otherwise leave every other platform's binaries in place, silently
  // defeating the filter and keeping the installer bloated.
  rmSync(destRoot, { recursive: true, force: true });
  mkdirSync(destRoot, { recursive: true });

  for (const dir of selected) {
    cpSync(join(srcRoot, dir), join(destRoot, dir), { recursive: true });
  }

  const skipped = available.filter((dir) => selected.indexOf(dir) === -1);
  console.log(
    `[build] Copied ${selected.length}/${available.length} HANA native platform folder(s): ${selected.join(', ')}`
  );
  if (skipped.length > 0) {
    console.log(
      `[build] Skipped ${skipped.length} non-target HANA platform folder(s): ${skipped.join(', ')} ` +
        '(use `--hana-target all` for a distributable npm tarball)'
    );
  }
}

main().catch((err) => {
  console.error('[build] Build failed:', err);
  process.exit(1);
});
