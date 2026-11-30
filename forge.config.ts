import type { ForgeConfig } from '@electron-forge/shared-types';
import { MakerZIP } from '@electron-forge/maker-zip';
import { MakerSquirrel } from '@electron-forge/maker-squirrel';
import { MakerDeb } from '@electron-forge/maker-deb';
import { MakerRpm } from '@electron-forge/maker-rpm';
import { AutoUnpackNativesPlugin } from '@electron-forge/plugin-auto-unpack-natives';
import { WebpackPlugin } from '@electron-forge/plugin-webpack';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { FuseV1Options, FuseVersion } from '@electron/fuses';

import { mainConfig } from './webpack.main.config';
import { rendererConfig } from './webpack.renderer.config';

// Dynamically compute the build version (MAJOR.MINOR.BUILD_NUMBER-REVISION)
// without modifying package.json. This value is baked into the packaged app
// (artifact names, installer metadata, and app.getVersion() at runtime).
import { computeVersion } from './scripts/version';

// Compute the version ONCE so that the packaged app's runtime version
// (packagerConfig.appVersion -> app.getVersion()) and the makers' artifact
// metadata (packageJSON.version, injected via the readPackageJson hook below)
// are guaranteed to be identical. computeVersion() is time-based, so calling
// it twice would otherwise yield two different REVISION values.
const dynamicVersion = computeVersion();

