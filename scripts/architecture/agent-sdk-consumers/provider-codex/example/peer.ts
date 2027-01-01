// ------------------------------------------------------------------------------------------------
//                peer.ts - Scripted ChatGPT workspace changes and native write counts - Dependencies: provider-codex/testing
// ------------------------------------------------------------------------------------------------

import { join } from 'node:path';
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

// Synthetic control facts, independent of the frame sent by the installed provider.
const user = { model_provider: 'openai', sandbox_mode: 'read-only' };
const layer = { name: { type: 'user' }, version: 'example-revision' };
const controlledConfig = {
  config: { ...configuration.config, ...user },
  layers: [{ ...layer, config: user }], origins: { model_provider: layer, sandbox_mode: layer },
};

// A native-login home with no project trust, profile, sandbox or approval defaults.
export const freshHomeConfig = [
  'cli_auth_credentials_store = "file"',
  'mcp_oauth_credentials_store = "file"',
  'history.persistence = "none"',
  'features.memories = false',
  'skills.bundled.enabled = false',
  '',
].join('\n');

function freshConfiguration(home: string) {
  const values = {
    cli_auth_credentials_store: 'file', mcp_oauth_credentials_store: 'file',
    history: { persistence: 'none' }, features: { memories: false }, skills: { bundled: { enabled: false } },
  };
  const origin = { name: { type: 'user', file: join(home, 'config.toml'), profile: null }, version: 'fresh-revision' };
  return {
    config: { ...configuration.config, model_provider: null, ...values },
    layers: [{ ...origin, config: values }],
    origins: Object.fromEntries([
      'cli_auth_credentials_store', 'mcp_oauth_credentials_store', 'history.persistence', 'features.memories', 'skills.bundled.enabled',
    ].map(key => [key, origin])),
  };
}
const controlledModels = {
  data: [{
    id: 'picker-luna', model: 'gpt-5.6-luna', displayName: 'Luna', description: 'Scripted model',
    isDefault: true, hidden: false, defaultReasoningEffort: 'medium',
    supportedReasoningEfforts: ['low', 'medium'].map(reasoningEffort => ({ reasoningEffort, description: 'Scripted effort' })),
    serviceTiers: [{ id: 'priority', name: 'Fast', description: 'Scripted tier' }],
  }], nextCursor: null,
};

