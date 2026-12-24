import { constants } from 'node:fs';
import { lstat, mkdir, open, readdir, realpath } from 'node:fs/promises';
import { dirname } from 'node:path';
import { limits, reject } from '../protocol.mjs';

const expectedAccount = Object.freeze({ email: 'private@example.invalid', principalType: null,
  principalId: null, teamId: null, organizationId: null });
const same = (left, right) => ['dev', 'ino', 'size', 'mtimeNs', 'ctimeNs', 'mode', 'uid', 'gid', 'nlink'].every((key) => left[key] === right[key]);

export async function readGuestConfig(filename) {
  const maximum = limits.configBytes;
  const before = await lstat(filename, { bigint: true });
  if (!before.isFile() || before.nlink !== 1n || before.uid !== BigInt(process.getuid())
    || before.size < 1n || before.size > BigInt(maximum) || await realpath(filename) !== filename) reject('configuration');
  const file = await open(filename, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let bytes;
  try {
    if (!same(before, await file.stat({ bigint: true }))) reject('configuration');
    bytes = Buffer.alloc(maximum + 1); let length = 0;
    while (length < bytes.length) {
      const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
      if (!bytesRead) break; length += bytesRead;
    }
    if (length > maximum || !same(before, await file.stat({ bigint: true })) || !same(before, await lstat(filename, { bigint: true }))) reject('configuration');
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
  } finally { bytes?.fill(0); await file.close(); }
}

export async function prepareFixture(config) {
  const project = await lstat(config.project);
  if (!project.isDirectory() || project.isSymbolicLink() || await realpath(config.project) !== config.project
    || (await readdir(config.project)).length !== 0 || await realpath(dirname(config.profile)) !== dirname(config.profile)) reject('configuration');
  await mkdir(config.profile, { mode: 0o700 });
}

export function acknowledgeAccount(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !['cached_token', 'grok.com', 'oidc'].includes(value.methodId)) reject('authentication');
  for (const [key, expected] of Object.entries(expectedAccount)) {
    if ((value[key] ?? null) !== expected) reject('authentication');
  }
  return value.methodId;
}
