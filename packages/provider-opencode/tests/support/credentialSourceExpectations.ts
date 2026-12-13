export type Source = keyof typeof credentialSourceContract;
type SourceContract = readonly [
  origin: 'raw' | 'configured',
  grammar: 'scalar' | 'header' | 'map',
  minimum: 1 | 8,
  written?: readonly ('json' | 'percent' | 'ini')[],
  references?: 'npm',
];

/**
 * Item 6 and D59 admission contract for OpenCode 2.2.5. The inputs below are taken from the vendored
 * config, providers and MCP guides and the 2.2.5 recorded API and ambient library inventories.
 * List noncanonical spellings of the input fields. Decoded text and canonical JSON apply everywhere.
 */
export const credentialSourceContract = {
  // Public options, sign-in inputs and integration/provider API responses.
  application: ['raw', 'scalar', 1],
  providerEnvironment: ['raw', 'scalar', 8],
  serverPassword: ['raw', 'scalar', 1],
  documentedVariable: ['raw', 'scalar', 1],
  designatedVariable: ['raw', 'scalar', 8],
  configuredEnvironmentCredential: ['configured', 'scalar', 1, ['json']],
  configuredEnvironmentValue: ['configured', 'scalar', 8, ['json']],
  savedAccountReport: ['raw', 'scalar', 1],
  savedAccountMetadata: ['raw', 'map', 1],
  mcpOAuthBasic: ['raw', 'scalar', 1],
  mcpOAuthForm: ['raw', 'scalar', 1, ['percent']],
  providerReport: ['configured', 'scalar', 8],
  resolvedProviderReport: ['raw', 'scalar', 8],
  baseUrlExpansion: ['raw', 'scalar', 8],
  // OpenCode's config guide defines JSON fields plus environment and file substitution.
  configurationField: ['configured', 'scalar', 1, ['json']],
  resolvedConfigurationField: ['raw', 'scalar', 1],
  configurationHeader: ['configured', 'header', 8, ['json']],
  resolvedConfigurationHeader: ['raw', 'header', 8],
  configurationMap: ['configured', 'map', 8, ['json']],
  resolvedConfigurationMap: ['raw', 'map', 8],
  configuredUrlQuery: ['configured', 'map', 8, ['ini', 'json', 'percent']],
  rawUrlQuery: ['raw', 'map', 8, ['json', 'percent']],
  credentialSubstitution: ['raw', 'scalar', 1, ['json']],
  inferredSubstitution: ['raw', 'scalar', 8, ['json']],
  credentialFileExpression: ['configured', 'scalar', 1, ['json']],
  inferredFileExpression: ['configured', 'scalar', 8, ['json']],
  // Bundled SDK variables, JSON settings and handoffs, OTLP lists, line headers and proxy URLs.
  libraryVariable: ['raw', 'scalar', 8],
  settingsVariable: ['configured', 'scalar', 8, ['json']],
  handoffVariable: ['raw', 'scalar', 8, ['json']],
  libraryCredentialFile: ['raw', 'scalar', 8],
  hostCredential: ['raw', 'scalar', 8, ['json']],
  hostEnvironment: ['raw', 'map', 8, ['json']],
  handoffToken: ['raw', 'scalar', 8, ['json']],
  ptyHandoffEnvironment: ['raw', 'scalar', 8, ['json']],
  otlpHeader: ['configured', 'header', 8, ['json', 'percent']],
  anthropicHeader: ['configured', 'header', 8, ['json']],
  inheritedProxy: ['raw', 'scalar', 8, ['percent']],
  proxyBasic: ['raw', 'scalar', 8],
  serviceProxy: ['raw', 'scalar', 8, ['json', 'percent']],
  settingsProxy: ['configured', 'scalar', 8, ['json', 'percent']],
  handoffProxy: ['raw', 'scalar', 8, ['json', 'percent']],
  // npm's config layers, registry credentials and percent-decoded proxy userinfo.
  npmEnvironment: ['configured', 'scalar', 8, [], 'npm'],
  npmConfiguration: ['configured', 'scalar', 8, ['ini', 'json'], 'npm'],
  npmSubstitution: ['raw', 'scalar', 8],
  npmExpandedField: ['raw', 'scalar', 8, [], 'npm'],
  npmBasic: ['raw', 'scalar', 8],
  npmKeyFile: ['raw', 'scalar', 8],
  npmRawProxy: ['raw', 'scalar', 8, ['percent'], 'npm'],
  npmConfiguredProxy: ['configured', 'scalar', 8, ['ini', 'json', 'percent'], 'npm'],
  // AWS profiles and cache, Google ADC and linked files.
  awsProfile: ['raw', 'scalar', 8],
  awsTokenFile: ['raw', 'scalar', 8],
  awsCache: ['raw', 'scalar', 8, ['json']],
  googleField: ['raw', 'scalar', 8, ['json', 'percent']],
  googleBasic: ['raw', 'scalar', 8],
  googleTokenFile: ['raw', 'scalar', 8, ['percent']],
  googleJsonToken: ['raw', 'scalar', 8, ['json', 'percent']],
  googleHeader: ['configured', 'header', 8, ['json']],
  googlePrivateKeyFile: ['raw', 'scalar', 8],
  // OpenCode and bundled Claude stores, service restart handoff and local service identities.
  openCodeAuth: ['raw', 'scalar', 8, ['json']],
  openCodeAuthMetadata: ['raw', 'map', 8, ['json']],
  servicePassword: ['raw', 'scalar', 8, ['json']],
  serviceBasic: ['raw', 'scalar', 8],
  serviceEnvironment: ['configured', 'map', 8, ['json']],
  serviceUnknownField: ['raw', 'scalar', 8, ['json']],
  claudeCredential: ['raw', 'scalar', 8, ['json']],
  claudeGatewayRefresh: ['raw', 'scalar', 8, ['percent']],
  claudeDeviceKey: ['raw', 'scalar', 8, ['json']],
  claudePrimaryApiKey: ['raw', 'scalar', 8, ['json']],
  claudeMcpHeader: ['configured', 'header', 8, ['json']],
  claudeMcpEnvironment: ['configured', 'map', 8, ['json']],
  claudeSettingsEnvironment: ['configured', 'map', 8, ['json']],
  servicePtyTicket: ['raw', 'scalar', 8, ['json']],
  tunnelCredential: ['raw', 'scalar', 8],
  ptyDaemonToken: ['raw', 'scalar', 8, ['json']],
  machineIdentity: ['raw', 'scalar', 8],
  clusterToken: ['raw', 'scalar', 8],
} as const satisfies Record<string, SourceContract>;

