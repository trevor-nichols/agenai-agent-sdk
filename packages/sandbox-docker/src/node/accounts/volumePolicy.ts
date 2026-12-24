// ------------------------------------------------------------------------------------------------
//                volumePolicy.ts - Fixed, metadata-only account helper and exact Engine readback
// ------------------------------------------------------------------------------------------------

import { SandboxStateError } from '@agen-ai/sandbox';
import { z } from 'zod/v4';
import { empty, isolatedHostPolicy, matchesHostIsolation, sameStrings } from '../../policy/hostIsolation.js';
import { DOCKER_ENVIRONMENT } from '../../policy/container.js';
import { dockerProfile } from '../../policy/profiles.js';
import { digest } from '../../recovery/identity.js';
import type { ContainerInspection } from '../../resources/inspect.js';
import type { AccountVolume } from './volume.js';

export type VolumeCheckMode = 'initialize' | 'empty' | 'ready';

const resources = { cpus: 0.25, memoryBytes: 32 * 1024 ** 2, pids: 8 };
const mountSchema = z.array(z.strictObject({ Type: z.literal('volume'), Source: z.string(), Target: z.literal('/account'),
  ReadOnly: z.boolean().default(false), VolumeOptions: z.strictObject({ NoCopy: z.literal(true) }) })).length(1);

// C ordering and -q keep even newlines in unexpected file names from matching the allowlist.
// Never print the inventory, follow a link, open credential files or repair an existing account.
const script = `exec >/dev/null 2>&1
[ ! -L /account ] && [ -d /account ] || exit 1
owner=$(/usr/bin/stat -c '%a:%u:%g' /account)
entries=$(/usr/bin/ls -A1q --quoting-style=literal /account)
if [ "$1" = initialize ]; then
  [ "$owner" = 755:0:0 ]
  [ -z "$entries" ]
  /usr/bin/chmod 0700 /account
  /usr/bin/chown "$2" /account
  exit 0
fi
[ "$owner" = "700:$2" ]
if [ "$1" = empty ]; then
  [ -z "$entries" ]
  exit 0
fi
[ "$1" = ready ]
if [ "$entries" != auth.json ]; then
  [ "$entries" = "auth.json
auth.json.lock" ]
  [ ! -L /account/auth.json.lock ]
  [ -f /account/auth.json.lock ]
  [ "$(/usr/bin/stat -c '%a:%u:%g:%h:%s' /account/auth.json.lock)" = "600:$2:1:0" ]
fi
[ ! -L /account/auth.json ]
[ -f /account/auth.json ]
[ -s /account/auth.json ]
[ "$(/usr/bin/stat -c '%a:%u:%g:%h' /account/auth.json)" = "600:$2:1" ]`;

export function volumeCheckPolicy(v: AccountVolume, fingerprint: string, operation: string, mode: VolumeCheckMode) {
  const initialize = mode === 'initialize';
  const user = `${v.config.user.uid}:${v.config.user.gid}`;
  const binding = digest({ operation, fingerprint, mode, volume: v.binding });
  const name = `agenai-account-check-${binding.slice(7)}`;
  const body = {
    Image: v.config.imageDigest, User: initialize ? '0:0' : user, WorkingDir: '/',
    Entrypoint: ['/bin/sh'], Cmd: ['-eu', '-c', script, 'account-check', mode, user], Env: [...DOCKER_ENVIRONMENT, 'LC_ALL=C'],
    Tty: false, OpenStdin: false, StdinOnce: false, AttachStdin: false, AttachStdout: false, AttachStderr: false,
    NetworkDisabled: true, Healthcheck: { Test: ['NONE'] },
    Labels: { 'ai.agen.account.check': binding },
    HostConfig: {
      ...isolatedHostPolicy(resources), NetworkMode: 'none', CapAdd: initialize ? ['CHOWN'] : [],
      LogConfig: { Type: 'none', Config: {} },
      Mounts: [{ Type: 'volume', Source: v.name, Target: '/account', ReadOnly: !initialize, VolumeOptions: { NoCopy: true } }],
    },
  };
  return { name, body };
}

export function verifyVolumeCheck(v: AccountVolume, expected: ReturnType<typeof volumeCheckPolicy>, mountpoint: string,
  container: ContainerInspection, id?: string): void {
  const { body, name } = expected;
  const { Config: config, HostConfig: host, NetworkSettings: network, State: state } = container;
  const requested = mountSchema.safeParse(host.Mounts);
  const effective = container.Mounts[0];
  const readOnly = body.HostConfig.Mounts[0].ReadOnly;
  const capabilities = readOnly ? empty(host.CapAdd) : sameStrings(host.CapAdd, ['CHOWN']) || sameStrings(host.CapAdd, ['CAP_CHOWN']);
  const health = config.Healthcheck;
  const logs = host.LogConfig;
  if (id !== undefined && container.Id !== id || container.Name !== `/${name}` || container.Image !== body.Image
    || config.Image !== body.Image || config.User !== body.User || config.WorkingDir !== body.WorkingDir
    || config.Labels['ai.agen.account.check'] !== body.Labels['ai.agen.account.check']
    || Object.keys(config.Labels).some((key) => key.startsWith('ai.agen.') && !Object.hasOwn(body.Labels, key))
    || !sameStrings(config.Entrypoint, body.Entrypoint) || !sameStrings(config.Cmd, body.Cmd) || !sameStrings(config.Env, body.Env)
    || config.Tty || config.OpenStdin || config.StdinOnce !== false || config.AttachStdin !== false
    || config.AttachStdout !== false || config.AttachStderr !== false || config.NetworkDisabled !== true
    || !empty(config.Volumes) || !empty(config.ExposedPorts)
    || typeof health !== 'object' || health === null || !sameStrings(Reflect.get(health, 'Test'), ['NONE'])
    || typeof logs !== 'object' || logs === null || Reflect.get(logs, 'Type') !== 'none' || !empty(Reflect.get(logs, 'Config'))
    || !capabilities || !matchesHostIsolation({ ...host, CapAdd: [] }, resources)
    || host.NetworkMode !== 'none' || !empty(host.ExtraHosts) || !empty(host.Links) || !empty(host.Dns)
    || !empty(host.DnsOptions) || !empty(host.DnsSearch) || !empty(host.Tmpfs) || !empty(host.VolumesFrom) || !empty(host.DeviceCgroupRules)
    || !empty(network.Ports) || Object.keys(network.Networks).some((key) => key !== 'none')
    || !requested.success || requested.data[0].Source !== v.name || requested.data[0].ReadOnly !== readOnly
    || container.Mounts.length !== 1 || effective.Type !== 'volume' || effective.Name !== v.name || effective.Source !== mountpoint
    || effective.Driver !== 'local' || effective.Destination !== '/account' || effective.RW !== !readOnly
    || state.Status !== 'created' && container.AppArmorProfile !== dockerProfile(v.config.profile).appArmorProfile) {
    throw new SandboxStateError('Docker account helper differs from the original identity, isolated policy or volume.');
  }
}
