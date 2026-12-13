// ------------------------------------------------------------------------------------------------
//                credentialCrossAppRequests.test.ts - What cross-app access's token requests send of Claude Code's stored secrets (K-L2)
// ------------------------------------------------------------------------------------------------
// Cross-app access (ms001-lead-evidence.md C2) sends a server's configured client secret to the MCP authorization server as
// Basic over both parts `encodeURIComponent`-encoded, or as form fields; the identity provider's secret (`mcpXaaIdpConfig`,
// keyed by issuer) with the settings' `xaaIdp.clientId` through the SDK, a string the settings schema lets be empty
// (2.1.328 byte 284246782, 2.1.332 byte 306251982); and the cached ID token as `subject_token`.

import assert from 'node:assert/strict';
import test from 'node:test';

import { writeFiles } from './support/ambientTurns.js';
import { temporaryDirectory } from './support/harness.js';
import { assertCuts, assertSpellings, field, LATER, sdkSpellings, storeKey, xaaBasic } from './support/tokenRequestStores.js';

const XAA = { type: 'http', url: 'https://atlas.example.invalid/mcp', id: 'atlas-client/1', secret: "test-value-0006 (xaa)!~'*+/=é" };
const PARTNER = { type: 'http', url: 'https://linear.example.invalid/mcp', id: 'linear client+1' };
const IDP = { issuer: 'https://IdP.example.invalid', key: 'https://idp.example.invalid/', id: 'idp client+1', secret: 'test-value-0007+/ =%&-idp',
  idToken: 'test-value-0008.idp+token/=&x' };
const OTHER_IDP = { key: 'https://other-idp.example.invalid/', secret: 'test-value-0009/other=idp' };

/** The identity provider's stored secrets and its settings (`xaaIdp`), and with `crossApp` the cross-app server's secret and its user scope. */
async function writeStores(home: string, xaaIdp: Record<string, unknown> | undefined, crossApp = false): Promise<void> {
  await writeFiles(home, {
    '.claude/.credentials.json': {
      ...(xaaIdp ? { mcpXaaIdpConfig: { [IDP.key]: { clientSecret: IDP.secret }, [OTHER_IDP.key]: { clientSecret: OTHER_IDP.secret } } } : {}),
      ...(crossApp ? { mcpOAuthClientConfig: { [storeKey('atlas', XAA)]: { clientSecret: XAA.secret } } } : {}),
    },
    ...(xaaIdp ? { '.claude/settings.json': { xaaIdp: { issuer: IDP.issuer, ...xaaIdp, callbackPort: 8080 } } } : {}),
    ...(crossApp ? { '.claude/.claude.json': { mcpServers: {
      atlas: { type: XAA.type, url: XAA.url, oauth: { clientId: XAA.id, xaa: true } },
      linear: { type: PARTNER.type, url: PARTNER.url, oauth: { clientId: PARTNER.id } },
    } } } : {}),
  });
}

test('a cross-app server\'s configured secret is replaced in its percent-encoded Basic, the SDK\'s Basic and its form field, with its own client ID', {
  timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeStores(home, undefined, true);
  const sdk = await sdkSpellings(XAA.id, XAA.secret);
  const shown = [xaaBasic(PARTNER.id, XAA.secret), btoa(`${PARTNER.id}:${XAA.secret}`)];
  await assertSpellings(t, home, `atlas at ${XAA.url} as ${XAA.id}, linear as ${PARTNER.id}`, [xaaBasic(XAA.id, XAA.secret), sdk.basic!, sdk.secret], shown);
});

test('an identity provider\'s secret is replaced in the SDK\'s Basic with the settings\' client ID, and a secret beside another issuer only in its field', {
  timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeStores(home, { clientId: IDP.id });
  const idp = await sdkSpellings(IDP.id, IDP.secret);
  await assertSpellings(t, home, `${IDP.issuer} as ${IDP.id}`, [idp.basic!, idp.secret, field('client_secret', OTHER_IDP.secret)],
    [btoa(`${IDP.id}:${OTHER_IDP.secret}`)]);
});

test('an identity provider\'s explicitly empty client ID is the one its secret\'s Basic is sent with', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeStores(home, { clientId: '' });
  const idp = await sdkSpellings('', IDP.secret);
  assert.equal(idp.basic, btoa(`:${IDP.secret}`));
  await assertSpellings(t, home, `${IDP.issuer} with an empty client ID`, [idp.basic!, idp.secret], [btoa(`:${OTHER_IDP.secret}`)]);
});

test('an identity provider with no client ID fails the settings schema, so no Basic of its secret is sent: only its field is replaced', {
  timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeStores(home, {});
  const idp = await sdkSpellings(undefined, IDP.secret);
  assert.equal(idp.basic, btoa(`undefined:${IDP.secret}`), 'the SDK spells a missing client ID');
  await assertSpellings(t, home, `${IDP.issuer} without a client ID`, [idp.secret], [idp.basic!, btoa(`:${IDP.secret}`)]);
});

test('the identity provider\'s cached ID token is replaced as the `subject_token` field cross-app access sends', { timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeFiles(home, { '.claude/.credentials.json': { mcpXaaIdp: { [IDP.key]: { idToken: IDP.idToken, expiresAt: LATER } } } });
  await assertSpellings(t, home, `${IDP.issuer} signed in`, [field('subject_token', IDP.idToken)], [IDP.key]);
});

test('cross-app access\'s Basic and the identity provider\'s Basic are replaced from half their length where a stream ends or starts', {
  timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeStores(home, { clientId: IDP.id }, true);
  const idp = await sdkSpellings(IDP.id, IDP.secret);
  await assertCuts(t, home, [xaaBasic(XAA.id, XAA.secret), idp.basic!]);
});