export function sourceContract(source: Source) {
  const [origin, grammar, minimum, written = [], references]: SourceContract = credentialSourceContract[source];
  return { origin, grammar, minimum, written, references };
}

/** Required cross-product dimensions, listed independently of the matrix generator and its example text. */
export const requiredCredentialShapes = ['reference', 'schemeReference', 'default', 'schemeWord', 'genuineScheme', 'shortScheme', 'singleTokenScheme', 'padded',
  'escaped', 'mixed', 'encodedScheme', 'namedDefault'] as const;

export function requiredCredentialNames(source: Source, shape: typeof requiredCredentialShapes[number]): readonly string[] {
  switch (source) {
    case 'configurationHeader':
    case 'otlpHeader':
    case 'anthropicHeader':
    case 'googleHeader':
    case 'claudeMcpHeader':
      return shape === 'namedDefault' ? ['X-Release-Version'] : ['Authorization', 'Proxy-Authorization', 'X-Auth-Token', 'X-Note', 'X-Release-Version'];
    case 'configurationMap':
    case 'configuredUrlQuery':
    case 'rawUrlQuery':
    case 'hostEnvironment':
    case 'openCodeAuthMetadata':
    case 'savedAccountMetadata':
    case 'serviceEnvironment':
    case 'claudeMcpEnvironment':
    case 'claudeSettingsEnvironment':
      return ['apiToKen', 'tokenDirectory', 'PWD'];
    default:
      return ['Authorization'];
  }
}
