// ------------------------------------------------------------------------------------------------
//                sendCensus.test.ts - No public entry writes to Codex without the one call primitive - Dependencies: sendCensus
// ------------------------------------------------------------------------------------------------

import './support/requireHomeGuard.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { codexForwardedOwners, codexSendCensus } from './support/sendCensus.js';

test('the provider connection and the isolated guest each have a single native transport writer', { timeout: 60_000 }, () => {
  const { sites, notifications, notifyFrames, rpcMethods, ownerSites } = codexSendCensus();
  assert.deepEqual(sites, [
    'src/node/client/connection.ts CodexAppServerConnection.notify transport.send',
    'src/node/client/connection.ts CodexAppServerConnection.reply transport.send',
    'src/node/client/connection.ts CodexAppServerConnection.request transport.send',
    'src/node/guest/transport.ts nativeChannel stdin.write',
    'src/node/processTransport.ts createCodexAppServerProcessTransport.send stdin.write',
  ]);
  assert.deepEqual(notifications, ['initialized']);
  // A notification has no `id`: `notify` sends one frame, and no request.
  assert.deepEqual(notifyFrames, ['method,params']);
  assert.deepEqual(rpcMethods, [
    'account/login/cancel', 'account/login/start', 'account/login/start', 'account/login/start', 'account/logout',
    'account/rateLimits/read', 'account/read', 'app/installed', 'app/read', 'collaborationMode/list', 'config/read',
    // Credential discovery and controlled admission each read managed policy independently.
    'configRequirements/read', 'configRequirements/read', 'experimentalFeature/list', 'hooks/list', 'initialize',
    'mcpServerStatus/list', 'model/list', 'modelProvider/capabilities/read', 'modelProvider/list', 'permissionProfile/list',
    'plugin/install', 'plugin/installed', 'plugin/read', 'plugin/uninstall', 'skills/extraRoots/set', 'skills/list',
    // readThread dispatches either an ordinary read or a tracked live metadata probe.
    'thread/compact/start', 'thread/fork', 'thread/read', 'thread/read', 'thread/resume', 'thread/settings/update', 'thread/start',
    'turn/interrupt', 'turn/start', 'turn/steer',
  ]);
  for (const [operation, sites] of Object.entries(ownerSites)) {
    assert.ok(sites.length > 0, `${operation}: ${JSON.stringify(ownerSites)}`);
    assert.deepEqual(sites.filter((site) => site.endsWith('unowned')), [], operation);
  }
});

test('each owner-carrying method forwards its own input\'s owner to every write it makes, so the call site\'s owner is the one written', { timeout: 60_000 }, () => {
  const flows = codexForwardedOwners();
  assert.equal(Object.keys(flows).length, 13);
  for (const [method, sites] of Object.entries(flows)) {
    assert.equal(sites.length, 1, `${method}: ${JSON.stringify(sites)}`);
    assert.deepEqual(sites.filter((site) => !site.endsWith(' forwarded')), [], method);
  }
});

test('the owner census catches an owner replaced in a client method, in one branch, behind a helper, as a default or dropped, and follows a faithful helper', { timeout: 60_000 }, () => {
  const source = (path: string) => readFileSync(new URL(`../src/node/${path}`, import.meta.url), 'utf8');
  const edit = (text: string, changes: readonly (readonly [string, string])[]) => changes.reduce((changed, [prior, next]) => {
    assert.equal(changed.split(prior).length, 2, prior);
    return changed.replace(prior, next);
  }, text);
  const fresh = (tag: string) => `createCodexCallWaiters('${tag}')`;
  const client = edit(source('client.ts'), [
    ["import { CodexAppServerConfigurationClient } from './client/configurationClient.js';", "import { CodexAppServerConfigurationClient } from './client/configurationClient.js';\nimport { createCodexCallWaiters } from './client/joinedCall.js';"],
    // A background owner forwarded behind a conditional (review 53 A).
    ['return this.request("account/logout", undefined, input);',
      `return this.request("account/logout", undefined, { ...input, waiters: input.keepOnceSent ? ${fresh('background')} : input.waiters });`],
    // A fresh owner with the right tag, which no caller joined.
    ['{ signal: input.signal, waiters: input.waiters, onProviderExecutionStarted', `{ signal: input.signal, waiters: ${fresh('compaction')}, onProviderExecutionStarted`],
    // A helper that replaces the owner, and one that forwards it faithfully.
    ['  async steerTurn(input: CodexTurnSteerInput)', [
      '  private replacing(method: string, params: CodexJsonObject, options: CodexAppServerRequestOptions) {',
      `    return this.request(method, params, { ...options, waiters: ${fresh('steer')} });`,
      '  }',
      '  private relaying(method: string, params: CodexJsonObject, options: CodexAppServerRequestOptions) {',
      '    return this.request(method, params, options);',
      '  }',
      '  async steerTurn(input: CodexTurnSteerInput)'].join('\n')],
    ['return this.request("turn/steer", {', 'return this.replacing("turn/steer", {'],
    ['return this.request("account/login/cancel", { loginId }, options);', 'return this.relaying("account/login/cancel", { loginId }, options);'],
    // The owner dropped in one branch.
    ['return this.request("thread/settings/update", params, options);',
      'return this.request("thread/settings/update", params, params.threadId ? { ...options, waiters: undefined } : options);'],
    // A background owner as a destructuring default, standing in whenever the input carries none (review 54 A).
    ['return this.request("account/login/start", { type: "chatgptDeviceCode" }, input);',
      `const { waiters = ${fresh('login')}, ...rest } = input; return this.request("account/login/start", { type: "chatgptDeviceCode" }, { ...rest, waiters });`],
    // A background owner as the parameter's default, and one written before an input that may carry none (review 55 A).
    ['startChatGptBrowserLogin(input: Pick<CodexAppServerRequestOptions, "signal" | "waiters"> = {})',
      `startChatGptBrowserLogin(input: Pick<CodexAppServerRequestOptions, "signal" | "waiters"> = { waiters: ${fresh('login')} })`],
    ['return this.request("turn/start", params, options);', `return this.request("turn/start", params, { waiters: ${fresh('turn')}, ...options });`],
  ]);
  const ingress = edit(source('client/ingress.ts'), [
    ["import { CodexAppServerConnection } from './connection.js';", "import { CodexAppServerConnection } from './connection.js';\nimport { createCodexCallWaiters } from './joinedCall.js';"],
    ['return this.reply({ id, result }, true, owner);', `return this.reply({ id, result }, true, owner && { ...owner, waiters: ${fresh('reply')} });`],
  ]);
  const flows = codexForwardedOwners(new Map([
    ['provider-codex/src/node/client.ts', client], ['provider-codex/src/node/client/ingress.ts', ingress],
  ]));
  const verdicts = (method: string) => flows[method]!.map((site) => site.split(' ').at(-1));
  for (const method of ['logoutAccount', 'startThreadCompaction', 'steerTurn', 'updateThreadSettings', 'respond', 'startChatGptDeviceCodeLogin',
    'startChatGptBrowserLogin', 'startTurn']) {
    assert.deepEqual(verdicts(method), ['replaced'], method);
  }
  assert.deepEqual(verdicts('cancelAccountLogin'), ['forwarded']);
  for (const method of ['startThread', 'interruptTurn']) assert.deepEqual(verdicts(method), ['forwarded'], method);
});
