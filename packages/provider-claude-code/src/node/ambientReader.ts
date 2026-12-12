// ------------------------------------------------------------------------------------------------
//                ambientReader.ts - What every ambient credential reader shares: Claude's environment, as Claude parses it
// ------------------------------------------------------------------------------------------------
// The ambient stores are the credential files and services Claude Code and its bundled cloud libraries
// find on their own (tests/support/releases/2.1.328/ambient-stores.json). A reader runs against the
// environment and working directory Claude runs with, reads files and lists directories through the
// provider's bounded reads, and reports what it cannot follow as untraced. Every entry a store holds is
// learned at the literal rule's 8-character floor, whichever one Claude would select (D59). Claude's
// typed environment reads a flag as one of `1`, `true`, `yes` or `on` (trimmed, any case) and a text
// variable trimmed, blank as unset; the bundled libraries read `process.env` as it is.

import { createPrivateKey } from 'node:crypto';
import { userInfo } from 'node:os';
import { isAbsolute, sep } from 'node:path';

import { credentialFieldSpelling, parseCredentialJson, sliceCredentialSpelling, type CredentialSpelling } from './credentialSpellings.js';
import {
  type ClaudeCodeLearnedValue, claudeCodeDeclaredValue, claudeCodeJsonCredentialForms, claudeCodeLearnedForms, claudeCodeOpaqueSecrets, type CredentialOpaqueSource,
} from './credentialVariables.js';

export interface ClaudeCodeAmbientReader {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  /** A file's text; undefined when it is absent or (reported untraced) unreadable. */
  readonly read: (path: string) => Promise<string | undefined>;
  /** A directory's entry names; none when it is absent, and (reported untraced) when it cannot be listed whole. */
  readonly list: (directory: string) => Promise<readonly string[]>;
  readonly onUntraced: (site: string) => void;
  /** An encrypted private key and the passphrases that may open it, opened later in the background (keyUnlocking.ts). */
  readonly locked?: ClaudeCodeLockedKey;
  /** Claude's secure storage as this read found it, by path (configurationReads.ts). */
  readonly stores?: Map<string, unknown>;
  /** The account's home, which `os.homedir()` gives without HOME (`os.userInfo()`'s when absent). */
  readonly accountHome?: string;
}

/** Hands an encrypted private key block, and the protected values that may open it, to the background unlocker. */
export type ClaudeCodeLockedKey = (block: string, passphrases: readonly string[]) => void;

/** Each string in a store's credential field (including a map containing credentials). */
export const ambientSecrets = (source: CredentialOpaqueSource, ...values: readonly unknown[]): ClaudeCodeLearnedValue[] =>
  [...new Set(values.flatMap((value) => claudeCodeOpaqueSecrets(source, value)))];

export type AmbientJson = Readonly<Record<string, unknown>>;

/** The text a consumer converts a non-string field to before sending it; undefined when it rejects or ignores the value. */
export type AmbientConversion = (value: unknown) => string | undefined;

/** JavaScript's string conversion of a JSON value, as a template, `URLSearchParams`, `Headers` and `URL` apply it. */
export function jsString(value: unknown): string | undefined {
  try {
    return String(value);
  } catch {
    // An object without a callable toString or valueOf throws in the native conversion too, so nothing is sent.
    return undefined;
  }
}

/**
 * A JSON field as its consumer sends it: a string as written, another value as `convert` turns it into text. Either keeps the field's
 * spelling in the file (a number's literal, a one-element array's element) and the JSON spelling of the text.
 */
export const ambientJsonSecrets = (source: CredentialOpaqueSource, owner: object | undefined, key: string, convert?: AmbientConversion)
  : readonly ClaudeCodeLearnedValue[] => {
  const value: unknown = owner && Object.getOwnPropertyDescriptor(owner, key)?.value;
  if (typeof value === 'string' || !convert) return claudeCodeOpaqueSecrets(source, value, credentialFieldSpelling(owner, key));
  return claudeCodeJsonCredentialForms(claudeCodeOpaqueSecrets(source, convert(value)), credentialFieldSpelling(owner, key));
};

export const ambientRecord = (value: unknown): AmbientJson | undefined =>
  (value && typeof value === 'object' && !Array.isArray(value) ? value as AmbientJson : undefined);

/** A JSON file's object; undefined when it is absent, and (reported untraced) when it does not parse. */
export async function ambientJson(reader: ClaudeCodeAmbientReader, path: string): Promise<AmbientJson | undefined> {
  const text = await reader.read(path);
  if (text === undefined) return undefined;
  try {
    return ambientRecord(parseCredentialJson(text));
  } catch {
    reader.onUntraced('ambient:unparsed');
    return undefined;
  }
}

/** Every `.json` entry of each cache directory, parsed. */
export async function ambientEntries(reader: ClaudeCodeAmbientReader, directories: readonly string[]): Promise<AmbientJson[]> {
  const entries = await Promise.all(directories.map(async (directory) => {
    const names = (await reader.list(directory)).filter((name) => name.endsWith('.json'));
    return Promise.all(names.map((name) => ambientJson(reader, `${directory}${sep}${name}`)));
  }));
  return entries.flat().filter((entry): entry is AmbientJson => entry !== undefined);
}

