// ------------------------------------------------------------------------------------------------
//                credentialGatewayRequests.test.ts - What the gateways' token refreshes send of Claude Code's stored tokens (K-L3, K-L5)
// ------------------------------------------------------------------------------------------------
// The enterprise gateway's `idpRefreshToken`, 2.1.332's hybrid gateway grant's `refreshToken`, and its gateway sign-in's
// `idpRefreshToken` (`hybridGatewayAuth`, 2.1.332 byte 332748631, refreshed at byte 308372010 by a `URLSearchParams` body)
// are sent as form fields.

import test from 'node:test';

import { writeFiles } from './support/ambientTurns.js';
import { temporaryDirectory } from './support/harness.js';
import { assertCuts, assertSpellings, field, LATER } from './support/tokenRequestStores.js';

const GATEWAY = 'test-value-0010+/ =%&é-gateway-refresh';
const HYBRID = 'test-value-0011+/ =%&é-hybrid-refresh';
const HYBRID_AUTH = 'test-value-0014+/ =%&é-hybrid-idp-refresh';
const ORGANIZATION = '00000000-0000-4000-8000-000000000002';

const STORES = {
  enterpriseGateway: { url: 'https://gateway.example.invalid', jwt: 'test-value-0012-gateway-jwt', idpRefreshToken: GATEWAY, expiresAt: LATER },
  hybridGatewayIdp: { binding: { organizationUuid: ORGANIZATION, gatewayUrl: 'https://hybrid.example.invalid', clientId: 'hybrid-client-0004',
    scopes: 'openid', bearerTokenType: 'id_token' }, accountUuid: '00000000-0000-4000-8000-000000000001',
  tokenEndpoint: 'https://idp.example.invalid/token', bearer: 'test-value-0013-hybrid-bearer', refreshToken: HYBRID },
  hybridGatewayAuth: { url: 'https://hybrid.example.invalid', organizationUuid: ORGANIZATION, jwt: 'test-value-0015-hybrid-jwt',
    idpRefreshToken: HYBRID_AUTH, expiresAt: LATER },
} as const;

const write = (home: string, store: keyof typeof STORES) => writeFiles(home, { '.claude/.credentials.json': { [store]: STORES[store] } });

for (const [store, token] of [['enterpriseGateway', GATEWAY], ['hybridGatewayIdp', HYBRID], ['hybridGatewayAuth', HYBRID_AUTH]] as const) {
  test(`${store}'s refresh token is replaced as the form field its refresh sends`, { timeout: 60_000 }, async (t) => {
    const home = await temporaryDirectory(t);
    await write(home, store);
    await assertSpellings(t, home, `${store} at https://hybrid.example.invalid`, [field('refresh_token', token)], [ORGANIZATION]);
  });
}

test('a gateway refresh token\'s form field is replaced from half its length where a stream ends or starts, and released below it', {
  timeout: 60_000 }, async (t) => {
  const home = await temporaryDirectory(t);
  await writeFiles(home, { '.claude/.credentials.json': STORES });
  await assertCuts(t, home, [field('refresh_token', GATEWAY), field('refresh_token', HYBRID_AUTH)]);
});
