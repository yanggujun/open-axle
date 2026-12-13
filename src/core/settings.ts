// Per-model settings persistence. Today this holds only the working-directory
// history, but this file is the home for any future per-model preference that
// must NOT live in the shared .llm.config / .skill.config files.
//
// One JSON file per agent, at:
//   <appHome>/settings/<base64url(agentName)>.json
// where agentName is the AxleAgent.name value, so every model owns its file.

import * as fs from 'fs';
import * as path from 'path';
import { getAppHome, getFullWorkingPath } from './config';
import { logger } from './logger';
import {
  Settings,
  WorkingDir,
  WorkingDirHistory,
  WorkingDirHistoryEntry
} from '../common/common';

/** Folder (inside the app home) that holds one JSON file per model. */
const SETTINGS_FOLDER = 'settings';

/** Entries kept per list (local / remote). Oldest entries are dropped. */
const MAX_HISTORY_ENTRIES = 20;

/**
 * Per-model settings, keyed by the AxleAgent name.
 *
 * The class owns the whole lifecycle: it resolves the settings folder, creates
 * it when missing, tolerates a missing or corrupt file, and re-writes the file
 * after every history change. Anything that cannot be read is treated as an
 * empty history instead of an error, so a damaged file can never stop an agent
 * from starting.
 */
export class AxleSettings {
  private readonly agentName: string;
  private settings: Settings;

  constructor(agentName: string) {
    this.agentName = agentName;
    this.settings = AxleSettings.emptySettings();
    this.load();
  }

  // --- Working-directory history ------------------------------------------

  /**
   * Returns a defensive copy of the working-directory history, split into the
   * local and remote lists and ordered most-recently-used first.
   */
  getWorkingDirHistory(): WorkingDirHistory {
    return {
      local: this.settings.history.local.map((entry: WorkingDirHistoryEntry) => ({ dir: entry.dir })),
      remote: this.settings.history.remote.map((entry: WorkingDirHistoryEntry) => ({ dir: entry.dir }))
    };
  }

  /**
   * Records a working directory in this model's history, keeping local and
   * remote locations in separate lists. The entry becomes the first item; a
   * previous identical entry is removed first (move-to-front / MRU).
   *
   * Returns false when the directory is not valid, in which case nothing is
   * recorded and the file is left untouched:
   *   - local : the path must exist and be a directory;
   *   - remote: the server must have resolved to an 'ssh'/'scp' config.
   */
  recordWorkingDir(workingDir: WorkingDir | undefined): boolean {
    if (!workingDir || !workingDir.path) {
      return false;
    }

    const isRemote = workingDir.kind === 'remote';
    if (isRemote) {
      // A remote entry can only be reopened when its server still resolves to
      // an 'ssh'/'scp' entry in .skill.config, so unresolved servers are not
      // recorded at all.
      if (!workingDir.serverName || !workingDir.server) {
        return false;
      }
    } else {
      // A local entry must point at an existing directory.
      if (!AxleSettings.isDirectory(workingDir.path)) {
        return false;
      }
    }

    const dir = getFullWorkingPath(workingDir);
    if (!dir) {
      return false;
    }

    const list: WorkingDirHistoryEntry[] = isRemote
      ? this.settings.history.remote
      : this.settings.history.local;

    const existing = list.findIndex((entry: WorkingDirHistoryEntry) => entry.dir === dir);
    if (existing >= 0) {
      list.splice(existing, 1);
    }
    list.unshift({ dir });

    if (list.length > MAX_HISTORY_ENTRIES) {
      list.length = MAX_HISTORY_ENTRIES;
    }

    this.save();
    return true;
  }

  // --- Persistence --------------------------------------------------------

  /** Absolute path of the folder that holds every model's settings file. */
  private settingsDir(): string {
    return path.join(getAppHome(), SETTINGS_FOLDER);
  }

  /** Absolute path of THIS model's settings file. */
  private filePath(): string {
    const encoded = Buffer.from(this.agentName, 'utf-8').toString('base64url');
    return path.join(this.settingsDir(), `${encoded}.json`);
  }

  private load(): void {
    const file = this.filePath();
    try {
      if (!fs.existsSync(file)) {
        return;
      }
      const raw = fs.readFileSync(file, 'utf-8');
      if (!raw.trim()) {
        return;
      }
      this.settings = AxleSettings.normalizeSettings(JSON.parse(raw));
    } catch (e) {
      logger.log(`Failed to read settings for '${this.agentName}': ${e}`);
      this.settings = AxleSettings.emptySettings();
    }
  }

  private save(): void {
    try {
      const dir = this.settingsDir();
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }
      const json = JSON.stringify(this.settings, null, 2);
      fs.writeFileSync(this.filePath(), json, 'utf-8');
    } catch (e) {
      logger.log(`Failed to write settings for '${this.agentName}': ${e}`);
    }
  }

  // --- Helpers ------------------------------------------------------------

  private static emptySettings(): Settings {
    return { history: { local: [], remote: [] } };
  }

  /** Coerces unknown JSON into a well-formed Settings object. */
  private static normalizeSettings(value: unknown): Settings {
    const settings = AxleSettings.emptySettings();
    const history = (value as { history?: unknown } | null | undefined)?.history as
      | { local?: unknown; remote?: unknown }
      | null
      | undefined;
    settings.history.local = AxleSettings.normalizeEntries(history?.local);
    settings.history.remote = AxleSettings.normalizeEntries(history?.remote);
    return settings;
  }

  /** Keeps only the entries that carry a non-empty `dir` string. */
  private static normalizeEntries(value: unknown): WorkingDirHistoryEntry[] {
    const entries: WorkingDirHistoryEntry[] = [];
    if (!Array.isArray(value)) {
      return entries;
    }
    for (const item of value) {
      const dir = (item as { dir?: unknown } | null | undefined)?.dir;
      if (typeof dir === 'string' && dir.length > 0) {
        entries.push({ dir });
      }
    }
    if (entries.length > MAX_HISTORY_ENTRIES) {
      entries.length = MAX_HISTORY_ENTRIES;
    }
    return entries;
  }

  /** True when the path exists and is a directory. Never throws. */
  private static isDirectory(targetPath: string): boolean {
    try {
      return fs.statSync(targetPath).isDirectory();
    } catch {
      return false;
    }
  }
}
