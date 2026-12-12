import { readFile } from 'node:fs/promises';
import { AgentHistoryError } from '../../lifecycle/errors.js';
import { installedPackageVersion } from '../version.js';

export interface CursorSdkInstallation {
  readonly entry: string;
  readonly sqliteEntry?: string;
  readonly version: string;
}

export async function inspectCursorSdk(): Promise<CursorSdkInstallation> {
  try {
    const [major, minor] = process.versions.node.split('.').map(Number);
    if (major === undefined || minor === undefined || major < 22 || (major === 22 && minor < 13)) throw new Error('Unsupported Node');
    const entry = import.meta.resolve('@cursor/sdk');
    const version = await installedPackageVersion(entry, '@cursor/sdk', readFile);
    let sqliteEntry: string | undefined;
    try { sqliteEntry = import.meta.resolve('@cursor/sdk/sqlite'); } catch { sqliteEntry = undefined; }
    return { entry, version, ...(sqliteEntry === undefined ? {} : { sqliteEntry }) };
  } catch {
    throw new AgentHistoryError('unsupported_scope', 'Cursor local history requires the optional @cursor/sdk peer and Node >=22.13.');
  }
}
