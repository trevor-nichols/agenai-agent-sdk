// ------------------------------------------------------------------------------------------------
//                sandbox.ts - Isolated native Grok profiles and host-owned process evidence
// ------------------------------------------------------------------------------------------------

import { lstatSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ControlError } from '@agen-ai/provider-kit';
import { isGrokBuildSandboxProfile, type GrokBuildSandboxProfile } from '../../controlTypes.js';
import type { GrokBuildProcess } from '../../processContracts.js';
import type { GrokBuildControlRuntime } from './runtime.js';

export interface GrokBuildSandboxGrant {
  readonly profile: GrokBuildSandboxProfile;
  /** Check independently observed native confinement on the exact ACP process and its tools.
   * Called synchronously after initialize and again before input. A missing observation refuses the session. */
  readonly verify: (scope: Readonly<{
    pid: number;
    platform: 'darwin' | 'linux';
    profile: GrokBuildSandboxProfile;
    workingDirectory: string;
    phase: 'discovery' | 'trial';
  }>) => Readonly<{ process: boolean; tools: boolean }> | null;
}

export function captureSandbox(input: { readonly sandbox?: GrokBuildSandboxGrant }) {
  if (!('sandbox' in input)) return;
  const option = Object.getOwnPropertyDescriptor(input, 'sandbox');
  const grant = option?.value;
  const profile = grant && Object.getOwnPropertyDescriptor(grant, 'profile');
  const verify = grant && Object.getOwnPropertyDescriptor(grant, 'verify');
  if (!option?.enumerable || !grant || typeof grant !== 'object' || Reflect.ownKeys(grant).length !== 2
    || !profile?.enumerable || !isGrokBuildSandboxProfile(profile.value)
    || !verify?.enumerable || typeof verify.value !== 'function') throw new TypeError('Invalid Grok Build sandbox grant.');
  return Object.freeze<GrokBuildSandboxGrant>({ profile: profile.value, verify: verify.value });
}

/** Reject additional profile definitions and inherited Claude deny-rule files, including broken links. */
export function checkSandboxSources(cwd: string, home: string, grokHome: string, phase: 'discover' | 'open' = 'open') {
  const paths = new Set([join(grokHome, 'sandbox.toml'), join(home, '.grok', 'sandbox.toml')]);
  for (let dir = cwd; ; dir = dirname(dir)) {
    paths.add(join(dir, '.grok', 'sandbox.toml'));
    for (const name of ['settings.json', 'settings.local.json']) {
      paths.add(join(dir, '.claude', name));
      paths.add(join(home, '.claude', name));
    }
    if (dirname(dir) === dir) break;
  }
  try {
    if (![...paths].some(path => lstatSync(path, { throwIfNoEntry: false }))) return;
  } catch { /* Do not expose private paths. */ }
  throw new ControlError('denied', phase, 'sandboxProfile');
}

// A successful initialize is insufficient. Some profiles continue after reporting setup failures.
export function bindSandboxProcess(control: GrokBuildControlRuntime, child: GrokBuildProcess, disposed: () => boolean) {
  const grant = control.launch.sandbox;
  if (!grant) return;
  const stage = control.execution ? 'open' : 'discover';
  const platform = process.platform;
  if (platform !== 'darwin' && platform !== 'linux') throw new ControlError('unsupported', stage, 'sandboxProfile');
  const scope = Object.freeze({
    pid: child.pid, platform, profile: grant.profile, workingDirectory: control.workingDirectory,
    phase: control.execution ? 'trial' as const : 'discovery' as const,
  });
  const check = () => {
    try {
      // Discovery rechecks its sources after releasing the process. Never attest a reused PID.
      if (disposed()) {
        if (child.stderrBytes() === 0) return;
        throw new ControlError('incomplete', stage, 'sandboxProfile');
      }
      child.assertAlive();
      if (Number.isSafeInteger(scope.pid) && scope.pid > 0 && child.pid === scope.pid && child.stderrBytes() === 0) {
        const proof = grant.verify(scope);
        if (proof?.process === true && proof.tools === true) return;
      }
    } catch { /* Never propagate a host error into the portable receipt. */ }
    throw new ControlError('incomplete', stage, 'sandboxProfile');
  };
  check();
  control.guard(check);
}