const config: ForgeConfig = {
  packagerConfig: {
    asar: true,
    // Dynamic build version; overrides the version recorded in package.json
    // for the packaged application only (package.json is never rewritten).
    appVersion: dynamicVersion,
    // Ship the COMPILED skills folder OUTSIDE app.asar so it is readable via fs
    // at process.resourcesPath/skills in packaged builds. This MUST point at the
    // build output (dist/skills, produced by `npm run build:skills`) rather than
    // the source tree (src/skills): the runtime (discoverExecutors) loads only
    // .js modules from process.resourcesPath/skills. Pointing extraResource at
    // src/skills shipped only .ts/.md sources (no .js), so the packaged app had
    // no loadable skills. The folder basename stays `skills`, so it still lands
    // at resources/skills. Data/resource files under resources/ are unaffected
    // by the OnlyLoadAppFromAsar / EnableEmbeddedAsarIntegrityValidation fuses,
    // which only govern loading application CODE from the asar.
    // Ship the runtime image assets OUTSIDE app.asar as well: the window and
    // macOS Dock icon are loaded from process.resourcesPath/app-icon.png at
    // runtime. app-icon.png is rendered from resources/app-icon.svg by
    // `scripts/make-icons.js`.
    extraResource: ['./dist/skills', './resources/app-icon.png'],
    // Application icon used by electron-packager/Forge at PACKAGE time. The
    // extension is appended per platform automatically: build/app-icon.ico on
    // win32 (stamped into Open-Axle.exe and the installers/shortcuts) and
    // build/app-icon.icns on darwin (written into Open-Axle.app/Contents/
    // Resources and referenced from Info.plist). Both are generated from
    // resources/app-icon.svg by `scripts/make-icons.js` -- rerun that script
    // whenever the SVG changes. This has NO effect on `npm start`.
    icon: './build/app-icon',
  },
  hooks: {
    // Electron Forge makers (Squirrel/ZIP/Rpm/Deb) build their artifact and
    // installer names from the `packageJSON` object that make() obtains via
    // readMutatedPackageJson() -- NOT from packagerConfig.appVersion. Without
    // this hook the makers keep using the static version in package.json (e.g.
    // 0.1.0) and ignore the computed version entirely. This mutating hook
    // injects the same `dynamicVersion` used for appVersion, so the make output
    // (Setup.exe, .nupkg, .zip, .deb, .rpm) matches app.getVersion().
    readPackageJson: async (_forgeConfig, packageJson) => {
      packageJson.version = dynamicVersion;
      return packageJson;
    },
    // Guard: fail packaging loudly if the skills build output is missing.
    // `npm run build:skills` (esbuild over src/skills) produces
    // dist/skills/*.js. extraResource ships dist/skills to resources/skills,
    // and the runtime only loads .js from there. Without this check a packaging
    // run that skipped the build would silently ship a zip with no loadable
    // skills.
    //
    // The SAP HANA natives need the opposite treatment depending on the
    // bundling mode, so this hook reads dist/skills/build-manifest.json -- the
    // mode scripts/build.ts recorded -- and asserts the matching payload:
    //
    //   bundled (npm run play, npm run make*, npm run build)
    //     esbuild inlines @sap/hana-client into db-accessor.js, and the driver
    //     locates its binding with `path.join(modpath, 'prebuilt', pb_subdir)`.
    //     Evaluated from the inlined bundle, `modpath` derives from the bundle
    //     __dirname -- dist/skills/db-accessor -- so it looks for
    //     dist/skills/prebuilt, NOT the copy in node_modules. The natives are
    //     therefore REQUIRED there; without them every SAP HANA connection
    //     fails with "No prebuilt node driver found for platform: ...".
    //     `--hana-target` limits the copy to the host platform or to the
    //     target passed by the individual make:* script, so an installer
    //     carries only the natives it can actually run.
    //
    //   external (npm run package, used by prepack for the npm tarball)
    //     the drivers stay external and are required from node_modules, where
    //     each resolves its own prebuilt/ tree. dist/skills/prebuilt is then
    //     REQUIRED TO BE ABSENT: @sap/hana-client already ships those natives,
    //     so a copy here would add ~92 MB of dead weight to the tarball.
    //
    // A missing manifest means a build from before these modes existed, which
    // was always bundled, so the guard falls back to requiring the copy rather
    // than defaulting to the permissive branch. Completeness across all
    // platforms for a release is checked separately by scripts/verify-package.js,
    // which warns when platform folders are missing from a bundled payload.
    prePackage: async () => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const fs = require('fs') as typeof import('fs');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const path = require('path') as typeof import('path');
      const skillsDir = path.resolve(__dirname, 'dist', 'skills');
      if (!fs.existsSync(skillsDir) || !fs.statSync(skillsDir).isDirectory()) {
        throw new Error(
          `[forge] Skills build output not found at ${skillsDir}. ` +
            'Run `npm run build:skills` (or use the npm package/make scripts, which run the build) before packaging.'
        );
      }

      const prebuiltDir = path.join(skillsDir, 'prebuilt');

      // The two bundling modes need OPPOSITE payloads, so the manifest written
      // by scripts/build.ts is the only source of truth about which one
      // produced this tree. Without it this guard would reject a correct
      // external-driver build (npm run package) or silently accept a bundled
      // build whose natives went missing.
      let externalDrivers = false;
      const manifestPath = path.join(skillsDir, 'build-manifest.json');
      if (fs.existsSync(manifestPath)) {
        try {
          const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as {
            externalDrivers?: boolean;
          };
          externalDrivers = manifest.externalDrivers === true;
        } catch (err) {
          console.warn(
            '[forge] could not parse ' +
              manifestPath +
              ': ' +
              (err as Error).message +
              '; assuming the bundled payload.'
          );
        }
      } else {
        // No manifest means a build from before the modes existed, which was
        // always bundled, so fall back to the original requirement rather than
        // defaulting to the permissive branch.
        console.warn(
          '[forge] no ' +
            manifestPath +
            '; assuming the bundled payload. Run npm run build:skills so the mode is recorded.'
        );
      }

      if (externalDrivers) {
        // External mode (npm run package): the drivers are required from
        // node_modules and each resolves its own prebuilt/ tree, so a copy here
        // would only put the duplicated natives back into the published payload.
        if (fs.existsSync(prebuiltDir)) {
          throw new Error(
            `[forge] ${prebuiltDir} must not exist in an external-driver build: ` +
              '@sap/hana-client already ships those natives, so keeping this copy would ' +
              'duplicate them in the published payload. Re-run npm run package so scripts/build.ts removes it.'
          );
        }
        console.log(
          '[forge] External-driver build: no SAP HANA natives in the payload; db-accessor resolves them from node_modules.'
        );
      } else if (!fs.existsSync(prebuiltDir) || !fs.statSync(prebuiltDir).isDirectory()) {
        // Bundled mode (npm run play / npm run make*): the driver JavaScript is
        // inlined into db-accessor.js, so its loader computes
        // path.join(modpath, 'prebuilt', pb_subdir) from the bundle __dirname
        // and needs this copy. Shipping without it breaks every HANA connection.
        throw new Error(
          `[forge] SAP HANA prebuilt natives not found at ${prebuiltDir}. ` +
            'scripts/build.ts copyHanaClientNatives() did not produce output, so the ' +
            'packaged app would fail every HANA connection; refusing to package without it.'
        );
      }
    },
    // Strip source maps from the app payload. `.webpack/` is produced by the
    // WebpackPlugin DURING packaging -- after the npm-script `strip:maps` step
    // has already run -- and webpack emits a .map next to every main/renderer
    // bundle and monaco worker (around 95 files). Those maps are pure debugging
    // metadata and must not ship inside app.asar or the installers, so they are
    // deleted here, on the already-copied build tree. Deleting recursively is
    // safe regardless of hook ordering: the plugin's own packageAfterCopy only
    // relocates `.webpack/<arch>` to `.webpack`, it never regenerates maps.
    // `dist/` maps are handled earlier by scripts/strip-maps.js; this hook is
    // the safety net that also covers stray maps from any future plugin.
    packageAfterCopy: async (_forgeConfig, buildPath) => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const fs = require('fs') as typeof import('fs');
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const path = require('path') as typeof import('path');

      const removed: string[] = [];
      const stripMapsIn = (dir: string): void => {
        let entries: import('fs').Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          // Missing or unreadable folder: nothing to strip.
          return;
        }
        for (const entry of entries) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) {
            stripMapsIn(full);
            continue;
          }
          if (!entry.name.endsWith('.map')) {
            continue;
          }
          try {
            fs.unlinkSync(full);
            removed.push(path.relative(buildPath, full).split(path.sep).join('/'));
          } catch (err) {
            console.warn('[forge] failed to strip ' + full + ': ' + (err as Error).message);
          }
        }
      };

      stripMapsIn(buildPath);
      console.log('[forge] stripped ' + removed.length + ' source map(s) from the packaged app.');
    },
  },
  rebuildConfig: {},
  makers: [
    new MakerZIP({}, ['darwin']),
    new MakerZIP({}, ['linux']),
    new MakerZIP({}, ['win32']),
    // package.json `name` is "open-axle" while productName/executableName is
    // "Open-Axle". The deb/rpm installers default the expected binary to the
    // package.json `name` ("open-axle"), so they fail with
    // "could not find the Electron app binary at .../open-axle".
    // Pin options.bin (and productName) to the actual packaged executable name.
    new MakerRpm({
      options: {
        bin: 'Open-Axle',
        productName: 'Open-Axle',
      },
    }),
    new MakerDeb({
      options: {
        bin: 'Open-Axle',
        productName: 'Open-Axle',
      },
    }),
  ],
  plugins: [
    new AutoUnpackNativesPlugin({}),
    new WebpackPlugin({
      devContentSecurityPolicy:
        "default-src 'self' 'unsafe-inline' data:; script-src 'self' 'unsafe-inline' 'unsafe-eval'; connect-src 'self' ws://127.0.0.1:9393 ws://localhost:9393",
      mainConfig,
      renderer: {
        config: rendererConfig,
        entryPoints: [
          {
            html: './src/index.html',
            js: './src/renderer.ts',
            name: 'main_window',
            preload: {
              js: './src/preload.ts',
            },
          },
        ],
      },
      port:9100,
      loggerPort:9101
    }),
    // Fuses are used to enable/disable various Electron functionality
    // at package time, before code signing the application
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};

export default config;
