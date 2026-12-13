// ------------------------------------------------------------------------------------------------
//                usage.ts - Whether OpenCode can use a cloud family's providers, by its own report (item 6) - Dependencies: configurationDocuments
// ------------------------------------------------------------------------------------------------

import type { OpenCodeConfigurationDocument, OpenCodeConfigurationJson as Json } from '../configurationDocuments.js';
import { openCodeEffectiveConfiguration, openCodeProviderEntries } from '../configurationFieldMapping.js';

/**
 * The families whose credential sources the provider cannot read: tokens a cloud chain or the Azure CLI derives, the
 * Claude agent's keychain, and the session token GitHub Copilot's Auto routing mints from the account's (2.4.2's
 * `GithubCopilotPlugin.route`: `POST <baseURL>/auto`, held in memory, sent as `Copilot-Session-Token`).
 */
export type OpenCodeCloudFamily = 'amazon-bedrock' | 'google-vertex' | 'claude-agent' | 'azure' | 'github-copilot';

/** The variables OpenCode loads a family's provider on by itself (Bedrock's `Oz`, Vertex's project), for an OpenCode with no report. */
const LOADING: Readonly<Record<OpenCodeCloudFamily, readonly string[]>> = {
  'amazon-bedrock': ['AWS_PROFILE', 'AWS_ACCESS_KEY_ID', 'AWS_WEB_IDENTITY_TOKEN_FILE', 'AWS_CONTAINER_CREDENTIALS_RELATIVE_URI', 'AWS_CONTAINER_CREDENTIALS_FULL_URI'],
  'google-vertex': ['GOOGLE_VERTEX_PROJECT', 'GOOGLE_CLOUD_PROJECT', 'GCP_PROJECT', 'GCLOUD_PROJECT'],
  'claude-agent': [],
  azure: [],
  'github-copilot': ['COPILOT_GITHUB_TOKEN'],
};
/** Families with no package of their own, known by their provider's id: the Claude agent, and Copilot (OpenAI's and Anthropic's packages). */
const BY_ID = new Set<string>(['claude-agent', 'github-copilot']);

const record = (value: unknown): Json | undefined =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : undefined;
/**
 * OpenCode's own predicate for a family's providers: its package, `@opencode/ai/providers/<family>…` (`Bz`), or, for a
 * family with no package of its own, its id (`Ai.claudeAgent`, `SH.githubCopilot`).
 */
const inFamily = (provider: unknown, family: string) => [record(provider)?.npm, record(provider)?.package]
  .some((name) => typeof name === 'string' && name.startsWith(`@opencode/ai/providers/${family}`))
  || (BY_ID.has(family) && [record(provider)?.id, record(provider)?.integrationID].includes(family));

/**
 * Whether OpenCode can use one of the family's providers: one it reports (`GET /api/provider`, its available providers,
 * as it re-reports them on `provider.updated`), or, for an OpenCode without that route (`null`), one its configuration
 * names by id or package or by a top-level `model` or `small_model`, or one its environment loads.
 */
export function openCodeFamilyInUse(report: unknown, documents: readonly OpenCodeConfigurationDocument[],
  env: Readonly<Record<string, string>>, family: OpenCodeCloudFamily): boolean {
  if (report !== null) {
    const data = record(report)?.data;
    return (Array.isArray(data) ? data : []).some((provider) => inFamily(provider, family));
  }
  return LOADING[family].some((name) => env[name]) || documents.some((input) => {
    const document = openCodeEffectiveConfiguration(input);
    return document && (openCodeProviderEntries(document).some(({ id, value }) => id.startsWith(family) || inFamily(value, family))
      || [document.model, document.small_model].some((model) => typeof model === 'string' && model.startsWith(family)));
  });
}
