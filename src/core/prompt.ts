import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { app } from 'electron';
import { logger } from './logger';
import { getAppHome } from './config';
import { execCommand } from '../common/common';
import { WorkingDir } from '../common/common';
import { shellQuote } from '../common/common';
import { SshTarget } from './remote';
import { buildSshCacheKey, buildSshConnectConfig, getSshConn } from './remote';

/**
 * AxlePrompt encapsulates the system-prompt assembly and skill management
 * that used to live inside the Model class.
 *
 * - Skills are stored in a map (`skillsContent`) keyed by skill name.
 * - The assembled system prompt is cached (`_cachedSystemPrompt`) and is only
 *   rebuilt when skills are (re)loaded.
 */
export class AxlePrompt {
  skillsFolder: string;
  skillsContent: Record<string, string> = {};
  selectedSkills: string[] = [];
  private osPrompt: string | null = null;
  private _cachedSystemPrompt: string | null = null;

  /**
   * Local-side prompt state. `projectPrompts` holds the Markdown prompt files
   * loaded from `<workingDir>/.axle/skills/*.md` by `buildDirPrompt`; each
   * entry is shaped as
   * `{ name: <file name>, content: <file content>, path: <source file path> }`.
   * `path` is the resolved path of the file the prompt was read from and is
   * used to skip project prompts already included as global prompts.
   */
  local: {
    projectPrompts: Array<{ name: string; content: string; path: string }>;
  } = { projectPrompts: [] };

  /**
   * App-home prompt state. `globalPrompts` holds the Markdown prompt files
   * loaded from `<appHome>/skills/*.md` by `buildGlobalPrompt`; each entry is
   * shaped as
   * `{ name: <file name>, content: <file content>, path: <source file path> }`.
   * It is the GLOBAL counterpart of `local.projectPrompts` and is built BEFORE
   * the dir prompt so the global instructions precede the project ones.
   *
   * Every global prompt remembers the path of the file it was read from, so
   * `buildDirPrompt` can skip a project prompt pointing at the very same file
   * (e.g. when the working directory's `.axle/skills` IS the app-home skills
   * folder).
   */
  global: {
    globalPrompts: Array<{ name: string; content: string; path: string }>;
  } = { globalPrompts: [] };

  constructor(skillsFolder: string = 'skills') {
    this.skillsFolder = skillsFolder;
    if (!path.isAbsolute(this.skillsFolder)) {
      if (app.isPackaged) {
        this.skillsFolder = path.join(process.resourcesPath, this.skillsFolder);
      } else {
        const devSrcPath = path.join(app.getAppPath(), 'src', this.skillsFolder);
        this.skillsFolder = devSrcPath;
      }
    }

    this.skillsContent = {};
    this._loadSkills();
    this.osPrompt = `${os.type()} ${os.release()}`;
  }

  /**
   * Load ALL available skills from the skills folder into the skills map.
   */
  private _loadSkills(): void {
    this.skillsContent = {};

    if (!fs.existsSync(this.skillsFolder) || !fs.statSync(this.skillsFolder).isDirectory()) {
      logger.log(`Skills folder '${this.skillsFolder}' not found.`);
      this._invalidateCache();
      return;
    }

    const entries = fs.readdirSync(this.skillsFolder).sort();
    for (const entry of entries) {
      const skillDir = path.join(this.skillsFolder, entry);
      if (!fs.statSync(skillDir).isDirectory()) {
        continue;
      }
      if (entry.startsWith('__') || entry.startsWith('.')) {
        continue;
      }

      const content = this._readSkillContent(entry);
      if (content !== null) {
        this.skillsContent[entry] = content;
        this.selectedSkills.push(entry);
      }
    }

    this._invalidateCache();
    logger.log(`Loaded ${Object.keys(this.skillsContent).length} skill(s) from '${this.skillsFolder}/'`);
  }

