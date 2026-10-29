import path from 'node:path';
import SftpClient from 'ssh2-sftp-client';
import type { SftpConfig } from '../config/config.js';
import { WorklogError } from '../utils/errors.js';

/** A file as it currently exists on the server. */
export interface RemoteFile {
  content: Buffer;
  /** Last modification time, epoch milliseconds. */
  modifyTime: number;
}

/** A plain file inside a server folder. */
export interface RemoteEntry {
  name: string;
  modifyTime: number;
}

/**
 * Read-only view of the server that mirrors the repository.
 * Repo-relative paths map 1:1 onto `remoteRoot`.
 */
export class RemoteMirror {
  private sftp = new SftpClient('worklog');

  constructor(private readonly config: SftpConfig) {}

  async connect(password: string): Promise<void> {
    const { host, port = 22, username, hostKey } = this.config;
    // Some servers only offer keyboard-interactive; answer every prompt with the password.
    this.sftp.on('keyboard-interactive', (_name, _instr, _lang, prompts: unknown[], finish) => {
      finish(prompts.map(() => password));
    });
    try {
      await this.sftp.connect({
        host,
        port,
        username,
        password,
        tryKeyboard: true,
        readyTimeout: 20000,
        hostVerifier: hostKey ? (key: Buffer) => key.toString('base64') === hostKey : undefined,
      });
    } catch (err) {
      const message = (err as Error).message;
      if (/verification failed/i.test(message)) {
        throw new WorklogError(
          `The server at ${host} did not present the expected host key.`,
          'If the server was rebuilt, update sftp.hostKey in worklog.config.json from FileZilla hostkeys.xml.',
        );
      }
      if (/authentication/i.test(message)) {
        throw new WorklogError(`Login failed for ${username}@${host}.`, 'Check the password and try again.');
      }
      throw new WorklogError(`Could not connect to ${host}: ${message}`);
    }
  }

  async end(): Promise<void> {
    await this.sftp.end().catch(() => undefined);
  }

  remotePath(relPath: string): string {
    return path.posix.join(this.config.remoteRoot, relPath);
  }

  /** The file on the server, or null if it is not there. */
  async read(relPath: string): Promise<RemoteFile | null> {
    const target = this.remotePath(relPath);
    if ((await this.sftp.exists(target)) !== '-') return null;
    const stats = await this.sftp.stat(target);
    const content = (await this.sftp.get(target)) as Buffer;
    return { content, modifyTime: stats.modifyTime };
  }

  /** Plain files directly inside a repo-relative folder (empty if the folder is missing). */
  async listFiles(relDir: string): Promise<RemoteEntry[]> {
    const target = this.remotePath(relDir);
    if ((await this.sftp.exists(target)) !== 'd') return [];
    const entries = await this.sftp.list(target);
    return entries
      .filter((e) => e.type === '-')
      .map((e) => ({ name: e.name, modifyTime: e.modifyTime }));
  }
}

/** Ask for a password on the terminal without echoing it. */
export async function promptPassword(question: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) {
    throw new WorklogError(
      'worklog verify needs a terminal to ask for the SFTP password.',
      'Run it from a PowerShell or VS Code terminal window.',
    );
  }
  process.stdout.write(question);
  stdin.setRawMode(true);
  stdin.setEncoding('utf8');
  stdin.resume();

  return new Promise((resolve, reject) => {
    let value = '';
    const finish = () => {
      stdin.off('data', onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stdout.write('\n');
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === '\r' || ch === '\n') {
          finish();
          resolve(value);
          return;
        }
        if (ch === '\u0003') {
          finish();
          reject(new WorklogError('Cancelled.'));
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          value = value.slice(0, -1);
          continue;
        }
        value += ch;
      }
    };
    stdin.on('data', onData);
  });
}