const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/gu;
const PEM_BLOCK = /-----BEGIN [A-Z0-9 ]+-----/u;

/** Each private key block in a file's text; a certificate beside one is public. */
export const ambientPrivateKeys = (text: string | undefined): string[] => [...text?.matchAll(PRIVATE_KEY) ?? []].map((match) => match[0]);

/**
 * An unencrypted key block as the TLS layer or a library re-encodes it: its PKCS#8 PEM, and its PKCS#1 or SEC1 PEM as `openssl rsa` and
 * `openssl ec` print it. None for an encrypted block: only a passphrase opens it, and that is tried in the background (keyUnlocking.ts).
 */
const exported = (block: string): string[] => {
  try {
    const key = createPrivateKey({ key: block, format: 'pem' });
    const legacy = key.asymmetricKeyType === 'rsa' ? 'pkcs1' : key.asymmetricKeyType === 'ec' ? 'sec1' : undefined;
    return [key.export({ type: 'pkcs8', format: 'pem' }).toString(), ...(legacy ? [key.export({ type: legacy, format: 'pem' }).toString()] : [])];
  } catch {
    return [];
  }
};

const ANY_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/gu;

/** A key block's re-encodings as it stands; an encrypted one goes to `locked`, with what may open it. */
const forms = (block: string, passphrases: readonly string[], locked: ClaudeCodeLockedKey | undefined): string[] => {
  const plain = exported(block);
  if (plain.length === 0 && passphrases.length > 0) locked?.(block, passphrases);
  return plain;
};

/**
 * A value the application declares secret: whole at any length, and in every form a tool derives from it, each PEM block in it and each
 * private key block's PKCS#8 and PKCS#1 or SEC1 re-encodings; an encrypted block's are those of the key one of `passphrases` (values the
 * provider also protects) opens, as `openssl pkey -passin` prints it, learned once the background unlocker opens it. Nothing of it is
 * judged public.
 */
export const claudeCodeDeclaredSecrets = (value: string, passphrases: readonly string[] = [], locked?: ClaudeCodeLockedKey)
  : ClaudeCodeLearnedValue[] => [...new Set(claudeCodeLearnedForms([claudeCodeDeclaredValue('option.extraSecretValues', value)], () => [
    ...[...value.matchAll(ANY_BLOCK)].map((match) => match[0]), ...ambientPrivateKeys(value).flatMap((block) => forms(block, passphrases, locked))]))];

/**
 * A PEM-bearing store as its readers take it: each private key block in it, and the PKCS#8 form each block is re-encoded to and its
 * PKCS#1 or SEC1 form, as `openssl rsa` or `openssl ec` prints the file. Bun's TLS layer decrypts an encrypted block with its
 * `passphrase`: that block goes to `locked`, opened in the background. Certificates, public keys and the text around the blocks (PKCS#12
 * bag attributes) are public, so they are never learned; a text holding no PEM block at all is learned whole.
 */
export const ambientKeyFile = (source: CredentialOpaqueSource, text: string | undefined, passphrase?: string, locked?: ClaudeCodeLockedKey, written?: CredentialSpelling): ClaudeCodeLearnedValue[] => {
  if (text !== undefined && !PEM_BLOCK.test(text)) return [...claudeCodeOpaqueSecrets(source, text, written)];
  const blocks = [...text?.matchAll(PRIVATE_KEY) ?? []];
  const single = blocks.length === 1 ? blocks[0] : undefined;
  const selected = text !== undefined && single && text.trim() === single[0] ? [{ 0: text, index: 0 }] : blocks;
  return [...new Set([
    ...selected.flatMap(({ 0: block, index }) => claudeCodeOpaqueSecrets(source, block,
      written && sliceCredentialSpelling(written, index, index + block.length))),
    ...ambientSecrets(source, ...blocks.flatMap(([block]) => forms(block!, passphrase ? [passphrase] : [], locked))),
  ])];
};

/** Where a library's relative path lands: Claude's working directory, which the provider gives it. */
export const ambientPath = (reader: ClaudeCodeAmbientReader, path: string) => (isAbsolute(path) ? path : `${reader.cwd}${sep}${path}`);

/** The account's home from the password database, which `os.homedir()` falls back to without `HOME`. */
export const ambientAccountHome = (): string | undefined => {
  try { return userInfo().homedir; } catch { return undefined; }
};

/** `os.homedir()` in Claude's process. */
export const ambientHome = (env: ClaudeCodeAmbientReader['env'], accountHome?: string) => env.HOME || (accountHome ?? ambientAccountHome());

export const CLAUDE_CODE_FLAG_VALUES = Object.freeze(['1', 'true', 'yes', 'on']);

/** A flag in Claude's typed environment. */
export const ambientFlag = (value: string | undefined) => value !== undefined && CLAUDE_CODE_FLAG_VALUES.includes(value.trim().toLowerCase());

/** A text variable in Claude's typed environment. */
export const ambientText = (value: string | undefined) => value?.trim() || undefined;