  /**
   * Read a single skill's SKILL.md content. Returns null when missing/unreadable.
   */
  private _readSkillContent(skillName: string): string | null {
    const skillDir = path.join(this.skillsFolder, skillName);
    const skillMdPath = path.join(skillDir, 'SKILL.md');
    if (fs.existsSync(skillMdPath) && fs.statSync(skillMdPath).isFile()) {
      try {
        return fs.readFileSync(skillMdPath, 'utf8');
      } catch (e: any) {
        logger.log(`Error loading skill '${skillName}': ${e}`);
      }
    }
    return null;
  }

  async buildOsPrompt(workingDir: WorkingDir): Promise<void> {
    if (!workingDir || workingDir.kind === 'local') {
      this.osPrompt = `${os.type()} ${os.release()}`;
    } else {
      this.osPrompt = await this._detectRemoteOsPrompt(workingDir);
    }
    logger.log(`Current OS: ${this.osPrompt}`);
    // The GLOBAL prompts (app home) are built BEFORE the dir prompt, so the
    // global instructions always precede the project ones in the prompt.
    await this.buildGlobalPrompt(workingDir);
    await this.buildDirPrompt(workingDir);
    this._invalidateCache();
  }

  /**
   * Detect the operating system type and version of a remote server reached
   * over SSH and return it as a display string, mirroring the local form
   * `${os.type()} ${os.release()}`. The connection is established with the
   * shared SSH helpers from executor.ts, reusing the server configuration
   * resolved on the remote WorkingDir.
   */
  /**
   * Map a resolved skill-config server entry onto the SshTarget descriptor
   * consumed by the cached connection manager in remote.ts.
   */
  private _toSshTarget(serverName: string, server: Record<string, string>): SshTarget {
    return {
      host: server.host || serverName,
      port: server.port ? parseInt(server.port, 10) : 22,
      user: server.user_name || server.userName || server.user || '',
      authType: (server.auth_type || server.authType || 'password').toLowerCase(),
      keyFile: server.key_file || server.keyFile || '',
      password: server.pass || ''
    };
  }

  private async _detectRemoteOsPrompt(
    workingDir: WorkingDir
  ): Promise<string> {
    const serverName = workingDir.serverName ?? '';
    const server = workingDir.server;
    if (!server) {
      logger.log(`No SSH server configuration found for '${serverName}'.`);
      return `remote server '${serverName}' (OS unknown)`;
    }

    try {
      // Reuse the cached connection from remote.ts: it owns the lifecycle of
      // the client, so it must NOT be closed here.
      const target = this._toSshTarget(serverName, server);
      const conn = await getSshConn(buildSshCacheKey(target), buildSshConnectConfig(target));

      // Prefer PRETTY_NAME from /etc/os-release (e.g. "Ubuntu 22.04.3 LTS").
      let osType = '';
      const osRelease = await execCommand(conn, "grep '^PRETTY_NAME=' /etc/os-release 2>/dev/null || true");
      if (osRelease.code === 0) {
        const line = osRelease.stdout.trim();
        const idx = line.indexOf('=');
        if (idx !== -1) {
          let name = line.substring(idx + 1).trim();
          if (name.startsWith('"') && name.endsWith('"')) {
            name = name.slice(1, -1);
          }
          osType = name;
        }
      }

      // Fall back to /etc/issue when os-release is unavailable.
      if (!osType) {
        const issue = await execCommand(conn, 'head -n1 /etc/issue 2>/dev/null || true');
        if (issue.code === 0) {
          osType = issue.stdout.trim();
        }
      }

      // Kernel name and release provide the OS type/version fallback.
      const unameS = await execCommand(conn, 'uname -s');
      const unameR = await execCommand(conn, 'uname -r');
      const kernelName = unameS.code === 0 ? unameS.stdout.trim() : '';
      const kernelRelease = unameR.code === 0 ? unameR.stdout.trim() : '';
      const kernel = `${kernelName} ${kernelRelease}`.trim();

      if (osType && kernel) {
        return `${osType} (${kernel})`;
      }
      if (osType) {
        return osType;
      }
      if (kernel) {
        return kernel;
      }
      return `remote server '${serverName}' (OS unknown)`;
    } catch (e: any) {
      logger.log(`Failed to detect OS on remote server '${serverName}': ${e}`);
      return '';
    }
  }


