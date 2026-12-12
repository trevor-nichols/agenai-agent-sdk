// ------------------------------------------------------------------------------------------------
//                reportPeer.ts - A session over a scripted Claude Code that answers its report as the test scripts it
// ------------------------------------------------------------------------------------------------
// The real SDK drives a scripted peer whose replies (status, settings) the test schedules; the peer writes the test's script as
// it starts. What the application's stderr observer and diagnostics receive, and readiness's reasons, are what the tests read.

import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { TestContext } from 'node:test';

import { writeFiles } from './ambientTurns.js';
import { openRealPeer, until, type ScriptedClaudeCodePeerStep } from './realPeer.js';

export type Diagnostic = { reasonCode: string; outcome?: string };

/** A reply the peer holds until the provider writes a prompt, which no opening does. */
export const WITHHELD = (subtype: string): ScriptedClaudeCodePeerStep[] => [{ awaitUser: null }, { respond: subtype }];

/** A control reply to `request` (`recorded-<kind>-0`) answering `response`. */
export const reply = (request: string, response: unknown) => ({ type: 'control_response', response: { subtype: 'success', request_id: request, response } });

/**
 * A session over a scripted peer, opened in a repository's subfolder: its files (`files`, given the repository root), its script
 * written as it starts (`onStart`), and what the observer and diagnostics received. It stays open until `openUntil` holds of the
 * observed text, if given.
 */
export async function scripted(t: TestContext, peerScript: Parameters<typeof openRealPeer>[1], onStart: string,
  files: (root: string) => Record<string, unknown> = () => ({}), options: Parameters<typeof openRealPeer>[2] = {}, openUntil?: (text: string) => boolean) {
  const received: Buffer[] = [];
  const diagnostics: Diagnostic[] = [];
  const peer = await openRealPeer(t, peerScript, { limits: { credentialReadMs: 1_500 }, ...options,
    stderr: (chunk) => { received.push(Buffer.from(chunk)); }, onDiagnostic: (diagnostic) => { diagnostics.push(diagnostic as Diagnostic); } });
  await mkdir(join(peer.directory, 'project', '.git'), { recursive: true });
  await mkdir(join(peer.directory, 'project', 'app'), { recursive: true });
  const root = await realpath(join(peer.directory, 'project'));
  await writeFiles(peer.directory, files(root));
  const executable = join(peer.directory, 'claude');
  await writeFile(executable, (await readFile(executable, 'utf8')).replace('function session() {', `function session() { ${onStart}`));
  const text = () => Buffer.concat(received).toString('utf8');
  const opened = Promise.resolve(peer.session(undefined, join(root, 'app'))).then(async (open) => {
    if (openUntil) await until(() => openUntil(text()), 15_000);
    await open.close({ reason: 'shutdown' });
    return true;
  }, () => false);
  const reasons = async () => ((await peer.instance.checkReadiness()).diagnostics.data as { outputProtection?: { reasonCodes?: string[] } }).outputProtection?.reasonCodes;
  return { text, diagnostics, opened, reasons };
}
