// ------------------------------------------------------------------------------------------------
//                peer.ts - Scripted ChatGPT workspace changes and native write counts - Dependencies: provider-codex/testing
// ------------------------------------------------------------------------------------------------

import type { CodexAppServerProcessSpawner } from '@agen-ai/provider-codex/node';
import {
  CODEX_EFFECTIVE_CONFIGURATION, CODEX_RECORDED_USER_AGENT, createCodexScriptResponder, createScriptedCodexProcess, type ScriptedCodexProcess,
} from '@agen-ai/provider-codex/testing';

const configuration = {
  config: {
    ...CODEX_EFFECTIVE_CONFIGURATION.cases.unset.configRead.config,
    model_provider: 'openai', model_providers: {}, openai_base_url: null, chatgpt_base_url: 'https://chatgpt.com/backend-api/',
  },
  layers: [{ name: { type: 'user' }, config: { model_provider: 'openai' } }],
};
const provider = { id: 'openai', baseUrl: null, settings: { type: 'openai' } };

export function createWorkspacePeer() {
  const children: ScriptedCodexProcess[] = [];
  const sessionReads: string[] = [];
  const peer = { workspace: 'workspace-one' };
  const spawn: CodexAppServerProcessSpawner = (_binary, _args, { cwd, purpose, env }) => {
    const respond = createCodexScriptResponder({});
    const threadId = `thread-${children.length + 1}`;
    const scripted = createScriptedCodexProcess([], (message, child) => {
      if (!('id' in message && 'method' in message)) return;
      const { id, method } = message;
      const route = { modelProvider: 'openai', cwd };
      switch (method) {
        case 'initialize': return child.push({ id, result: { userAgent: CODEX_RECORDED_USER_AGENT, codexHome: env?.CODEX_HOME ?? null } });
        case 'config/read': return child.push({ id, result: configuration });
        case 'modelProvider/list': return child.push({ id, result: { defaultProviderId: 'openai', data: [provider] } });
        case 'account/read':
          if (purpose === 'session') sessionReads.push(peer.workspace);
          return child.push({ id, result: {
            requiresOpenaiAuth: true, account: { type: 'chatgpt', email: null, planType: 'plus' }, userId: 'user-one',
            workspaceRouting: { chatgptAccountId: peer.workspace, backendOrigin: 'https://chatgpt.com', accountRoutingOverride: 'NO_CONSTRAINT' },
          } });
        case 'thread/start':
          return child.push({ id, result: { ...route, thread: { id: threadId, ...route }, model: 'gpt-6-luna', reasoningEffort: null } });
        case 'turn/start': {
          // Observed settings deliberately come from the peer, independent of the provider's request.
          child.push({ method: 'thread/settings/updated', params: {
            threadId, threadSettings: { model: 'gpt-5.6-luna', effort: 'low', modelProvider: 'openai' },
          } });
          const turn = { id: 'native-turn', items: [], status: 'inProgress' };
          child.push({ id, result: { turn } });
          child.push({ method: 'turn/started', params: { threadId, turn } });
          return child.push({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
        }
        default: for (const reply of respond(message)) child.push(reply);
      }
    });
    children.push(scripted);
    return scripted.process;
  };
  const tasks = () => children.flatMap((child) => child.sentMessages.flatMap((message) =>
    'method' in message && message.method === 'turn/start' ? [message.params] : []));
  return { peer, spawn, sessionReads, tasks, closed: () => children.every((child) => child.killed()) };
}
