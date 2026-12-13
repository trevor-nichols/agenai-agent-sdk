import type { AgentProviderSessionContext } from '@agen-ai/agent-runtime';
import type { CodexPreparedSkillLoading } from './skillRoots.js';
import type { ProviderEnvironmentSource } from '@agen-ai/provider-kit/node';

/** The instance's environment source and the application's additional skill roots, supplied by the driver. */
export interface CodexEnvironmentRuntime {
  readonly source: ProviderEnvironmentSource;
  readonly prepareSkillLoading: (context: AgentProviderSessionContext) => Promise<CodexPreparedSkillLoading>;
}