  /** Convenience accessor for `local.projectPrompts`. */
  get projectPrompts(): Array<{ name: string; content: string; path: string }> {
    return this.local.projectPrompts;
  }

  /** Convenience accessor for `global.globalPrompts`. */
  get globalPrompts(): Array<{ name: string; content: string; path: string }> {
    return this.global.globalPrompts;
  }

  /**
   * Load all Markdown prompt files found in the global `skills` folder into
   * `globalPrompts`.
   *
   * This is the GLOBAL counterpart of `buildDirPrompt`: the same `*.md`
   * convention, but read from the APPLICATION HOME instead of the working
   * directory's `.axle/skills`, so the instructions apply to EVERY model and
   * EVERY working directory. It is built BEFORE the dir prompt so the global
   * prompt always precedes the project prompt.
   *
   * Where the app home lives depends on where the work happens:
   *   - LOCAL  working directory: `<getAppHome()>/skills`, resolved by this
   *     process (config.getAppHome()).
   *   - REMOTE working directory: the REMOTE login user's home, i.e.
   *     `$HOME/.axle/skills` read over SSH. The remote is always a POSIX
   *     system, so the login user's home is asked for as `$HOME` instead of
   *     trying to guess it from the server configuration.
   */
  async buildGlobalPrompt(workingDir?: WorkingDir): Promise<void> {
    this.global.globalPrompts = [];

    try {
      if (workingDir && workingDir.kind === 'remote') {
        this.global.globalPrompts = await this._readRemoteGlobalPrompts(workingDir);
      } else {
        this.global.globalPrompts = this._readLocalProjectPrompts(
          path.join(getAppHome(), 'skills')
        );
      }
    } catch (e: any) {
      logger.log(`Error loading global prompts: ${e}`);
      this.global.globalPrompts = [];
    }

    logger.log(`Loaded ${this.global.globalPrompts.length} global prompt(s).`);
  }

  /**
   * Load all Markdown prompt files found in the `.axle/skills` folder of the
   * given working directory into `projectPrompts`. Mirrors `buildOsPrompt`: it
   * works for both local and remote (SSH) working directories.
   */
  async buildDirPrompt(workingDir: WorkingDir): Promise<void> {
    this.local.projectPrompts = [];

    let prompts: Array<{ name: string; content: string; path: string }> = [];
    try {
      if (!workingDir || workingDir.kind === 'local') {
        const baseDir = workingDir && workingDir.path ? workingDir.path : process.cwd();
        prompts = this._readLocalProjectPrompts(
          path.join(baseDir, '.axle', 'skills')
        );
      } else {
        prompts = await this._readRemoteProjectPrompts(workingDir);
      }
    } catch (e: any) {
      logger.log(`Error loading project prompts: ${e}`);
      prompts = [];
    }

    // A project prompt may point at the very same file as a global prompt
    // (e.g. when `<workingDir>/.axle/skills` IS `<appHome>/skills`). Every
    // global prompt remembers its source path, so such duplicates are skipped
    // instead of being appended to the system prompt twice.
    this.local.projectPrompts = this._skipGlobalPromptDuplicates(prompts);

    logger.log(`Loaded ${this.local.projectPrompts.length} project prompt(s).`);
  }

  /**
   * Drop the project prompts whose source file is already included as a
   * global prompt.
   *
   * `<workingDir>/.axle/skills` can resolve to the same folder as the global
   * `<appHome>/skills` (for instance when the working directory is the app
   * home). Each global prompt remembers the path of the file it was read from,
   * so comparing those paths keeps the file from being appended twice.
   */
  private _skipGlobalPromptDuplicates(
    prompts: Array<{ name: string; content: string; path: string }>
  ): Array<{ name: string; content: string; path: string }> {
    const globalPaths = new Set<string>();
    for (const globalPrompt of this.global.globalPrompts) {
      if (globalPrompt.path) {
        globalPaths.add(globalPrompt.path);
      }
    }

    if (globalPaths.size === 0) {
      return prompts;
    }

    const kept: Array<{ name: string; content: string; path: string }> = [];
    for (const prompt of prompts) {
      if (prompt.path && globalPaths.has(prompt.path)) {
        logger.log(`Skipping project prompt '${prompt.name}': already loaded as a global prompt.`);
        continue;
      }
      kept.push(prompt);
    }

    return kept;
  }

