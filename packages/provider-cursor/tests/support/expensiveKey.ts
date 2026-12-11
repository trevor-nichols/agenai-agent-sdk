// ------------------------------------------------------------------------------------------------
//                expensiveKey.ts - An encrypted PKCS#8 key whose every passphrase attempt is slow
// ------------------------------------------------------------------------------------------------

import { createCipheriv, pbkdf2Sync, randomBytes, type KeyObject } from 'node:crypto';

const length = (size: number) => {
  if (size < 0x80) return Buffer.from([size]);
  const bytes: number[] = [];
  for (let rest = size; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};
const tlv = (tag: number, body: Buffer) => Buffer.concat([Buffer.from([tag]), length(body.length), body]);
const sequence = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
const octets = (bytes: Buffer) => tlv(0x04, bytes);
function integer(value: number) {
  const bytes: number[] = [];
  for (let rest = value; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  if (bytes.length === 0 || bytes[0]! & 0x80) bytes.unshift(0);
  return tlv(0x02, Buffer.from(bytes));
}
function oid(dotted: string) {
  const [first, second, ...rest] = dotted.split('.').map(Number) as [number, number, ...number[]];
  const bytes = [40 * first + second];
  for (const part of rest) {
    const chunk = [part & 0x7f];
    for (let value = part >> 7; value > 0; value >>= 7) chunk.unshift((value & 0x7f) | 0x80);
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
}

// PBES2 with PBKDF2-HMAC-SHA256 and AES-256-CBC, as `openssl pkcs8 -topk8 -v2 aes-256-cbc -iter`
// writes it, so each attempt costs `iterations` HMACs.
export function pbkdf2EncryptedKey(key: KeyObject, passphrase: string, iterations: number) {
  const salt = randomBytes(16);
  const iv = randomBytes(16);
  const cipher = createCipheriv('aes-256-cbc', pbkdf2Sync(passphrase, salt, iterations, 32, 'sha256'), iv);
  const encrypted = Buffer.concat([cipher.update(key.export({ type: 'pkcs8', format: 'der' })), cipher.final()]);
  const scheme = sequence(oid('1.2.840.113549.1.5.13'), sequence(
    sequence(oid('1.2.840.113549.1.5.12'), sequence(octets(salt), integer(iterations), sequence(oid('1.2.840.113549.2.9'), Buffer.from([5, 0])))),
    sequence(oid('2.16.840.1.101.3.4.1.42'), octets(iv)),
  ));
  const body = sequence(scheme, octets(encrypted)).toString('base64').match(/.{1,64}/gu)!.join('\n');
  return `-----BEGIN ENCRYPTED PRIVATE KEY-----\n${body}\n-----END ENCRYPTED PRIVATE KEY-----\n`;
}
