// ------------------------------------------------------------------------------------------------
//                claudeStoreDrift.test.ts - Every section and field the installed Claude Code's own writers give its credential store is classified (item 6, review 23)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

import { CLAUDE_CREDENTIAL_STORE, type ClaudeStoreField } from '../src/node/ambient/claudeStore.js';
import { claudeStoreCensus, type ClaudeStoreCensus } from './support/claudeStoreCensus.js';

/** The installed Claude Code (`~/.local/share/claude/versions/<version>`, or the npm package's `cli.js`), read as text, never run. */
const BINARY = process.env.AGEN_AI_CLAUDE_CODE_BINARY;
/** Every field classified configuration or a record: the census reads the keys inside it as paths under it. */
const NESTED = new Set(Object.values(CLAUDE_CREDENTIAL_STORE).flatMap((section) => ('fields' in section
  ? Object.entries(section.fields).filter(([, field]) => field !== 'credential' && field !== 'private-key').map(([name]) => name) : [])));

/** Whether `path` (`field` or `field.key`) names a classified field: a key only under a record classifying it. */
function classified(fields: Readonly<Record<string, ClaudeStoreField>>, path: string): boolean {
  const [head, ...rest] = path.split('.');
  const field = Object.hasOwn(fields, head!) ? fields[head!] : undefined;
  if (field === undefined || rest.length === 0) return field !== undefined;
  return typeof field === 'object' && classified(field.fields, rest.join('.'));
}

/** Each section the list lacks, and each field or path of a record or entries section it does not classify; a value section found with fields. */
function unclassified(census: ClaudeStoreCensus): string[] {
  return [...census.sections].flatMap(([name, fields]) => {
    const section = Object.hasOwn(CLAUDE_CREDENTIAL_STORE, name) ? CLAUDE_CREDENTIAL_STORE[name]! : undefined;
    if (section === undefined) return [name];
    if (section.shape === 'secrets') return [];
    if ('field' in section) return [...fields].map((field) => `${name}.${field} (a ${section.shape} section)`);
    return [...fields].filter((field) => !classified(section.fields, field)).map((field) => `${name}.${field}`);
  });
}

test('the drift check fails on a field or section a writer adds that the list does not classify', () => {
  const code = 'function ro(){return Tt}async function a(e){await ro().mutate((s)=>({...s,claudeAiOauth:{...s.claudeAiOauth,accessToken:e,sessionSecret:e}}))}'
    + 'async function b(e,r){let n=ro(),t=1;await n.mutate((s)=>({...s,futureVault:{...s.futureVault,[e]:{vaultToken:r}}}))}'
    + 'async function c(e){let k={accessToken:e,deviceSecret:e};await ro().mutate((s)=>({...s,designOauth:XR(s.designOauth,k)}))}';
  const census = claudeStoreCensus(code, NESTED);
  assert.equal(census.writers, 3);
  assert.deepEqual(unclassified(census), ['claudeAiOauth.sessionSecret', 'futureVault', 'designOauth.deviceSecret']);
});

test('the drift check fails on a key a writer nests inside a configuration field, written there or built for it, and not on a builder\'s arguments', () => {
  const code = 'function ro(){return Tt}async function o(e){await ro().mutate((s)=>({...s,claudeAiOauth:{...s.claudeAiOauth,accessToken:e}}))}'
    + 'async function a(e,k){await ro().mutate((s)=>({...s,mcpOAuth:{...s.mcpOAuth,[e]:{...s.mcpOAuth?.[e],'
    + 'discoveryState:{...s.mcpOAuth?.[e]?.discoveryState,tokenlessRejectedAt:1,clientAssertionKey:k}}}))}'
    + 'async function b(e,k){let v={scopes:{grant:k}};await ro().mutate((s)=>({...s,designOauth:v}))}'
    + 'async function c(e,k){await ro().mutate((s)=>({...s,mcpOAuth:{...s.mcpOAuth,[e]:{discoveryState:pLs({previous:k,issuedBy:e})}}}))}';
  const census = claudeStoreCensus(code, NESTED);
  assert.equal(census.writers, 4);
  assert.deepEqual(unclassified(census), ['mcpOAuth.discoveryState.clientAssertionKey', 'designOauth.scopes.grant']);
});

test('the drift check reads what a builder returns into a configuration field: called there, through a wrapper, spread, or assigned '
  + 'to a variable the field holds; never a builder of one property\'s value', () => {
  const builders = 'function Zq({previous:e}){if(!e)return{authorizationServerUrl:""};return e.x?{oauthMetadataFound:!0,assertionKey:e}:{...e,sealKey:e}}'
    + 'function Wr(e){return e}function Tk(e){return{grantSecret:e}}function Ud(e){return{issuedSecret:e}}function Vb(e){return{lastSecret:e}}'
    + 'function Ps(e){return{probeSecret:e}}';
  const writer = (body: string) => `async function w(e,k){await ro().mutate((s)=>{${body}})}`;
  const code = 'function ro(){return Tt}async function o(e){await ro().mutate((s)=>({...s,claudeAiOauth:{...s.claudeAiOauth,accessToken:e}}))}' + builders
    + writer('return{...s,mcpOAuth:{...s.mcpOAuth,[e]:{discoveryState:Wr(Zq({previous:k}))}}}')
    + writer('return{...s,mcpOAuth:{...s.mcpOAuth,[e]:{discoveryState:{...Tk(k),tokenlessRejectedAt:Ps(k)}}}}')
    + writer('let h=Ud(k);return{...s,mcpOAuth:{...s.mcpOAuth,[e]:{discoveryState:h}}}')
    + writer('let v=Vb(k);return{...s,mcpOAuth:{...s.mcpOAuth,[e]:{discoveryState:{...v}}}}');
  const census = claudeStoreCensus(code, NESTED);
  assert.deepEqual(unclassified(census).sort(), ['assertionKey', 'grantSecret', 'issuedSecret', 'lastSecret', 'sealKey']
    .map((key) => `mcpOAuth.discoveryState.${key}`));
});

test('every section and field the installed Claude Code\'s own writers give its credential store is classified', {
  skip: !BINARY && 'set AGEN_AI_CLAUDE_CODE_BINARY to the installed Claude Code to check its credential store\'s fields', timeout: 120_000,
}, () => {
  const census = claudeStoreCensus(readFileSync(BINARY!).toString('latin1'), NESTED);
  assert.ok(census.writers >= 20, `the census found ${census.writers} writers (accessor ${census.accessor || 'none'})`);
  for (const [section, field] of [['claudeAiOauth', 'accessToken'], ['claudeAiOauth', 'refreshToken'], ['mcpOAuth', 'clientSecret'],
    ['mcpXaaIdp', 'idToken'], ['enterpriseGateway', 'jwt'], ['coworkRemoteDevice', 'privateKeyPkcs8B64']] as const) {
    assert.ok(census.sections.get(section)?.has(field), `the census reads ${section}.${field}`);
  }
  assert.deepEqual(unclassified(census), []);
});