  /**
   * Read `*.md` files from a local `.axle/skills` directory.
   */
  private _readLocalProjectPrompts(
    axleDir: string
  ): Array<{ name: string; content: string; path: string }> {
    const prompts: Array<{ name: string; content: string; path: string }> = [];

    if (!fs.existsSync(axleDir) || !fs.statSync(axleDir).isDirectory()) {
      logger.log(`Project prompt folder '${axleDir}' not found.`);
      return prompts;
    }

    const entries = fs.readdirSync(axleDir).sort();
    for (const entry of entries) {
      if (path.extname(entry).toLowerCase() !== '.md') {
        continue;
      }
      const fullPath = path.join(axleDir, entry);
      if (!fs.statSync(fullPath).isFile()) {
        continue;
      }
      try {
        prompts.push({
          name: entry,
          content: fs.readFileSync(fullPath, 'utf8'),
          // Remember the source file so a global prompt read from the very
          // same file is not appended a second time (see
          // _skipGlobalPromptDuplicates).
          path: path.resolve(fullPath)
        });
      } catch (e: any) {
        logger.log(`Error reading project prompt '${fullPath}': ${e}`);
      }
    }

    return prompts;
  }

  /**
   * Read `*.md` files from the `.axle/skills` directory of a remote working
   * directory over SSH, reusing the shared connection helpers.
   */
  private async _readRemoteProjectPrompts(
    workingDir: WorkingDir
  ): Promise<Array<{ name: string; content: string; path: string }>> {
    const baseDir = (workingDir.path || '.').replace(/\/+$/, '');
    const axleDir = `${baseDir}/.axle/skills`;
    return this._readRemotePrompts(workingDir, shellQuote(axleDir), axleDir, 'project');
  }

  /**
   * Read `*.md` files from the REMOTE login user's global skills folder
   * (`$HOME/.axle/skills`) over SSH.
   *
   * The remote side is always POSIX, so the login user's home is asked for as
   * `$HOME` and expanded BY THE REMOTE SHELL - the local process cannot know
   * that path from the server configuration alone.
   */
  private async _readRemoteGlobalPrompts(
    workingDir: WorkingDir
  ): Promise<Array<{ name: string; content: string; path: string }>> {
    return this._readRemotePrompts(workingDir, '"$HOME/.axle/skills"', '$HOME/.axle/skills', 'global');
  }

  /**
   * Read `*.md` files from one remote directory over SSH.
   *
   * `dirExpr` is a shell expression that must be safe to embed in the remote
   * script and evaluate to the directory to read (already quoted for a literal
   * path, or a quoted `$HOME/...` expansion for the home-relative one).
   * `label` only shapes the log messages.
   */
  private async _readRemotePrompts(
    workingDir: WorkingDir,
    dirExpr: string,
    dirLabel: string,
    label: string
  ): Promise<Array<{ name: string; content: string; path: string }>> {
    const prompts: Array<{ name: string; content: string; path: string }> = [];
    const serverName = workingDir.serverName ?? '';
    const server = workingDir.server;

    if (!server) {
      logger.log(`No SSH server configuration found for '${serverName}'.`);
      return prompts;
    }

    const delimiter = '<<<AXLE_PROJECT_PROMPT>>>';

    try {
      // Reuse the cached connection from remote.ts: it owns the lifecycle of
      // the client, so it must NOT be closed here.
      const target = this._toSshTarget(serverName, server);
      const conn = await getSshConn(buildSshCacheKey(target), buildSshConnectConfig(target));

      const axleDirQuoted = dirExpr;

      // Resolve the directory to an ABSOLUTE remote path first, so every
      // prompt can record a stable `path` that is directly comparable with
      // the other side's paths (the global one is derived from `$HOME`, which
      // the local process cannot expand by itself).
      let resolvedDir = dirLabel;
      const pwdOut = await execCommand(conn, `cd ${axleDirQuoted} 2>/dev/null && pwd`);
      if (pwdOut.code === 0) {
        const resolved = pwdOut.stdout.trim();
        if (resolved) {
          resolvedDir = resolved.replace(/\/+$/, '');
        }
      }
      const script =
        `if [ -d ${axleDirQuoted} ]; then ` +
        `for f in ${axleDirQuoted}/*.md; do ` +
        `[ -f "$f" ] || continue; ` +
        `echo "${delimiter}$(basename "$f")"; ` +
        `cat "$f"; ` +
        `echo ""; ` +
        `done; ` +
        `fi`;

      const out = await execCommand(conn, script);
      if (out.code !== 0) {
        logger.log(`Failed to list remote ${label} prompts in '${dirLabel}' (exit code ${out.code}).`);
        return prompts;
      }

      const chunks = out.stdout.split(delimiter);
      for (let i = 1; i < chunks.length; i++) {
        const chunk = chunks[i];
        const nl = chunk.indexOf('\n');
        if (nl === -1) {
          continue;
        }
        const name = chunk.substring(0, nl).trim();
        let content = chunk.substring(nl + 1);
        // Drop the single trailing newline added by the shell script.
        if (content.endsWith('\n')) {
          content = content.slice(0, -1);
        }
        if (name) {
          prompts.push({
            name,
            content,
            // `${resolvedDir}/${name}` is an absolute remote path, so it can
            // be compared with a global prompt's path (see
            // _skipGlobalPromptDuplicates).
            path: `${resolvedDir}/${name}`
          });
        }
      }
    } catch (e: any) {
      logger.log(`Failed to read ${label} prompts on remote server '${serverName}': ${e}`);
      return prompts;
    }

    return prompts;
  }

