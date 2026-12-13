// ------------------------------------------------------------------------------------------------
//                credentialForms.ts - What a learned value gives the credential set: itself, or a PEM file's private keys (item 6) - Dependencies: node:crypto
// ------------------------------------------------------------------------------------------------

import { createPrivateKey, type KeyExportOptions, type KeyObject } from 'node:crypto';

import type { OpenCodeCredentialSpelling } from './credentialNames.js';

/** A PEM block of any label, its headers included. */
const PEM_BLOCK = /-----BEGIN ([A-Z0-9 ]+)-----[\s\S]*?-----END \1-----/gu;
/** A private key's label: `PRIVATE KEY`, `RSA PRIVATE KEY`, `ENCRYPTED PRIVATE KEY`, `OPENSSH PRIVATE KEY`, `PGP PRIVATE KEY BLOCK`. */
const PRIVATE_KEY_LABEL = /PRIVATE KEY(?: BLOCK)?$/u;

/** A private key as a tool converting it prints it: PKCS#8, and PKCS#1 or SEC1 for an RSA or EC key; none for one Node cannot read unaided. */
function derivedKeyForms(read: () => KeyObject): readonly string[] {
  try {
    const key = read();
    const types: KeyExportOptions<'pem'>['type'][] = ['pkcs8', ...key.asymmetricKeyType === 'rsa' ? ['pkcs1' as const]
      : key.asymmetricKeyType === 'ec' ? ['sec1' as const] : []];
    return types.map((type) => String(key.export({ type, format: 'pem' })));
  } catch {
    return [];
  }
}

/** A private key stored as base64 PKCS#8 DER (a Claude Code device key), as a tool decoding it prints it. */
export const openCodeDerKeyForms = (base64: string): readonly string[] =>
  derivedKeyForms(() => createPrivateKey({ key: Buffer.from(base64, 'base64'), format: 'der', type: 'pkcs8' }));

/** Keep the worker's complete export and any alternate private-key format. */
export function openCodeExportedKeyForms(value: string): readonly string[] {
  return [...new Set([value, ...derivedKeyForms(() => createPrivateKey(value))])];
}

/**
 * What a value gives the set: a PEM file only each private-key block with its derived forms, since
 * its certificate and public-key blocks are public and never learned, so a certificate printed alone stays visible; any
 * other value itself. A JSON store's escaped key keeps its PEM markers, so its written form gives its block.
 * An encrypted block gives its derived forms only once a passphrase opens it, off the event loop (`keyOpening.ts`).
 */
export function openCodeCredentialForms(value: string): readonly string[] {
  const blocks = [...value.matchAll(PEM_BLOCK)];
  if (blocks.length === 0) return [value];
  return blocks.filter(([, label]) => PRIVATE_KEY_LABEL.test(label!))
    .flatMap(([block]) => [block, ...derivedKeyForms(() => createPrivateKey(block))]);
}

/** The private-key blocks in `value` that only a passphrase opens: PKCS#8's `ENCRYPTED PRIVATE KEY`, or a traditional key's `Proc-Type: 4,ENCRYPTED`. */
export const openCodeEncryptedKeyBlocks = (value: string): readonly string[] => [...value.matchAll(PEM_BLOCK)]
  .filter(([block, label]) => label === 'ENCRYPTED PRIVATE KEY' || (PRIVATE_KEY_LABEL.test(label!) && /^Proc-Type: 4,ENCRYPTED$/mu.test(block)))
  .map(([block]) => block);

/** `value` as JSON writes it inside a string (a PEM's line breaks as `\n`), or `value` itself when JSON escapes nothing in it. */
export const openCodeJsonEscaped = (value: string): string => JSON.stringify(value).slice(1, -1);

/** A range of an entry and the same range as its source writes it. */
export function openCodeSliceSpelling(spelling: OpenCodeCredentialSpelling, start: number, end: number): OpenCodeCredentialSpelling {
  const { text, offsets } = spelling;
  const first = offsets[start]!;
  return { ...spelling, text: text.slice(first, offsets[end]), offsets: offsets.slice(start, end + 1).map((offset) => offset - first) };
}
