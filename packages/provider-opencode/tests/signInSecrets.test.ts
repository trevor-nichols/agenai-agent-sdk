// ------------------------------------------------------------------------------------------------
//                signInSecrets.test.ts - Only the secrets among OpenCode's sign-in variables are protected (D32, item 6)
// ------------------------------------------------------------------------------------------------

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

import { openCodeSecretVariable } from '../src/node/credentialRoutes.js';
import { openCodeRecordingPath, type OpenCodeRecordedEvent } from '../src/testing/index.js';
import { collectOpenCodeTurn, createOpenCodeHarness, OPENCODE_TEST_SESSION, openCodeSyntheticTurn, openCodeTurn } from './support/harness.js';
import { SIGN_IN_EVIDENCE } from './support/signInVariables.js';

/** Every variable OpenCode 2.2.5 names for signing in that says where or as whom, by its documented meaning. */
const CONFIGURATION = [
  'AWS_ACCOUNT_ID', 'AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE', 'AWS_CONTAINER_CREDENTIALS_FULL_URI', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI',
  'AWS_CREDENTIAL_EXPIRATION', 'AWS_CREDENTIAL_SCOPE', 'AWS_DEFAULT_REGION', 'AWS_EC2_METADATA_DISABLED', 'AWS_PROFILE', 'AWS_REGION', 'AWS_ROLE_ARN',
  'AWS_ROLE_SESSION_NAME', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'AZURE_COGNITIVE_SERVICES_RESOURCE_NAME', 'AZURE_RESOURCE_NAME', 'CLOUDFLARE_ACCOUNT_ID',
  'CLOUDFLARE_GATEWAY_ID', 'GCLOUD_PROJECT', 'GCP_PROJECT', 'GOOGLE_APPLICATION_CREDENTIALS', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_VERTEX_LOCATION', 'GOOGLE_VERTEX_PROJECT', 'INFOMANIAK_PRODUCT_ID', 'NAME_OR_ID', 'TENANT_ID', 'VERTEX_LOCATION', 'WATSONX_AI_PROJECT_ID',
];

test('of every sign-in variable OpenCode 2.2.5\'s catalog, binary and documentation name, exactly the ids, regions, projects, names and '
  + 'switches are configuration; every key, token, secret and password is protected', () => {
  const names = new Set([...SIGN_IN_EVIDENCE.integrationCatalog.names, ...SIGN_IN_EVIDENCE.documentation.names,
    ...Object.values(SIGN_IN_EVIDENCE.providers.names).flat()]);
  assert.ok(names.size > 250);
  assert.deepEqual([...names].filter((name) => !openCodeSecretVariable(name)).sort(), CONFIGURATION);
  for (const secret of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', 'CLOUDFLARE_API_TOKEN', 'WATSONX_AI_APIKEY', 'CLARIFAI_PAT', 'FOO_TOKEN_ID',
    'FOO_SECRET_NAME']) {
    assert.ok(openCodeSecretVariable(secret), secret);
  }
});

const TOKEN = 'cf_tok_Q9zKp7wR2mX4vB8n';
/** OpenCode 2.2.5's own Cloudflare AI Gateway integration, beside the recorded catalog. */
const CLOUDFLARE = { id: 'cloudflare-ai-gateway', name: 'Cloudflare AI Gateway',
  methods: [{ type: 'env', names: ['CLOUDFLARE_API_TOKEN', 'CLOUDFLARE_ACCOUNT_ID', 'CLOUDFLARE_GATEWAY_ID'] }], connections: [] };
const message = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_gateway_slug', ordinal: 0 };
const call = { sessionID: OPENCODE_TEST_SESSION, assistantMessageID: 'msg_gateway_slug', id: 'call_gateway_slug' };
const answer = (slug: string) => `Deployed ${slug} from main to the test gateway gateway1 with agent opencode in 2026, turn 11; token ${TOKEN}.`;
const turn = (slug: string): readonly OpenCodeRecordedEvent[] => [
  { event: { type: 'session.tool.input.started', data: { ...call, name: 'read' } } },
  { event: { type: 'session.tool.called', data: { ...call, input: { filePath: `${slug}/notes.md` }, executed: true } } },
  { event: { type: 'session.tool.success', data: { ...call, content: [{ type: 'text', text: `${slug} notes` }], metadata: {}, executed: true } } },
  { event: { type: 'session.text.started', data: message } },
  { event: { type: 'session.text.delta', data: { ...message, delta: answer(slug) } } },
  { event: { type: 'session.text.ended', data: { ...message, text: answer(slug) } } },
];

for (const slug of ['dev', 'main', 'test', 'agent', 'opencode', 'gateway1']) {
  test(`a Cloudflare gateway id \`${slug}\` is configuration, so every turn completes with ordinary text as written and only the API token replaced`,
    { timeout: 30_000 }, async () => {
      const home = realpathSync(mkdtempSync(join(tmpdir(), 'agen-ai-opencode-gateway-')));
      const recorded = JSON.parse(readFileSync(openCodeRecordingPath('catalogs'), 'utf8')) as { integrations: { data: unknown[] } };
      const harness = await createOpenCodeHarness({ events: [openCodeSyntheticTurn(turn(slug), 'msg_gateway_slug')],
        integrations: { ...recorded.integrations, data: [...recorded.integrations.data, CLOUDFLARE] } } as never, {
        driverConfiguration: { credentials: 'harness-login', env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_CONFIG_HOME: join(home, '.config'),
          CLOUDFLARE_GATEWAY_ID: slug, CLOUDFLARE_ACCOUNT_ID: '0123456789abcdef0123456789abcdef', CLOUDFLARE_API_TOKEN: TOKEN } },
      });
      try {
        const { events } = await collectOpenCodeTurn(await harness.createSession(), openCodeTurn('Deploy', '11'));
        const last = events.at(-1);
        assert.equal(last?.type === 'turn.completed' ? last.payload.outcome : last?.type, 'completed');
        const text = events.flatMap((event) => (event.type === 'content.delta' && event.payload.streamKind === 'assistant_text' ? [event.payload.delta] : [])).join('');
        assert.equal(text, answer(slug).replace(TOKEN, '[REDACTED]'));
        const tool = events.find((event) => event.type === 'item.completed' && event.payload.itemKind === 'dynamic_tool_call');
        assert.ok(tool?.type === 'item.completed' && tool.payload.status === 'completed');
        assert.ok(events.every((event) => event.type !== 'turn.started' || event.turnId === '11'), 'the application\'s turn id as it gave it');
      } finally {
        await harness.dispose();
        rmSync(home, { recursive: true, force: true });
      }
    });
}