export function createWorkspacePeer(controls?: 'matched' | 'dropped' | 'fresh' | 'preferences' | 'alias') {
  const preferences = controls === 'preferences';
  const alias = controls === 'alias';
  const featureTrace: string[] = [];
  const children: ScriptedCodexProcess[] = [];
  const sessionReads: string[] = [];
  const sessionDirectories: string[] = [];
  const peer = { workspace: 'workspace-one' };
  const spawn: CodexAppServerProcessSpawner = (_binary, _args, { cwd, purpose, env }) => {
    if (purpose === 'session') sessionDirectories.push(cwd);
    const respond = createCodexScriptResponder({});
    const threadId = `thread-${children.length + 1}`;
    const scripted = createScriptedCodexProcess([], (message, child) => {
      if (!('id' in message && 'method' in message)) return;
      const { id, method } = message;
      const route = { modelProvider: 'openai', cwd };
      switch (method) {
        case 'initialize': return child.push({ id, result: {
          userAgent: preferences || alias ? 'codex_cli_rs/0.180.0 (fixture; x86_64) synthetic' : CODEX_RECORDED_USER_AGENT,
          codexHome: env?.CODEX_HOME ?? null,
        } });
        case 'permissionProfile/list':
          if (alias) return child.push({ id, result: { data: [{ id: 'review', allowed: true }], nextCursor: null } });
          for (const reply of respond(message)) child.push(reply);
          return;
        case 'config/read':
          if (alias) {
            const origin = { ...layer, name: { type: 'user', file: join(cwd, 'config.toml'), profile: null } };
            const permissions = { review: { extends: ':read-only' } };
            return child.push({ id, result: {
              config: { ...controlledConfig.config, permissions },
              layers: [{ ...origin, config: { ...user, permissions } }],
              origins: { model_provider: origin, sandbox_mode: origin, 'permissions.review.extends': origin },
            } });
          }
          if (controls === 'fresh' || preferences) {
            if (!env?.CODEX_HOME) throw new Error('Missing synthetic Codex home.');
            return child.push({ id, result: freshConfiguration(env.CODEX_HOME) });
          }
          return child.push({ id, result: controls ? controlledConfig : configuration });
        case 'model/list':
          if (preferences) return child.push({ id, result: {
            data: controlledModels.data.map(row => ({ ...row, inputModalities: ['text', 'image'] })), nextCursor: null,
          } });
          if (controls) return child.push({ id, result: controlledModels });
          for (const reply of respond(message)) child.push(reply);
          return;
        case 'collaborationMode/list': return child.push({ id, result: { data: [] } });
        case 'modelProvider/capabilities/read':
          return child.push({ id, result: preferences ? { webSearch: true, imageGeneration: true } : {} });
        case 'experimentalFeature/list': {
          const names = preferences
            ? ['fast_mode', 'shell_tool', 'view_image', 'image_generation', 'default_mode_request_user_input'] : ['fast_mode'];
          const scoped = message.params?.threadId != null;
          if (scoped) {
            if (message.params?.threadId !== threadId || message.params.compact !== false) throw new Error('Wrong feature scope');
            featureTrace.push('thread flags');
          }
          // Only the opened root sees view_image disabled. A server-level read must never confirm that choice.
          const data = names.map(name => ({
            name, stage: 'stable', enabled: !(scoped && name === 'view_image'), defaultEnabled: true,
          }));
          return child.push({ id, result: { data, nextCursor: null } });
        }
        case 'modelProvider/list': return child.push({ id, result: { defaultProviderId: 'openai', data: [provider] } });
        case 'account/read':
          if (purpose === 'session') sessionReads.push(peer.workspace);
          return child.push({ id, result: {
            requiresOpenaiAuth: true, account: { type: 'chatgpt', email: null, planType: 'plus' }, userId: 'user-one',
            workspaceRouting: { chatgptAccountId: peer.workspace, backendOrigin: 'https://chatgpt.com', accountRoutingOverride: 'NO_CONSTRAINT' },
          } });
        case 'thread/start':
          if (preferences) featureTrace.push(method);
          if (controls === 'fresh' || preferences) return child.push({ id, result: {
            ...route, thread: { id: threadId, ...route }, model: 'gpt-5.6-luna', reasoningEffort: 'medium',
            approvalPolicy: 'on-request', approvalsReviewer: 'user',
            runtimeWorkspaceRoots: [cwd], sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
            activePermissionProfile: null, serviceTier: null,
          } });
          if (controls) return child.push({ id, result: {
            ...route, thread: { id: threadId, ...route }, model: 'gpt-5.6-luna', reasoningEffort: 'medium',
            approvalPolicy: 'on-request', approvalsReviewer: 'user', sandbox: { type: 'readOnly', networkAccess: false },
            activePermissionProfile: alias ? { id: 'review', extends: ':read-only' } : { id: ':read-only' },
            serviceTier: controls === 'matched' || alias ? 'priority' : null,
          } });
          return child.push({ id, result: { ...route, thread: { id: threadId, ...route }, model: 'gpt-6-luna', reasoningEffort: null } });
        case 'turn/start': {
          if (preferences) featureTrace.push(method);
          const turn = { id: 'native-turn', items: [], status: 'inProgress' };
          if (preferences) child.push({ id, result: { turn } });
          // Observed settings deliberately come from the peer, independent of the provider's request.
          child.push({ method: 'thread/settings/updated', params: {
            threadId, threadSettings: {
              model: 'gpt-5.6-luna', effort: 'low', modelProvider: 'openai', ...(preferences && { summary: 'concise' }),
            },
          } });
          if (!preferences) child.push({ id, result: { turn } });
          child.push({ method: 'turn/started', params: { threadId, turn } });
          return child.push({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'completed' } } });
        }
        default: for (const reply of respond(message)) child.push(reply);
      }
    });
    children.push(scripted);
    return scripted.process;
  };
  const writes = (method: string) => children.flatMap((child) => child.sentMessages.flatMap((message) =>
    'method' in message && message.method === method ? [message.params] : []));
  return {
    peer, spawn, sessionReads, sessionDirectories, featureTrace, tasks: () => writes('turn/start'), openings: () => writes('thread/start'),
    configWrites: () => [...writes('config/value/write'), ...writes('config/batchWrite')],
    closed: () => children.every((child) => child.killed()),
  };
}
