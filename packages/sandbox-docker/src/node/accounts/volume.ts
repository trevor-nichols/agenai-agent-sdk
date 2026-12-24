// ------------------------------------------------------------------------------------------------
//                volume.ts - Account volume identity and short-lived layout helper ownership
// ------------------------------------------------------------------------------------------------

import { SandboxStateError } from '@agen-ai/sandbox';
import { z } from 'zod/v4';
import { DOCKER_ENVIRONMENT } from '../../policy/container.js';
import { empty } from '../../policy/hostIsolation.js';
import { DOCKER_API } from '../../policy/config.js';
import type { DockerSandboxConfig } from '../../policy/config.js';
import { verifyDaemon, verifyImage } from '../../policy/preflight.js';
import { digest } from '../../recovery/identity.js';
import type { DockerApi } from '../../resources/api.js';
import { containerSchema } from '../../resources/inspect.js';
import { containerCreatedSchema } from '../../resources/responses.js';
import { verifyVolumeCheck, volumeCheckPolicy } from './volumePolicy.js';
import type { VolumeCheckMode } from './volumePolicy.js';

export interface AccountVolume {
  readonly api: DockerApi;
  readonly config: DockerSandboxConfig;
  readonly engine: string;
  readonly name: string;
  readonly binding: string;
}

const labels = (v: AccountVolume) => ({ 'ai.agen.account.binding': v.binding });
const path = (v: AccountVolume) => `${DOCKER_API}/volumes/${encodeURIComponent(v.name)}`;
const volumeSchema = z.object({
  Name: z.string(), Driver: z.literal('local'), Scope: z.literal('local'), Options: z.strictObject({}).nullable(),
  CreatedAt: z.string().min(1), Mountpoint: z.string().startsWith('/').min(2),
  Labels: z.strictObject({ 'ai.agen.account.binding': z.string() }),
});
const waitedSchema = z.object({ StatusCode: z.number().int(), Error: z.null().optional() });

async function inspect<T>(api: DockerApi, target: string, schema: z.ZodType<T>): Promise<T | undefined> {
  const response = await api.request('GET', target, { statuses: [200, 404] });
  if (response.statusCode === 404) return undefined;
  let value: unknown;
  try { value = JSON.parse(Buffer.from(response.body).toString('utf8')); }
  catch { throw new SandboxStateError('Docker account inspection returned invalid JSON.'); }
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new SandboxStateError('Docker account inspection returned an invalid resource.');
  return parsed.data;
}

async function readVolume(v: AccountVolume) {
  if (v.config.profile !== 'linux-x64' || await verifyDaemon(v.api, v.config) !== v.engine) {
    throw new SandboxStateError('Docker account storage requires its original local Linux daemon.');
  }
  const volume = await inspect(v.api, path(v), volumeSchema);
  if (!volume) return undefined;
  if (volume.Name !== v.name || volume.Labels['ai.agen.account.binding'] !== v.binding) {
    throw new SandboxStateError('Docker account volume ownership mismatch.');
  }
  return { fingerprint: digest(volume), mountpoint: volume.Mountpoint };
}

export async function inspectVolume(v: AccountVolume): Promise<string | undefined> {
  return (await readVolume(v))?.fingerprint;
}

export async function verifyVolume(v: AccountVolume, fingerprint: string): Promise<string> {
  const current = await readVolume(v);
  if (!current || current.fingerprint !== fingerprint) throw new SandboxStateError('The original Docker account volume is unavailable.');
  return current.mountpoint;
}

export async function verifyAccountImage(v: AccountVolume): Promise<void> {
  const image = await verifyImage(v.api, v.config);
  if (!empty(image.ExposedPorts) || Object.keys(image.Labels ?? {}).some((key) => key.startsWith('ai.agen.'))
    || image.Env?.some((setting) => !DOCKER_ENVIRONMENT.includes(setting))) {
    throw new SandboxStateError('Docker account helpers need a compatible image environment, labels and ports.');
  }
}

export async function createVolume(v: AccountVolume, prepare?: () => Promise<void>): Promise<string> {
  if (await inspectVolume(v)) throw new SandboxStateError('Docker account volume already exists.');
  await prepare?.();
  const created = await v.api.json('POST', `${DOCKER_API}/volumes/create`, z.object({ Name: z.string() }), {
    statuses: [201], body: { Name: v.name, Driver: 'local', Labels: labels(v) },
  });
  if (created.Name !== v.name) throw new SandboxStateError('Docker returned a different account volume name.');
  const fingerprint = await inspectVolume(v);
  if (!fingerprint) throw new SandboxStateError('Docker did not confirm account volume creation.');
  return fingerprint;
}

