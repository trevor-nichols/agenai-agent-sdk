// ------------------------------------------------------------------------------------------------
//                mounts.ts - Exact workspace, managed account and read-only dataset mount policy
// ------------------------------------------------------------------------------------------------

import { z } from 'zod/v4';
import { SandboxUnsupportedError } from '@agen-ai/sandbox';
import type { SandboxRecoveryRecord, SandboxRecoveryResource } from '@agen-ai/sandbox';
import { EGRESS_SOCKET_DIRECTORY } from '../helpers/protocol.js';
import { FILESYSTEM_STORE } from '../workspace/live/protocol.js';
import { empty } from '../policy/hostIsolation.js';
import type { ContainerInspection } from '../resources/inspect.js';
import type { DockerSandboxConfig } from '../policy/config.js';
import { MAX_DATASET_ATTACHMENTS } from './configuration.js';

const accountTarget = '/account';
const volumeMount = z.strictObject({ Type: z.literal('volume'), Source: z.string(), Target: z.string(), ReadOnly: z.boolean().default(false) });
const helperMountsSchema = z.array(volumeMount.extend({
  VolumeOptions: z.strictObject({ NoCopy: z.boolean().default(false) }).optional(),
})).length(1);
const hostMountSchema = z.discriminatedUnion('Type', [
  volumeMount.extend({ VolumeOptions: z.strictObject({ NoCopy: z.literal(true), Subpath: z.literal('work').optional() }) }),
  z.strictObject({ Type: z.literal('image'), Source: z.string(), Target: z.string(), ReadOnly: z.literal(true),
    ImageOptions: z.strictObject({ Subpath: z.string() }).optional() }),
]);
const hostMountsSchema = z.array(hostMountSchema).min(1).max(MAX_DATASET_ATTACHMENTS + 2);

export function accountMount(name: string) {
  return { Type: 'volume', Source: name, Target: accountTarget, ReadOnly: false, VolumeOptions: { NoCopy: true } } as const;
}

export function containerMounts(config: DockerSandboxConfig, role: 'compute' | 'export',
  storageId: string, privateWorkspace = false): z.infer<typeof hostMountSchema>[] {
  return [
    { Type: 'volume' as const, Source: storageId, Target: privateWorkspace ? '/workspace/work' : '/workspace', ReadOnly: role === 'export',
      VolumeOptions: { NoCopy: true as const, ...(privateWorkspace ? { Subpath: 'work' as const } : {}) } },
    ...(role === 'compute' && config.account ? [accountMount(config.account.name)] : []),
    ...(role === 'compute' ? config.datasets.map((dataset) => ({ Type: 'image' as const, Source: dataset.imageDigest,
      Target: `/datasets/${dataset.name}`, ReadOnly: true as const,
      ...(dataset.subpath === undefined ? {} : { ImageOptions: { Subpath: dataset.subpath } }) })) : []),
  ];
}

export function verifyContainerMounts(container: ContainerInspection, config: DockerSandboxConfig,
  role: 'compute' | 'export', storageId: string, privateWorkspace = false): void {
  const expected = containerMounts(config, role, storageId, privateWorkspace);
  const parsed = hostMountsSchema.safeParse(container.HostConfig.Mounts);
  if (!parsed.success || parsed.data.length !== expected.length || container.Mounts.length !== expected.length) {
    throw new SandboxUnsupportedError('Docker mount inventory differs from the exact requested mounts.');
  }
  for (const specification of expected) {
    const requested = parsed.data.find((mount) => mount.Target === specification.Target);
    const effective = container.Mounts.find((mount) => mount.Destination === specification.Target);
    if (!requested || requested.Type !== specification.Type || requested.Source !== specification.Source
      || requested.ReadOnly !== specification.ReadOnly
      || specification.Type === 'volume' && (requested.Type !== 'volume'
        || requested.VolumeOptions.Subpath !== specification.VolumeOptions.Subpath)
      || specification.Type === 'image' && (requested.Type !== 'image' || requested.ImageOptions?.Subpath !== specification.ImageOptions?.Subpath)
      || !effective || effective.Type !== specification.Type || effective.Name !== specification.Source
      || effective.RW !== !specification.ReadOnly
      || specification.Type === 'image' && (!effective.Source.startsWith('/') || effective.Driver !== undefined && effective.Driver !== ''
        || effective.Propagation !== 'rprivate')) {
      throw new SandboxUnsupportedError('Docker mount readback does not match the exact requested source, destination and access.');
    }
  }
}

// A lost create reply has no original fingerprint. Prove the whole mount inventory before
// adopting a container for cleanup, including that only compute can hold this account.
export function verifyManagedMounts(container: ContainerInspection, config: DockerSandboxConfig,
  record: SandboxRecoveryRecord, role: SandboxRecoveryResource['role'], source: string): void {
  const account = config.account;
  const host = container.HostConfig;
  const tmpfs = host.Tmpfs;
  const helper = role !== 'compute' && role !== 'export';
  const storageRole = role === 'egress_broker' || role === 'egress_relay' ? 'egress_socket' : 'storage';
  const storage = record.resources.find((resource) => resource.role === storageRole);
  const temporary = helper ? ['/tmp'] : ['/tmp', '/home/sandbox'];
  if (!account || !storage || storage.name === account.name || !source.startsWith('/') || !empty(host.Binds)
    || !empty(host.VolumesFrom) || !empty(container.Config.Volumes)
    || !tmpfs || typeof tmpfs !== 'object' || Object.keys(tmpfs).length !== temporary.length
    || temporary.some((path) => !Object.hasOwn(tmpfs, path))) {
    throw new SandboxUnsupportedError('Docker account isolation requires separate workspace, volume and temporary mounts.');
  }
  if (role === 'compute' || role === 'export') {
    verifyContainerMounts(container, config, role, storage.name, record.resources.some((item) => item.role === 'filesystem'));
  } else {
    const destination = role === 'filesystem' ? FILESYSTEM_STORE : EGRESS_SOCKET_DIRECTORY;
    const mount = helperMountsSchema.safeParse(host.Mounts).data?.[0];
    const effective = container.Mounts[0];
    if (!mount || mount.Source !== storage.name || mount.Target !== destination
      || (mount.VolumeOptions?.NoCopy ?? false) !== (role === 'egress_relay')
      || role !== 'filesystem' && mount.ReadOnly !== (role === 'egress_relay')
      || container.Mounts.length !== 1 || effective.Type !== 'volume' || effective.Name !== storage.name
      || effective.Destination !== destination || effective.RW !== !mount.ReadOnly) {
      throw new SandboxUnsupportedError('Docker account helper differs from its sole reserved mount.');
    }
  }
  for (const mount of container.Mounts) {
    const selected = role === 'compute' && mount.Destination === accountTarget;
    if (selected ? mount.Source !== source || mount.Driver !== 'local' || (mount.Propagation ?? '') !== ''
      : mount.Source === source || mount.Name === account.name) {
      throw new SandboxUnsupportedError('Docker account mount does not match its verified local volume and exclusive destination.');
    }
  }
}
