// ------------------------------------------------------------------------------------------------
//                openCodeTraceCloud.ts - The trace's cloud route: Vertex through an impersonated account over a nested external source (item 6, round 27)
// ------------------------------------------------------------------------------------------------

import { mkdirSync, writeFileSync } from 'node:fs';
import type { ServerResponse } from 'node:http';
import { dirname, join } from 'node:path';

/** The Vertex model the trace's second session runs, under OpenCode's own Vertex provider, its project and location fake. */
export const OPENCODE_TRACE_VERTEX = Object.freeze({ provider: 'google-vertex', model: 'trace-gemini', project: 'trace-project', location: 'us-central1' });
const FAKE = Object.freeze({ subject: 'trace-fake-subject-token-0000', sts: 'trace-fake-sts-token-0000', impersonated: 'trace-fake-impersonated-token-0000' });

/** What the loopback served the cloud route: the token exchange, the impersonation and the model's answer. */
export type OpenCodeTraceCloudServed = { sts: number; impersonations: number; vertex: number };

/** The run's Google places: the credential file `GOOGLE_APPLICATION_CREDENTIALS` names and the subject token its nested source reads. */
export function openCodeTraceCloudPlaces(root: string): [string, string][] {
  return [['$GOOGLE_APPLICATION_CREDENTIALS', join(root, 'google', 'impersonated.json')], ['$GOOGLE_SUBJECT_TOKEN_FILE', join(root, 'google', 'subject-token.txt')],
    ['$GOOGLE_CREDENTIALS_DIR', join(root, 'google')]];
}

/**
 * Plants an impersonated account whose `source_credentials` is an external account reading a subject-token file, every
 * endpoint it names on the loopback `origin` (the token exchange, and the impersonation through the JSON's own
 * `endpoint`, which `Impersonated` takes as its IAM endpoint), and returns the environment naming it and the Vertex
 * provider configured on the loopback too.
 */
export function planOpenCodeTraceCloud(root: string, origin: string) {
  const places = Object.fromEntries(openCodeTraceCloudPlaces(root));
  const [credentials, subject] = [places.$GOOGLE_APPLICATION_CREDENTIALS!, places.$GOOGLE_SUBJECT_TOKEN_FILE!];
  mkdirSync(dirname(credentials), { recursive: true });
  writeFileSync(subject, `${FAKE.subject}\n`);
  writeFileSync(credentials, JSON.stringify({ type: 'impersonated_service_account', endpoint: `${origin}/iam`,
    service_account_impersonation_url: `${origin}/iam/v1/projects/-/serviceAccounts/trace@${OPENCODE_TRACE_VERTEX.project}.iam.gserviceaccount.com:generateAccessToken`,
    source_credentials: { type: 'external_account', audience: '//iam.googleapis.com/projects/0/locations/global/workloadIdentityPools/trace/providers/trace',
      subject_token_type: 'urn:ietf:params:oauth:token-type:jwt', token_url: `${origin}/sts/v1/token`, credential_source: { file: subject } } }));
  const { provider, model, project, location } = OPENCODE_TRACE_VERTEX;
  return {
    env: { GOOGLE_APPLICATION_CREDENTIALS: credentials, GOOGLE_CLOUD_PROJECT: project },
    provider: { [provider]: { options: { project, location, baseURL: `${origin}/vertex` }, models: { [model]: { name: 'Trace Gemini' } } } },
  };
}

/** Answers `path` when it is one of the cloud route's loopback endpoints; false otherwise. */
export function serveOpenCodeTraceCloud(method: string, path: string, response: ServerResponse, served: OpenCodeTraceCloudServed): boolean {
  const json = (value: unknown) => {
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(value));
  };
  if (method !== 'POST') return false;
  if (path === '/sts/v1/token') {
    served.sts += 1;
    json({ access_token: FAKE.sts, issued_token_type: 'urn:ietf:params:oauth:token-type:access_token', token_type: 'Bearer', expires_in: 3600 });
    return true;
  }
  if (path.startsWith('/iam/') && path.endsWith(':generateAccessToken')) {
    served.impersonations += 1;
    json({ accessToken: FAKE.impersonated, expireTime: '2099-01-01T00:00:00Z' });
    return true;
  }
  if (!path.startsWith('/vertex/')) return false;
  served.vertex += 1;
  const answer = { candidates: [{ index: 0, content: { role: 'model', parts: [{ text: 'Traced.' }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 } };
  if (!path.includes(':stream')) {
    json(answer);
    return true;
  }
  response.writeHead(200, { 'content-type': 'text/event-stream' });
  response.end(`data: ${JSON.stringify(answer)}\n\n`);
  return true;
}
