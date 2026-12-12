// ------------------------------------------------------------------------------------------------
//                credentialLateNamed.ts - An instance that learns a credential after its text was first shown - Dependencies: displayPlanting, displayScriptedTurns
// ------------------------------------------------------------------------------------------------

import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';

import type { CodexAppServerRequest } from '../../src/node/protocol.js';
import { codexSessionInput } from './codexHarness.js';
import { PLANTED_CREDENTIALS, type PlantingInstance, type PlantingInstanceInput } from './displayPlanting.js';
import { AT, configRead } from './displayScriptedTurns.js';

/** A second credential of the instance: the placeholder for the first, with the text Codex wrote after it, spells it. */
export const FORMED = 'TED]-tail-synthetic-0123456789';
/** A value of the instance's environment that becomes a credential once Codex's configuration names its variable. */
export const LATE = 'late-named-synthetic-0123456789';
export const NATIVE = `deploy --token ${PLANTED_CREDENTIALS.codexApiKey}-tail-synthetic-0123456789 --key ${LATE}`;
export const BEFORE = `deploy --token [REDACTED]-tail-synthetic-0123456789 --key ${LATE}`;
export const AFTER = 'deploy --token [REDACTED]-tail-synthetic-0123456789 --key [REDACTED]';

/**
 * An instance whose Codex configuration names the variable holding `late` once `learn` ran; `learn` then opens
 * a session in another project, whose configuration Codex reads before that session starts.
 */
export function laterNamed(input: PlantingInstanceInput = {}, late = LATE, route: 'model' | 'proxy' = 'model') {
  let named = false;
  let projects = 0;
  return {
    input: {
      ...input,
      env: { CODEX_ACCESS_TOKEN: FORMED, SYNTHETIC_LATE_KEY: late },
      answers: { ...input.answers, 'config/read': configRead(() => {
        if (!named) return {};
        return route === 'proxy'
          ? { features: { network_proxy: { credentials: { late: { env: ['SYNTHETIC_LATE_KEY'] } } } } }
          : { model_providers: { late: { name: 'Late', env_key: 'SYNTHETIC_LATE_KEY' } } };
      }) },
    },
    learn: async (codex: PlantingInstance, via?: 'configuration') => {
      named = true;
      if (via === 'configuration') {
        const configuration = codex.instance.configuration;
        if (!configuration) throw new Error('The Codex fixture has no instance configuration port.');
        await configuration.listConfiguration();
        return;
      }
      projects += 1;
      const workingDirectory = join(codex.workingDirectory, `other-project-${projects}`);
      await mkdir(workingDirectory);
      const session = await codex.instance.adapter.createSession(codexSessionInput({ workingDirectory }, { sessionId: `codex-other-project-${projects}` }));
      await session.close({ reason: 'other' });
    },
  };
}

export const ofType = (published: readonly unknown[], type: string) =>
  published.filter((output) => (output as { event?: { type?: unknown } } | null)?.event?.type === type);

export const command = (id: string, text: string) => ({ type: 'commandExecution', id, command: text, cwd: '/workspace', status: 'inProgress', commandActions: [] });

export const approval = (id: string, itemId: string, reason: string): CodexAppServerRequest => ({
  id, method: 'item/commandExecution/requestApproval', params: { ...AT, itemId, reason, availableDecisions: ['accept', 'decline'] },
});