  /**
   * Load only the skills whose names are provided, merging them into the
   * skills map. Loading skills invalidates the cached system prompt so it is
   * rebuilt on next access.
   */
  loadSkills(skillNames: string[]): void {
    if (!skillNames || skillNames.length === 0) {
      return;
    }

    this.selectedSkills = [];
    for (const skillName of skillNames) {
      if (this.skillsContent[skillName]) {
        this.selectedSkills.push(skillName);
      }
    }

    this._invalidateCache();
    logger.log(`Loaded ${skillNames.length} requested skill(s); total ${Object.keys(this.skillsContent).length} skill(s).`);
  }

  private _invalidateCache(): void {
    this._cachedSystemPrompt = null;
  }

  /**
   * Return the (cached) assembled system prompt. The prompt is only rebuilt
   * when the cache has been invalidated by a skill load.
   */
  getSystemPrompt(): string {
    if (this._cachedSystemPrompt === null) {
      this._cachedSystemPrompt = this._buildSystemPrompt();
    }
    return this._cachedSystemPrompt;
  }

  private _buildSystemPrompt(): string {
    logger.log("Creating system prompt...");
    const parts: string[] = [];

    parts.push(
      "You are an intelligent AI assistant equipped with specialized skills, and always generate formatted output in JSON. " +
      "You should use these skills when appropriate to help the user effectively.\n" +
      "\n" +
      "## Your Capabilities\n" +
      "\n" +
      "Below are the skills available to you. Each skill has a description and " +
      "guidelines for when and how to use it.\n"
    );

    logger.log(`OS: ${this.osPrompt}`);
    if (this.osPrompt) {
      parts.push(`The current operating system is ${this.osPrompt}. You should provide operating system specific commands and analysis for operating system related tasks.\n`);
    }

    if (this.selectedSkills.length > 0) {
      for (const skillName of this.selectedSkills) {
        const content = this.skillsContent[skillName];
        parts.push(`\n---\n### Skill: \`${skillName}\`\n\n${content}\n`);
      }
    } else {
      parts.push("\n(No skills are currently loaded. Respond using your general knowledge.)\n");
    }

    parts.push(
      "\n---\n" +
      "## General Guidelines\n" +
      "\n" +
      "- Use skills when the user's request matches a skill's trigger conditions.\n" +
      "- If no skill is relevant, respond using your general knowledge.\n" +
      "- Be concise, accurate, and helpful.\n" +
      "- When executing skill-related tasks, follow the skill's documented patterns.\n"
    );

    const systemMdPath = path.join(this.skillsFolder, 'SYSTEM.md');
    if (fs.existsSync(systemMdPath) && fs.statSync(systemMdPath).isFile()) {
      try {
        const systemMdContent = fs.readFileSync(systemMdPath, 'utf8');
        parts.push(`\n---\n${systemMdContent}\n`);
        logger.log(`Loaded system instructions from '${systemMdPath}'`);
      } catch (e: any) {
        logger.log(`Error loading SYSTEM.md: ${e}`);
      }
    }

    // Append the GLOBAL prompts loaded from `<appHome>/skills/*.md` (see
    // buildGlobalPrompt) BEFORE the project prompts, so the global
    // instructions precede the working directory's own.
    if (this.global.globalPrompts.length > 0) {
      parts.push("\n---\n" + "## Global Prompts\n");
      for (const globalPrompt of this.global.globalPrompts) {
        parts.push(`\n### ${globalPrompt.name}\n\n${globalPrompt.content}\n`);
      }
      logger.log(`Appended ${this.global.globalPrompts.length} global prompt(s) to the system prompt.`);
    }

    // Append the project prompts loaded from `<workingDir>/.axle/*.md` (see
    // buildDirPrompt) so they land at the END of the system prompt.
    if (this.local.projectPrompts.length > 0) {
      parts.push("\n---\n" + "## Project Prompts\n");
      for (const projectPrompt of this.local.projectPrompts) {
        parts.push(`\n### ${projectPrompt.name}\n\n${projectPrompt.content}\n`);
      }
      logger.log(`Appended ${this.local.projectPrompts.length} project prompt(s) to the system prompt.`);
    }

    return parts.join('');
  }

