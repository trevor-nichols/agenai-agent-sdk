// ------------------------------------------------------------------------------------------------
//                declaredForms.ts - Every form of a declared secret a tool or shell can print
// ------------------------------------------------------------------------------------------------

import { createPrivateKey, type KeyExportOptions, type KeyObject } from 'node:crypto';

const pemBlock = /-----BEGIN ([A-Z0-9 ]+)-----\r?\n([\s\S]*?)\r?\n-----END \1-----(?:\r\n|[\r\n])?/gu;

// A blank form would match everywhere, so it is never protected.
function add(forms: Set<string>, found: readonly string[]) {
  for (const form of found) if (form.trim()) forms.add(form);
}

// Each encoding a tool such as `openssl pkey` prints a private key in, with and without armor.
function keyForms(key: KeyObject) {
  const forms = new Set<string>();
  const types: KeyExportOptions<'pem'>['type'][] = ['pkcs8',
    ...(key.asymmetricKeyType === 'rsa' ? ['pkcs1' as const] : []), ...(key.asymmetricKeyType === 'ec' ? ['sec1' as const] : [])];
  for (const type of types) {
    const exported = String(key.export({ type, format: 'pem' }));
    const [, , body] = [...exported.matchAll(pemBlock)][0] ?? [];
    add(forms, [exported, body?.trim() ?? '']);
  }
  return [...forms];
}

export interface DeclaredSecret {
  readonly forms: readonly string[];
  // Private-key blocks that open only with a passphrase.
  readonly locked: readonly string[];
}

// A declared value is protected as given, each PEM block in it on its own with and without its
// armor lines, and each private key in every encoding a tool prints it in.
export function declaredSecret(value: unknown): DeclaredSecret {
  if (typeof value !== 'string' || !value.trim()) return { forms: [], locked: [] };
  const forms = new Set([value]);
  const locked: string[] = [];
  for (const [block, label, body] of value.matchAll(pemBlock)) {
    add(forms, [block, body!.trim()]);
    if (!label!.endsWith('PRIVATE KEY')) continue;
    try { add(forms, keyForms(createPrivateKey(block))); } catch { locked.push(block); }
  }
  return { forms: [...forms], locked };
}

// The decrypted forms `openssl pkey -passin` and its siblings print, from the PKCS#8 PEM a
// passphrase attempt opened.
export function openedKeyForms(pkcs8: string): readonly string[] {
  try { return [pkcs8, ...keyForms(createPrivateKey(pkcs8))]; } catch { return [pkcs8]; }
}
