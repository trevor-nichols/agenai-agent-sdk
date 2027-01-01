// ------------------------------------------------------------------------------------------------
//                controlAuthority.ts - Keep the same SDK, credential source and team through Local admission
// ------------------------------------------------------------------------------------------------

import { lstatSync, statSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';

import { ControlError } from '@agen-ai/provider-kit';

import { cursorKeyEnvironment } from './apiKeys.js';
import type { CursorControlSource } from './controls.js';

type Phase = 'discover' | 'open' | 'send';

// Cursor can prefer a mounted key to login, or fall through to a pod token.
// Never open a key file or connect to a socket to determine its contents.
function checkStoredRoute(phase: Phase) {
  const env = process.env;
  if (cursorKeyEnvironment('extended').values.some(value => value.trim())
    || env.CURSOR_API_KEY_FILE?.trim() || env.CURSOR_AGENT_SOCKET?.trim()
    || statSync('/run/cursor/secrets/CURSOR_API_KEY', { throwIfNoEntry: false })
    || statSync('/run/cursor/api.sock', { throwIfNoEntry: false })) throw new ControlError('denied', phase);
}

function fileRevision(path: string, phase: Phase) {
  const file = lstatSync(path, { bigint: true, throwIfNoEntry: false });
  if (!file?.isFile()) throw new ControlError('unavailable', phase);
  return [file.dev, file.ino, file.size, file.ctimeNs].join('.');
}

/** The host revision must also cover store content, team policy, backend and any custom SDK loader. */
export function cursorControlAuthority({ sdk, route, auth }: CursorControlSource) {
  const version = sdk?.version;
  const create = sdk?.Agent.create;
  const list = sdk?.Cursor.models.list;
  const status = sdk?.Cursor.auth?.status;
  const location = sdk?.getDefaultSdkAuthPath;
  const backend = process.env.CURSOR_BACKEND_URL;
  const current = () => [process.env.HOME, process.env.CURSOR_DATA_DIR, process.env.CURSOR_SANDBOX_POLICY_DIR,
    process.env.CURSOR_SDK_SANDBOX_BINARY, process.env.CURSOR_BACKEND_URL];
  const sources = current();
  let login: Awaited<ReturnType<typeof auth.loginIdentity>>;
  let revision: string | undefined;

  function check(phase: Phase) {
    if (!sdk || !create || !list) throw new ControlError('unavailable', phase);
    if (sdk.version !== version || sdk.Agent.create !== create || sdk.Cursor.models.list !== list || sdk.getDefaultSdkAuthPath !== location
      || sdk.Cursor.auth?.status !== status || !isDeepStrictEqual(sources, current())) throw new ControlError('stale', phase);
    auth.assertRoute();
    if (backend !== undefined && new URL(backend).href !== 'https://api2.cursor.sh/') throw new ControlError('denied', phase);
    // Local can reread this independent catalog at send time, bypassing the approved team list.
    if (process.env.CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON?.trim()) throw new ControlError('denied', phase, 'model');
    if (route.kind === 'api_key_option') return;
    if (route.kind !== 'stored_login') throw new ControlError('denied', phase);
    checkStoredRoute(phase);
    // Bind before the first asynchronous status read. Sampling only afterwards could pair
    // one account's status with the next account's file metadata.
    const path = auth.controlLoginPath();
    if (!path) throw new ControlError('unavailable', phase);
    const currentRevision = fileRevision(path, phase);
    revision ??= currentRevision;
    if (revision !== currentRevision || (login?.apiKeyExpiresAtMs !== undefined && login.apiKeyExpiresAtMs <= Date.now())) {
      throw new ControlError('stale', phase);
    }
  }

  return {
    check,
    async verify(phase: Phase, signal: AbortSignal) {
      check(phase);
      if (route.kind === 'stored_login') {
        const identity = await auth.loginIdentity(signal);
        if (!identity) throw new ControlError('unavailable', phase);
        login ??= identity;
        if (!isDeepStrictEqual(login, identity)) throw new ControlError('stale', phase);
        check(phase);
      }
    },
  };
}