export async function assertNoAttachments(v: AccountVolume, fingerprint: string): Promise<void> {
  await verifyVolume(v, fingerprint);
  const filters = encodeURIComponent(JSON.stringify({ volume: [v.name] }));
  const attached = await v.api.json('GET', `${DOCKER_API}/containers/json?all=true&filters=${filters}`, z.array(z.unknown()));
  if (attached.length) throw new SandboxStateError('Docker account storage remains attached to a container.');
}

export async function removeVolume(v: AccountVolume, fingerprint: string): Promise<void> {
  if (await inspectVolume(v) === undefined) return;
  await assertNoAttachments(v, fingerprint);
  await verifyVolume(v, fingerprint);
  await v.api.request('DELETE', path(v), { statuses: [204, 404] });
  if (await inspectVolume(v)) throw new SandboxStateError('Docker account volume removal was not confirmed.');
}

type Check = ReturnType<typeof volumeCheckPolicy>;

async function inspectCheck(v: AccountVolume, fingerprint: string, check: Check, id?: string) {
  const mountpoint = await verifyVolume(v, fingerprint);
  const reference = encodeURIComponent(id ?? check.name);
  const container = await inspect(v.api, `${DOCKER_API}/containers/${reference}/json`, containerSchema);
  if (container) verifyVolumeCheck(v, check, mountpoint, container, id);
  return container;
}

export async function cleanupVolumeCheck(v: AccountVolume, fingerprint: string, operation: string,
  mode: VolumeCheckMode, containerId?: string, identify?: (id: string) => Promise<void>): Promise<void> {
  const check = volumeCheckPolicy(v, fingerprint, operation, mode);
  const actual = await inspectCheck(v, fingerprint, check, containerId);
  if (!actual && !containerId) throw new SandboxStateError('An absent account helper name cannot settle an unknown creation.');
  if (actual) {
    if (!containerId) await identify?.(actual.Id);
    await v.api.request('DELETE', `${DOCKER_API}/containers/${actual.Id}?force=true&v=false`, { statuses: [204, 404] });
    if (await inspectCheck(v, fingerprint, check, actual.Id)) throw new SandboxStateError('Docker account helper removal was not confirmed.');
  }
  if (await inspectCheck(v, fingerprint, check)) throw new SandboxStateError('Docker account helper name is still occupied.');
}

export async function runVolumeCheck(v: AccountVolume, fingerprint: string, operation: string, mode: VolumeCheckMode,
  identify: (containerId: string) => Promise<void>, prepare?: () => Promise<void>): Promise<void> {
  const check = volumeCheckPolicy(v, fingerprint, operation, mode);
  await verifyAccountImage(v);
  await assertNoAttachments(v, fingerprint);
  if (await inspectCheck(v, fingerprint, check)) throw new SandboxStateError('Docker account helper name is already occupied.');
  const createPath = `${DOCKER_API}/containers/create?name=${check.name}&platform=linux%2Famd64`;
  await prepare?.();
  const created = await v.api.json('POST', createPath, containerCreatedSchema, { body: check.body, statuses: [201] })
    .catch(() => undefined);
  // A lost create response permits discovery and cleanup only. Never start a rediscovered helper.
  const id = created?.Id ?? (await inspectCheck(v, fingerprint, check))?.Id;
  if (!id) throw new SandboxStateError('Docker account helper creation remains unresolved.');
  // A crash or a full journal can leave only the intent. Keep the stopped helper discoverable
  // until its exact ID is durable, even if we already know creation failed.
  await identify(id);
  try {
    if (!created || created.Warnings?.length) throw new SandboxStateError('Docker did not confirm account helper creation.');
    const before = await inspectCheck(v, fingerprint, check, id);
    if (!before || before.State.Status !== 'created' || before.State.Running) {
      throw new SandboxStateError('Docker did not confirm a new account helper.');
    }
    await v.api.request('POST', `${DOCKER_API}/containers/${id}/start`, { statuses: [204] });
    const result = await v.api.json('POST', `${DOCKER_API}/containers/${id}/wait?condition=not-running`, waitedSchema, { statuses: [200] });
    const after = await inspectCheck(v, fingerprint, check, id);
    if (result.StatusCode !== 0 || !after || after.State.Status !== 'exited' || after.State.Running || after.State.ExitCode !== 0
      || after.State.OOMKilled === true) throw new SandboxStateError('Docker account layout validation failed.');
  } finally {
    await cleanupVolumeCheck(v, fingerprint, operation, mode, id);
  }
}