  reloadSkills(): void {
    logger.log('\nReloading skills...');
    this.selectedSkills = [];
    this._loadSkills();
    logger.log('Skills reloaded successfully.');
  }

  getSkillsSummary(): string {
    const skillNames = this.selectedSkills;
    // Project prompts loaded from `<workingDir>/.axle/*.md` (see
    // _loadProjectPrompts). They are appended to the system prompt exactly
    // like the skills, so they belong in this summary too.
    const globalPrompts = this.global.globalPrompts;
    const projectPrompts = this.local.projectPrompts;

    // Nothing to report at all: keep the original short answer.
    if (skillNames.length === 0 && globalPrompts.length === 0 && projectPrompts.length === 0) {
      return 'No skills loaded.';
    }

    const lines: string[] = [];

    if (skillNames.length > 0) {
      lines.push('Loaded Skills:');
      lines.push('-'.repeat(40));
      let i = 1;
      for (const skillName of skillNames) {
        lines.push(`  ${i}. ${skillName}`);
        i++;
      }
      lines.push('-'.repeat(40));
      lines.push(`Total: ${skillNames.length} skill(s)`);
    } else {
      lines.push('No skills loaded.');
    }

    // The GLOBAL prompts (`<appHome>/skills/*.md`) are part of the system
    // prompt too, and come BEFORE the project prompts, so they are listed
    // first here as well.
    if (globalPrompts.length > 0) {
      if (lines.length > 0) lines.push('');
      lines.push('Loaded Global Prompts:');
      lines.push('-'.repeat(40));
      let k = 1;
      for (const globalPrompt of globalPrompts) {
        lines.push(`  ${k}. ${globalPrompt.name}`);
        k++;
      }
      lines.push('-'.repeat(40));
      lines.push(`Total: ${globalPrompts.length} global prompt(s)`);
    }

    // The local project prompts were previously missing here even though they
    // are part of the system prompt; they would then be invisible whenever a
    // model ran with no skills selected (the early return above).
    if (projectPrompts.length > 0) {
      if (lines.length > 0) lines.push('');
      lines.push('Loaded Project Prompts:');
      lines.push('-'.repeat(40));
      let j = 1;
      for (const projectPrompt of projectPrompts) {
        lines.push(`  ${j}. ${projectPrompt.name}`);
        j++;
      }
      lines.push('-'.repeat(40));
      lines.push(`Total: ${projectPrompts.length} project prompt(s)`);
    }

    return lines.join('\n');
  }
}
