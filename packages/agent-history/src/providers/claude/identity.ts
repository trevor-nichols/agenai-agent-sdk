import { readFile } from 'node:fs/promises';
import { AgentHistoryError } from '../../lifecycle/errors.js';
import { installedPackageVersion } from '../version.js';

export interface ClaudeSdkInstallation {
  readonly entry: string;
  readonly version: string;
}

export async function inspectClaudeSdk(): Promise<ClaudeSdkInstallation> {
  try {
    const entry = import.meta.resolve('@anthropic-ai/claude-agent-sdk');
    return { entry, version: await installedPackageVersion(entry, '@anthropic-ai/claude-agent-sdk', readFile) };
  } catch {
    throw new AgentHistoryError('unsupported_scope', 'Install the optional Claude Agent SDK peer to open this history source.');
  }
}
