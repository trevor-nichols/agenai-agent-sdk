// ------------------------------------------------------------------------------------------------
//                signInVariables.ts - The sign-in variables OpenCode's binary and documentation name - Node test support
// ------------------------------------------------------------------------------------------------

import { existsSync, readFileSync, realpathSync } from 'node:fs';

import { assertOpenCodeGuarded } from './openCodeGuard.js';

/** What `signInVariables.json` records for one OpenCode release. */
export interface SignInEvidence {
  readonly opencode: string;
  readonly providers: Readonly<{ source: string; names: Readonly<Record<string, readonly string[]>> }>;
  readonly documentation: Readonly<{ source: string; names: readonly string[] }>;
  readonly integrationCatalog: Readonly<{ source: string; names: readonly string[] }>;
}

export const SIGN_IN_EVIDENCE = JSON.parse(readFileSync(new URL('./signInVariables.json', import.meta.url), 'utf8')) as SignInEvidence;

const MARKER = Buffer.from('logger?.debug("@aws-sdk/credential-provider-');
const PROVIDER = /^([a-z-]+ - [^"]{1,80})"/u;
/** How far before a provider function its constants are declared (`var A="AWS_...",B=...,fromX=(e)=>{...debug(...)`). */
const DECLARATION_WINDOW = 2_048;

/**
 * Each AWS credential provider OpenCode's binary bundles for Amazon Bedrock, by its own debug label, with the variable
 * names declared in the statement that defines it: the variables it reads (`process.env[A]`).
 */
export function credentialProviderVariables(binary: Buffer): Readonly<Record<string, readonly string[]>> {
  const providers: Record<string, string[]> = {};
  for (let at = binary.indexOf(MARKER); at >= 0; at = binary.indexOf(MARKER, at + 1)) {
    const label = PROVIDER.exec(binary.subarray(at + MARKER.length, at + MARKER.length + 96).toString('latin1'))?.[1];
    if (!label) continue;
    const window = binary.subarray(Math.max(0, at - DECLARATION_WINDOW), at).toString('latin1');
    const declaration = window.slice(window.lastIndexOf('var '));
    const names = [...declaration.matchAll(/"([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+)"/gu)].map((match) => match[1]!);
    providers[label] = [...new Set([...(providers[label] ?? []), ...names])].sort();
  }
  return Object.fromEntries(Object.entries(providers).sort(([a], [b]) => a.localeCompare(b)));
}

/**
 * The installed OpenCode, named by `AGEN_AI_OPENCODE_BINARY`; undefined without it. Tests never reach the real home, so
 * OpenCode's installer location there is not looked up: point the variable at a copy outside it. Only a process under
 * the home guard is handed it.
 */
export function installedOpenCode(): string | undefined {
  const path = process.env.AGEN_AI_OPENCODE_BINARY;
  if (path === undefined || !existsSync(path)) return undefined;
  assertOpenCodeGuarded('A test of the installed OpenCode (AGEN_AI_OPENCODE_BINARY)');
  return realpathSync(path);
}
