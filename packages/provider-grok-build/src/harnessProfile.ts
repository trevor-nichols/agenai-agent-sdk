// ------------------------------------------------------------------------------------------------
//                harnessProfile.ts - Grok Build's effective environment observation support
// ------------------------------------------------------------------------------------------------

const domains = ['content', 'commands', 'extensions', 'integrations'] as const;
export const GROK_BUILD_ENVIRONMENT_CAPABILITY = { kind: 'read', domains } as const;
