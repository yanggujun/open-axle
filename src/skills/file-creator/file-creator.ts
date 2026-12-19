import * as fs from 'fs';
import * as path from 'path';
import { Runtime, ExecutionResponse, extractJson, getSequential, asSequentialResult, buildConnectConfig, connect, getSftp, sftpMkdir, sftpWriteFile, remoteFileExists } from '../../common/common';

// ---------------------------------------------------------------------------
// Safety
// ---------------------------------------------------------------------------

const BLOCKED_PATH_FRAGMENTS = [
  'c:\\windows',
  'c:\\program files',
  'c:\\program files (x86)',
  '/etc/',
  '/bin/',
  '/sbin/',
  '/usr/bin/',
  '/usr/sbin/',
  '/boot/',
  '/system32',
  '~/.ssh',
  '.ssh/id_rsa',
];

function _isBlockedPath(p: string): string | null {
  const low = p.replace(/\\/g, '\\').toLowerCase();
  for (const frag of BLOCKED_PATH_FRAGMENTS) {
    if (low.includes(frag.toLowerCase())) {
      return frag;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Payload validation & normalization
// ---------------------------------------------------------------------------

function _normalize(payload: Record<string, any>): Record<string, any> {
  const action = payload.action ?? 'create_file';
  if (action !== 'create_file') {
    throw new Error(`Unsupported action: ${action}`);
  }

  const props: Record<string, any> = {};
  for (const p of payload.properties ?? []) {
    props[p.name] = p.value;
  }

  let filePath = (props.filePath ?? '').toString();
  let filename = (props.fileName ?? '').toString();
  const content = props.content ?? '';
  const encoding = props.encoding ?? 'utf-8';
  const overwrite = props.overwrite?.toString().toLowerCase() === 'true';
  const [sequential, nextPrompt] = getSequential(payload);

  if (!filePath && !filename) {
    throw new Error("Must provide 'file_path' and/or 'filename'");
  }

  if (!filePath) {
    filePath = './';
  }

  // If file_path already looks like it includes a filename, split it.
  const base = path.basename(filePath);
  if (base && base.includes('.') && !filename) {
    filename = base;
    filePath = path.dirname(filePath) || './';
  }

  if (!filename) {
    throw new Error("Missing required field: 'filename'");
  }

  if (/[\n\r\0]/.test(filename)) {
    throw new Error('Invalid characters in filename');
  }

  return {
    action,
    file_path: filePath,
    filename,
    encoding,
    overwrite,
    content,
    sequential,
    prompt: nextPrompt,
  };
}

// ---------------------------------------------------------------------------
// Core create-file operation
// ---------------------------------------------------------------------------

function createFileFromPayload(payload: string | Record<string, any>, runtime?: Runtime): ExecutionResponse | string {
  let data: Record<string, any>;
  try {
    const raw = extractJson(payload) ?? {};
    data = _normalize(raw);
  } catch (e: any) {
    return new ExecutionResponse(`Invalid payload: ${e.message}`, '', true, true);
  }

  const baseDir = runtime?.workingDir?.path || process.cwd();
  const targetDir = data.file_path;

  let fullDir: string;
  if (path.isAbsolute(targetDir)) {
    fullDir = targetDir;
  } else {
    fullDir = path.resolve(baseDir, targetDir);
  }

  const fullPath = path.resolve(fullDir, data.filename);

  const blocked = _isBlockedPath(fullPath);
  if (blocked) {
    return new ExecutionResponse(`Blocked path (contains '${blocked}'); refusing to write.`, '', false, true);
  }

  if (fs.existsSync(fullPath) && !data.overwrite) {
    return "File already exists.";
  }

  try {
    fs.mkdirSync(fullDir, { recursive: true });
  } catch (e: any) {
    return `Failed to create directory ${fullDir}: ${e.message}`;
  }

  try {
    let content = data.content;
    if (typeof content !== 'string') {
      content = JSON.stringify(content, null, 2);
    }
    console.log(`file will be written to ${fullPath}`);
    fs.writeFileSync(fullPath, content, { encoding: data.encoding });
    const resp = `File ${fullPath} is created successfully.`;
    // Announce WHERE the file landed: the renderer highlights this path in the
    // 'Files' tab (misc survives asSequentialResult), so a file the agent just
    // wrote is revealed and selected instead of silently appearing on disk.
    const created = new ExecutionResponse(resp, data.prompt, data.sequential, true);
    created.misc = { createdPath: fullPath };
    return created;
  } catch (e: any) {
    return new ExecutionResponse(`Failed to write file: ${e.message}`, '', false, true);
  }
}

// ---------------------------------------------------------------------------
// Remote (SSH) create-file operation
// ---------------------------------------------------------------------------

async function createFileFromPayloadRemote(
  payload: string | Record<string, any>,
  runtime?: Runtime
): Promise<ExecutionResponse | string> {
  let data: Record<string, any>;
  const baseDir = runtime?.workingDir;
  const serverName = baseDir?.kind === 'remote' ? baseDir.serverName : '';
  const remoteBaseDir = baseDir?.path;
  const server = baseDir?.kind === 'remote' ? baseDir.server : {};
  try {
    const raw = extractJson(payload) ?? {};
    data = _normalize(raw);
  } catch (e: any) {
    return `Invalid payload: ${e.message}`;
  }

  if (!serverName) {
    return 'Missing remote server name for SSH execution.';
  }

  const serverCfg = server;
  if (!serverCfg) {
    return `No SSH configuration found for server '${serverName}'.`;
  }

  // Resolve the target remote path (the remote host uses POSIX paths).
  const targetDir = data.file_path;
  let fullDir: string;
  if (path.posix.isAbsolute(targetDir)) {
    fullDir = targetDir;
  } else {
    fullDir = path.posix.resolve(remoteBaseDir || '.', targetDir);
  }
  const fullPath = path.posix.resolve(fullDir, data.filename);

  const blocked = _isBlockedPath(fullPath);
  if (blocked) {
    return new ExecutionResponse(`Blocked path (contains '${blocked}'); refusing to write.`, data.prompt, data.sequential, true);
  }

  const connectConfig = buildConnectConfig(serverName, serverCfg);

  let conn = null as any;
  try {
    conn = await connect(connectConfig);
    const sftp = await getSftp(conn);

    const exists = await remoteFileExists(sftp, fullPath);
    if (exists && !data.overwrite) {
      return new ExecutionResponse('File already exists.', data.prompt, data.sequential, true);
    }

    await sftpMkdir(sftp, fullDir);

    let content = data.content;
    if (typeof content !== 'string') {
      content = JSON.stringify(content, null, 2);
    }

    await sftpWriteFile(sftp, fullPath, content);
    const resp = `File ${fullPath} is created successfully.`;
    // The ssh:// form is what the renderer's Files tab resolves to a server and
    // a directory, so a remote file is revealed exactly like a local one.
    const created = new ExecutionResponse(resp, data.prompt, data.sequential, true);
    created.misc = { createdPath: 'ssh://' + serverName + fullPath };
    return created;
  } catch (e: any) {
    return `Failed to create remote file over SSH: ${e.message}`;
  } finally {
    if (conn) {
      try { conn.end(); } catch { /* ignore */ }
    }
  }
}

// ---------------------------------------------------------------------------
// Skill wrapper functions (called by the SkillManager)
// ---------------------------------------------------------------------------

function skillFileCreatorExecute(jsonPayload: string, runtime?: Runtime): ExecutionResponse | string {
  return createFileFromPayload(jsonPayload, runtime);
}

/**
 * New entry point: create a file on a remote host over SSH. Mirrors
 * skillFileCreatorExecute but targets the configured remote server.
 */
function skillFileCreatorExecuteRemote(
  jsonPayload: string,
  runtime?: Runtime
): Promise<ExecutionResponse | string> {
  return createFileFromPayloadRemote(jsonPayload, runtime);
}

export async function execute(jsonPayload: string, runtime: Runtime): Promise<ExecutionResponse> {
  // Navigate the Runtime structure: the resolved working directory lives at
  // runtime.workingDir (kind, serverName, path, server).
  const workingDir = runtime?.workingDir;
  if (workingDir && workingDir.kind === 'remote') {
    return asSequentialResult(await skillFileCreatorExecuteRemote(jsonPayload, runtime));
  }
  return asSequentialResult(await skillFileCreatorExecute(jsonPayload, runtime));
}

export const ACTION_NAME = "create_file";