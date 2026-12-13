// ------------------------------------------------------------------------------------------------
//                scryptKey.ts - A throwaway EC key encrypted as PKCS#8 with scrypt (PBES2), as `openssl pkcs8 -topk8 -scrypt` writes it - Node test support
// ------------------------------------------------------------------------------------------------

import { createCipheriv, generateKeyPairSync, randomBytes, scryptSync } from 'node:crypto';

const length = (n: number) => (n < 0x80 ? Buffer.from([n]) : n < 0x100 ? Buffer.from([0x81, n]) : Buffer.from([0x82, n >> 8, n & 0xff]));
const tlv = (tag: number, ...parts: Buffer[]) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), length(body.length), body]);
};
const sequence = (...parts: Buffer[]) => tlv(0x30, ...parts);
const octets = (bytes: Buffer) => tlv(0x04, bytes);
function integer(value: number): Buffer {
  let bytes = Buffer.from(value.toString(16).padStart(value.toString(16).length + (value.toString(16).length % 2), '0'), 'hex');
  if (bytes[0]! & 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return tlv(0x02, bytes);
}
function oid(dotted: string): Buffer {
  const [first, second, ...rest] = dotted.split('.').map(Number);
  const bytes = [40 * first! + second!];
  for (const arc of rest) {
    const encoded = [arc & 0x7f];
    for (let remaining = arc >> 7; remaining > 0; remaining >>= 7) encoded.unshift((remaining & 0x7f) | 0x80);
    bytes.push(...encoded);
  }
  return tlv(0x06, Buffer.from(bytes));
}

/** The encrypted key's PEM, and the decrypted key as a tool given the passphrase prints it (PKCS#8 and SEC1). */
export function scryptEncryptedKey(passphrase: string, cost = 16_384): Readonly<{ pem: string; pkcs8: string; sec1: string }> {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const [salt, iv] = [randomBytes(16), randomBytes(16)];
  const key = scryptSync(passphrase, salt, 32, { N: cost, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  const cipher = createCipheriv('aes-256-cbc', key, iv);
  const encrypted = Buffer.concat([cipher.update(privateKey.export({ type: 'pkcs8', format: 'der' })), cipher.final()]);
  const kdf = sequence(oid('1.3.6.1.4.1.11591.4.11'), sequence(octets(salt), integer(cost), integer(8), integer(1), integer(32)));
  const scheme = sequence(oid('2.16.840.1.101.3.4.1.42'), octets(iv));
  const info = sequence(sequence(oid('1.2.840.113549.1.5.13'), sequence(kdf, scheme)), octets(encrypted));
  const pem = `-----BEGIN ENCRYPTED PRIVATE KEY-----\n${info.toString('base64').match(/.{1,64}/gu)!.join('\n')}\n-----END ENCRYPTED PRIVATE KEY-----`;
  return { pem, pkcs8: String(privateKey.export({ type: 'pkcs8', format: 'pem' })).trim(), sec1: String(privateKey.export({ type: 'sec1', format: 'pem' })).trim() };
}

/**
 * An encrypted PKCS#8 block whose derivation never ends in practice: PBES2 with PBKDF2 at 2^31 - 1 iterations, its
 * ciphertext random (OpenSSL derives the key for any passphrase before it can tell it is wrong).
 */
export function endlessEncryptedKey(): string {
  const kdf = sequence(oid('1.2.840.113549.1.5.12'), sequence(octets(randomBytes(16)), integer(0x7fffffff), sequence(oid('1.2.840.113549.2.9'), tlv(0x05))));
  const scheme = sequence(oid('2.16.840.1.101.3.4.1.42'), octets(randomBytes(16)));
  const info = sequence(sequence(oid('1.2.840.113549.1.5.13'), sequence(kdf, scheme)), octets(randomBytes(144)));
  return `-----BEGIN ENCRYPTED PRIVATE KEY-----\n${info.toString('base64').match(/.{1,64}/gu)!.join('\n')}\n-----END ENCRYPTED PRIVATE KEY-----`;
}
