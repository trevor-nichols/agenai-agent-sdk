// ------------------------------------------------------------------------------------------------
//                testRoute.ts - The credential route a test runs on unless it asks for another
// ------------------------------------------------------------------------------------------------
// On macOS the default `harness-login` route makes Claude's keychain untraced (src/node/ambient.ts): a
// warning and partial protection on that platform only, which a test about anything else would see.
// The shared harnesses (harness.ts, realPeer.ts, ambientTurns.ts) run on the API-key route with this fake
// key unless a test asks for another; tests/keychain.test.ts asks for the sign-in route. The credential
// replays keep the provider's own default, since their routes and credential-free runs are the design.

export const TEST_CREDENTIALS = Object.freeze({ apiKey: 'sk-ant-api03-FAKE-0000-test-route-key' });
