// ------------------------------------------------------------------------------------------------
//                configurationScene.ts - OpenCode 2.2.5's own GET /api/config for a configuration covering every section
// ------------------------------------------------------------------------------------------------

import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { readFileSync } from 'node:fs';

import { createOpenCodeCredentialGuard } from '../../src/node/credentials.js';
import { parseOpenCodeInstanceConfiguration } from '../../src/node/instanceConfiguration.js';
import { openCodeHostFiles } from './hostPaths.js';
import type { CredentialFixture } from './credentialSourceFixtures.js';

type Json = Readonly<Record<string, unknown>>;

/** The recording: what was written, the environment and files it resolved against, and what 2.2.5 reported. */
export const OPENCODE_CONFIGURATION_RECORDING = JSON.parse(readFileSync(new URL('../../fixtures/v2.2.5/configuration-report.json', import.meta.url), 'utf8')) as {
  readonly env: Readonly<Record<string, string>>;
  readonly inline: string;
  readonly files: Readonly<Record<string, string>>;
  readonly written: Json;
  readonly report: unknown;
};

export interface OpenCodeConfigurationScene {
  readonly root: string;
  readonly home: string;
  readonly project: string;
  /** The environment OpenCode was launched with. */
  readonly env: Readonly<Record<string, string>>;
  /** What OpenCode reports for it. */
  readonly report: unknown;
  /** The providers OpenCode reports it can use (`GET /api/provider`), when the scene gives them; `null` for an OpenCode without the route. */
  readonly providers?: unknown;
  readonly dispose: () => void;
}

const at = (root: string, value: unknown): unknown => JSON.parse(JSON.stringify(value).replaceAll('${root}', root));

/**
 * The recording laid out in a fresh directory: `written` as the project's `opencode.json`, its files, and the report with
 * paths there. `written` and `report` replace the recorded ones, for a section of the same shape; `files` and `env` add.
 * `host` gives the files at host paths (Claude Code's managed settings, the Kubernetes token), each absent otherwise.
 */
export function openCodeConfigurationScene(input: {
  readonly written?: Json;
  readonly report?: (root: string) => unknown;
  readonly files?: Readonly<Record<string, string>>;
  readonly host?: Readonly<Record<string, string>>;
  readonly env?: Readonly<Record<string, string>>;
  readonly providers?: unknown;
} = {}): OpenCodeConfigurationScene {
  const removeHost = openCodeHostFiles(input.host ?? {});
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-configuration-')));
  const recording = OPENCODE_CONFIGURATION_RECORDING;
  for (const [path, text] of Object.entries({ ...recording.files, ...input.files })) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
  const [home, project] = [join(root, 'home'), join(root, 'proj')];
  mkdirSync(home, { recursive: true });
  writeFileSync(join(project, 'opencode.json'), JSON.stringify(at(root, input.written ?? recording.written), null, 2));
  return {
    root, home, project,
    env: { ...recording.env, HOME: home, OPENCODE_CONFIG_CONTENT: recording.inline, ...input.env },
    report: input.report ? input.report(root) : at(root, recording.report),
    ...('providers' in input ? { providers: input.providers } : {}),
    dispose: () => {
      removeHost();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

/** A project document at `root` as OpenCode 2.2.5 reports one (`[{ type: 'document', path, info }]`). */
export const openCodeProjectReport = (info: Json) => (root: string) => [{ type: 'document', path: join(root, 'proj', 'opencode.json'), info }];

/**
 * The instance's guard once a server it launched (spawn) or one it attached to reported the scene's configuration, each
 * read ending with `signal` as a request's deadline ends it.
 */
export async function openCodeGuardAfter(scene: Pick<OpenCodeConfigurationScene, 'project' | 'env' | 'report' | 'providers'>,
  mode: 'spawn' | 'attach', applicationEnv: Readonly<Record<string, string>> = scene.env,
  signal?: AbortSignal, fixture?: CredentialFixture) {
  const configuration = mode === 'spawn' ? { credentials: fixture?.credentials ?? 'harness-login' as const, env: applicationEnv }
    : { server: { kind: 'attach' as const, url: 'http://127.0.0.1:4096', password: fixture?.password } };
  const guard = createOpenCodeCredentialGuard(parseOpenCodeInstanceConfiguration(configuration), fixture?.declared ?? []);
  const context = { directory: scene.project, ...(mode === 'spawn' ? { launched: { env: scene.env, cwd: scene.project } } : {}), ...(signal ? { signal } : {}) };
  try {
    if (fixture) {
      guard.observeIntegrations(fixture.scenario?.integrations ?? { data: [] });
      guard.observeSavedAccounts({ data: fixture.scenario?.savedCredentials ?? [] });
    }
    await guard.observeReports({ configuration: scene.report, ...('providers' in scene ? { providers: scene.providers } : {}) }, context);
    return guard;
  } catch (error) {
    guard.dispose();
    throw error;
  }
}
