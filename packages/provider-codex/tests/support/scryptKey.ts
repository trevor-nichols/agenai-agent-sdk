// ------------------------------------------------------------------------------------------------
//                scryptKey.ts - A private key encrypted as `openssl pkcs8 -topk8 -scrypt` writes it, built without OpenSSL's command - Dependencies: node:crypto
// ------------------------------------------------------------------------------------------------

import { createCipheriv, generateKeyPairSync, randomBytes, scryptSync } from 'node:crypto';

const PBES2 = '1.2.840.113549.1.5.13';
const SCRYPT = '1.3.6.1.4.1.11591.4.11';
const AES_256_CBC = '2.16.840.1.101.3.4.1.42';
/** OpenSSL's `-scrypt` defaults: N = 2^14, r = 8, p = 1, about 16 MiB and tens of milliseconds an attempt. */
const COST = 16_384;
const BLOCK = 8;

const length = (count: number) => {
  if (count < 0x80) return Buffer.from([count]);
  const bytes: number[] = [];
  for (let rest = count; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  return Buffer.from([0x80 | bytes.length, ...bytes]);
};
const tlv = (tag: number, body: Buffer) => Buffer.concat([Buffer.from([tag]), length(body.length), body]);
const sequence = (...items: Buffer[]) => tlv(0x30, Buffer.concat(items));
const octets = (bytes: Buffer) => tlv(0x04, bytes);
const integer = (value: number) => {
  const bytes: number[] = [];
  for (let rest = value; rest > 0; rest = Math.floor(rest / 256)) bytes.unshift(rest % 256);
  if (bytes.length === 0 || bytes[0]! >= 0x80) bytes.unshift(0);
  return tlv(0x02, Buffer.from(bytes));
};
const oid = (dotted: string) => {
  const [first, second, ...rest] = dotted.split('.').map(Number);
  const bytes = [40 * first! + second!];
  for (const arc of rest) {
    const chunk = [arc & 0x7f];
    for (let high = arc >>> 7; high > 0; high >>>= 7) chunk.unshift(0x80 | (high & 0x7f));
    bytes.push(...chunk);
  }
  return tlv(0x06, Buffer.from(bytes));
};

/**
 * A fresh EC key as unencrypted PKCS#8 and SEC1, and the same key encrypted under `passphrase` with scrypt at
 * parallelism `parallelism`: each attempt costs about that many default ones.
 */
export function scryptEncryptedKey(passphrase: string, parallelism = 1): Readonly<{ encrypted: string; decrypted: string; sec1: string }> {
  const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' }).privateKey;
  const plain = key.export({ format: 'der', type: 'pkcs8' });
  const salt = randomBytes(16);
  const iv = randomBytes(16);
  const derived = scryptSync(passphrase, salt, 32, { N: COST, r: BLOCK, p: parallelism, maxmem: 256 * 1024 * 1024 });
  const cipher = createCipheriv('aes-256-cbc', derived, iv);
  const data = Buffer.concat([cipher.update(plain), cipher.final()]);
  const der = sequence(
    sequence(oid(PBES2), sequence(
      sequence(oid(SCRYPT), sequence(octets(salt), integer(COST), integer(BLOCK), integer(parallelism), integer(32))),
      sequence(oid(AES_256_CBC), octets(iv)),
    )),
    octets(data),
  );
  const body = der.toString('base64').match(/.{1,64}/gu)!.join('\n');
  return {
    encrypted: `-----BEGIN ENCRYPTED PRIVATE KEY-----\n${body}\n-----END ENCRYPTED PRIVATE KEY-----`,
    decrypted: String(key.export({ format: 'pem', type: 'pkcs8' })).trim(),
    sec1: String(key.export({ format: 'pem', type: 'sec1' })).trim(),
  };
}
