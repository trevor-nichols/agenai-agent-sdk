// ------------------------------------------------------------------------------------------------
//                scryptKey.ts - A throwaway private key encrypted as `openssl pkcs8 -topk8 -scrypt` writes it
// ------------------------------------------------------------------------------------------------
// PKCS#8 EncryptedPrivateKeyInfo with PBES2: scrypt key derivation (RFC 7914, N 16384, r 8, p 1, the
// OpenSSL defaults) and AES-256-CBC. Node exports only PBKDF2-encrypted PKCS#8, so the DER is written
// here; each attempt to open it costs a full scrypt derivation, tens of milliseconds.

import { createCipheriv, generateKeyPairSync, randomBytes, scryptSync, type KeyObject } from 'node:crypto';

const length = (size: number) => (size < 0x80 ? Buffer.from([size])
  : Buffer.from([0x80 | Math.ceil(size.toString(16).length / 2), ...Buffer.from(size.toString(16).padStart(Math.ceil(size.toString(16).length / 2) * 2, '0'), 'hex')]));
const tlv = (tag: number, content: Buffer) => Buffer.concat([Buffer.from([tag]), length(content.length), content]);
const sequence = (...parts: Buffer[]) => tlv(0x30, Buffer.concat(parts));
const octets = (bytes: Buffer) => tlv(0x04, bytes);
const integer = (value: number) => {
  const hex = value.toString(16).padStart(value.toString(16).length % 2 === 0 ? value.toString(16).length : value.toString(16).length + 1, '0');
  const bytes = Buffer.from(hex, 'hex');
  return tlv(0x02, bytes[0]! & 0x80 ? Buffer.concat([Buffer.from([0]), bytes]) : bytes);
};
const oid = (dotted: string) => {
  const [first, second, ...rest] = dotted.split('.').map(Number);
  const arcs = rest.flatMap((arc) => {
    const out = [arc & 0x7f];
    for (let value = arc >> 7; value > 0; value >>= 7) out.unshift((value & 0x7f) | 0x80);
    return out;
  });
  return tlv(0x06, Buffer.from([first! * 40 + second!, ...arcs]));
};

const PBES2 = '1.2.840.113549.1.5.13';
const SCRYPT = '1.3.6.1.4.1.11591.4.11';
const AES_256_CBC = '2.16.840.1.101.3.4.1.42';

/** `key` as an scrypt-encrypted PKCS#8 PEM block opened by `passphrase`, its cost `N` the OpenSSL default unless given. */
export function scryptEncrypted(key: KeyObject, passphrase: string, N = 16_384): string {
  const salt = randomBytes(16);
  const iv = randomBytes(16);
  const [r, p] = [8, 1];
  const derived = scryptSync(passphrase, salt, 32, { N, r, p, maxmem: 64 * 1_048_576 });
  const cipher = createCipheriv('aes-256-cbc', derived, iv);
  const encrypted = Buffer.concat([cipher.update(key.export({ type: 'pkcs8', format: 'der' })), cipher.final()]);
  const algorithm = sequence(oid(PBES2), sequence(
    sequence(oid(SCRYPT), sequence(octets(salt), integer(N), integer(r), integer(p), integer(32))),
    sequence(oid(AES_256_CBC), octets(iv)),
  ));
  const body = sequence(algorithm, octets(encrypted)).toString('base64').match(/.{1,64}/gu)!.join('\n');
  return `-----BEGIN ENCRYPTED PRIVATE KEY-----\n${body}\n-----END ENCRYPTED PRIVATE KEY-----\n`;
}

/** A throwaway RSA key, scrypt-encrypted, with the forms a tool prints once it is opened. */
export function scryptKey(passphrase: string, N?: number) {
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  return { encrypted: scryptEncrypted(privateKey, passphrase, N), pkcs8: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    pkcs1: privateKey.export({ type: 'pkcs1', format: 'pem' }).toString() };
}
