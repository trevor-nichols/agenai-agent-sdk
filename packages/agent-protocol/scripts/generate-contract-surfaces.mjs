// ------------------------------------------------------------------------------------------------
//                generate-contract-surfaces.mjs - Deterministic protocol export surface generator
// ------------------------------------------------------------------------------------------------

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// ------------------------------------------------------------------------------------------------
//                Generated Surface Model
// ------------------------------------------------------------------------------------------------

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sourceRoot = resolve(packageRoot, 'src');
const checkOnly = process.argv.includes('--check');

const publicSurfaces = {
  'public/index.ts': [
    '../foundation/index.js',
    '../structuredOutput/index.js',
    '../failures/index.js',
    '../accountQuota/index.js',
    '../sessions/index.js',
    '../sessionInteractions/index.js',
    '../turns/index.js',
    '../requests/index.js',
    '../operations/index.js',
    '../managedContent/index.js',
    '../effectiveContent/index.js',
    '../commands/index.js',
    '../extensions/index.js',
    '../environment/index.js',
    '../configuration/index.js',
    '../integrations/index.js',
    '../collaboration/index.js',
    '../resources/index.js',
    '../usage/index.js',
    '../capabilities/index.js',
    '../artifacts/index.js',
    '../events/index.js',
  ],
  'public/structuredOutput.ts': ['../structuredOutput/index.js'],
  'public/accountQuota.ts': ['../accountQuota/index.js'],
  'public/sessions.ts': ['../sessions/index.js'],
  'public/sessionInteractions.ts': ['../sessionInteractions/index.js'],
  'public/turns.ts': ['../turns/index.js'],
  'public/requests.ts': ['../requests/index.js'],
  'public/operations.ts': ['../operations/index.js'],
  'public/managedContent.ts': ['../managedContent/index.js'],
  'public/effectiveContent.ts': ['../effectiveContent/index.js'],
  'public/commands.ts': ['../commands/index.js'],
  'public/extensions.ts': ['../extensions/index.js'],
  'public/environment.ts': ['../environment/index.js'],
  'public/configuration.ts': ['../configuration/index.js'],
  'public/integrations.ts': ['../integrations/index.js'],
  'public/collaboration.ts': ['../collaboration/index.js'],
  'public/resources.ts': ['../resources/index.js'],
  'public/usage.ts': ['../usage/index.js'],
  'public/capabilities.ts': ['../capabilities/index.js'],
  'public/artifacts.ts': ['../artifacts/index.js'],
  'public/events.ts': ['../events/index.js'],
};

const equalityRecords = [
  ['AgentOutputSchema', 'AgentOutputSchemaSchema', 'structuredOutput'],
  ['AgentStructuredOutputCapability', 'AgentStructuredOutputCapabilitySchema', 'structuredOutput'],
  ['AgentStructuredOutputRequest', 'AgentStructuredOutputRequestSchema', 'structuredOutput'],
  ['AgentStructuredOutputResult', 'AgentStructuredOutputResultSchema', 'structuredOutput'],
  ['AgentStructuredOutputNonJsonResult', 'AgentStructuredOutputNonJsonResultSchema', 'structuredOutput'],
  ['AgentTurnCompletedPayload', 'AgentTurnCompletedPayloadSchema', 'turns'],
  ['AgentSessionWorkspaceTarget', 'AgentSessionWorkspaceTargetSchema', 'sessionInteractions'],
  ['AgentSessionDecisionConsequence', 'AgentSessionDecisionConsequenceSchema', 'sessionInteractions'],
  ['AgentSessionDecisionChoice', 'AgentSessionDecisionChoiceSchema', 'sessionInteractions'],
  ['AgentSessionDecisionRequest', 'AgentSessionDecisionRequestSchema', 'sessionInteractions'],
  ['AgentSessionDecisionResponse', 'AgentSessionDecisionResponseSchema', 'sessionInteractions'],
  ['AgentSessionFormChoice', 'AgentSessionFormChoiceSchema', 'sessionInteractions'],
  ['AgentSessionFormRequest', 'AgentSessionFormRequestSchema', 'sessionInteractions'],
  ['AgentSessionFormResponse', 'AgentSessionFormResponseSchema', 'sessionInteractions'],
  ['AgentSessionPlanSnapshot', 'AgentSessionPlanSnapshotSchema', 'sessionInteractions'],
  ['AgentSessionPlanReviewChoice', 'AgentSessionPlanReviewChoiceSchema', 'sessionInteractions'],
  ['AgentSessionPlanReviewRequest', 'AgentSessionPlanReviewRequestSchema', 'sessionInteractions'],
  ['AgentSessionPlanReviewResponse', 'AgentSessionPlanReviewResponseSchema', 'sessionInteractions'],
  ['AgentSessionRequest', 'AgentSessionRequestSchema', 'sessionInteractions'],
  ['AgentSessionResponse', 'AgentSessionResponseSchema', 'sessionInteractions'],
  ['AgentEffectiveContentCatalog', 'AgentEffectiveContentCatalogSchema', 'effectiveContent'],
  ['AgentEffectiveContentDescriptor', 'AgentEffectiveContentDescriptorSchema', 'effectiveContent'],
  ['AgentCommandCatalog', 'AgentCommandCatalogSchema', 'commands'],
  ['AgentCommandDescriptor', 'AgentCommandDescriptorSchema', 'commands'],
  ['AgentExtensionCatalog', 'AgentExtensionCatalogSchema', 'extensions'],
  ['AgentExtensionDescriptor', 'AgentExtensionDescriptorSchema', 'extensions'],
  ['AgentEnvironmentSnapshot', 'AgentEnvironmentSnapshotSchema', 'environment'],
  ['AgentEnvironmentInvalidation', 'AgentEnvironmentInvalidationSchema', 'environment'],
  ['AgentEnvironmentCapability', 'AgentEnvironmentCapabilitySchema', 'environment'],
  ['AgentContentReferenceInputPart', 'AgentContentReferenceInputPartSchema', 'turns'],
  ['AgentAccountQuotaSnapshot', 'AgentAccountQuotaSnapshotSchema', 'accountQuota'],
  ['AgentAccountQuotaWindow', 'AgentAccountQuotaWindowSchema', 'accountQuota'],
  ['AgentAccountQuotaReset', 'AgentAccountQuotaResetSchema', 'accountQuota'],
  ['AgentJsonValue', 'AgentJsonValueSchema', 'foundation'],
  ['AgentProviderRefs', 'AgentProviderRefsSchema', 'foundation'],
  ['AgentError', 'AgentErrorSchema', 'failures'],
  ['AgentErrorContext', 'AgentErrorContextSchema', 'failures'],
  ['AgentFailureCategory', 'AgentFailureCategorySchema', 'failures'],
  ['AgentFailureQuotaReference', 'AgentFailureQuotaReferenceSchema', 'failures'],
  ['AgentRecoveryHint', 'AgentRecoveryHintSchema', 'failures'],
  ['AgentSessionBinding', 'AgentSessionBindingSchema', 'sessions'],
  ['AgentSessionConfiguration', 'AgentSessionConfigurationSchema', 'sessions'],
  ['AgentSessionOpenInput', 'AgentSessionOpenInputSchema', 'sessions'],
  ['AgentTurnInputContent', 'AgentTurnInputContentSchema', 'turns'],
  ['AgentTurnRunInput', 'AgentTurnRunInputSchema', 'turns'],
  ['AgentTurnInterruptionInput', 'AgentTurnInterruptionInputSchema', 'turns'],
  ['AgentItemSnapshot', 'AgentItemSnapshotSchema', 'turns'],
  ['AgentApprovalConsequence', 'AgentApprovalConsequenceSchema', 'requests'],
  ['AgentApprovalCapability', 'AgentApprovalCapabilitySchema', 'capabilities'],
  ['AgentRequest', 'AgentRequestSchema', 'requests'],
  ['AgentRequestResolution', 'AgentRequestResolutionSchema', 'requests'],
  ['AgentOperationCatalog', 'AgentOperationCatalogSchema', 'operations'],
  ['AgentOperationDescriptor', 'AgentOperationDescriptorSchema', 'operations'],
  ['AgentOperationInvocation', 'AgentOperationInvocationSchema', 'operations'],
  ['AgentOperationResult', 'AgentOperationResultSchema', 'operations'],
  ['AgentManagedContentCatalog', 'AgentManagedContentCatalogSchema', 'managedContent'],
  ['AgentManagedContentDescriptor', 'AgentManagedContentDescriptorSchema', 'managedContent'],
  ['AgentConfigurationCatalog', 'AgentConfigurationCatalogSchema', 'configuration'],
  ['AgentConfigurationDependentOptions', 'AgentConfigurationDependentOptionsSchema', 'configuration'],
  ['AgentConfigurationSelectionInput', 'AgentConfigurationSelectionInputSchema', 'configuration'],
  ['AgentIntegrationCatalog', 'AgentIntegrationCatalogSchema', 'integrations'],
  ['AgentIntegrationDescriptor', 'AgentIntegrationDescriptorSchema', 'integrations'],
  ['AgentMcpIntegrationDescriptor', 'AgentMcpIntegrationDescriptorSchema', 'integrations'],
  ['AgentCollaborationNode', 'AgentCollaborationNodeSchema', 'collaboration'],
  ['AgentCollaborationSpawnInput', 'AgentCollaborationSpawnInputSchema', 'collaboration'],
  ['AgentCollaborationControlInput', 'AgentCollaborationControlInputSchema', 'collaboration'],
  ['AgentGeneratedResourceDescriptor', 'AgentGeneratedResourceDescriptorSchema', 'resources'],
  ['AgentTokenCount', 'AgentTokenCountSchema', 'usage'],
  ['AgentTokenUsageView', 'AgentTokenUsageViewSchema', 'usage'],
  ['AgentTokenUsageObservation', 'AgentTokenUsageObservationSchema', 'usage'],
  ['AgentTokenUsageCapability', 'AgentTokenUsageCapabilitySchema', 'usage'],
  ['AgentCapabilities', 'AgentCapabilitiesSchema', 'capabilities'],
  ['AgentArtifactDescriptor', 'AgentArtifactDescriptorSchema', 'artifacts'],
  ['AgentEvent', 'AgentEventSchema', 'events'],
];

function header(fileName, purpose) {
  return [
    '// ------------------------------------------------------------------------------------------------',
    `//                ${fileName} - ${purpose}`,
    '// ------------------------------------------------------------------------------------------------',
    '',
    '// This file is generated by scripts/generate-contract-surfaces.mjs. Do not edit by hand.',
    '',
  ].join('\n');
}

function writeGenerated(relativePath, source) {
  const targetPath = resolve(sourceRoot, relativePath);
  const content = source.endsWith('\n') ? source : `${source}\n`;
  let existing = null;
  try {
    existing = readFileSync(targetPath, 'utf8');
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  if (existing === content) return;
  if (checkOnly) {
    throw new Error(`Generated protocol surface is stale: ${relativePath}`);
  }
  mkdirSync(dirname(targetPath), { recursive: true });
  writeFileSync(targetPath, content);
}

// ------------------------------------------------------------------------------------------------
//                Plain Public Barrels
// ------------------------------------------------------------------------------------------------

for (const [relativePath, modules] of Object.entries(publicSurfaces)) {
  writeGenerated(
    relativePath,
    [
      header(relativePath.split('/').at(-1), 'Plain agent protocol exports'),
      ...modules.map((module) => `export * from '${module}';`),
      '',
    ].join('\n'),
  );
}

// ------------------------------------------------------------------------------------------------
//                Schema-to-Plain-Type Equality Proof
// ------------------------------------------------------------------------------------------------

const typesByModule = new Map();
const schemasByModule = new Map();
for (const [typeName, schemaName, moduleName] of equalityRecords) {
  typesByModule.set(moduleName, [...(typesByModule.get(moduleName) ?? []), typeName]);
  schemasByModule.set(moduleName, [...(schemasByModule.get(moduleName) ?? []), schemaName]);
}

const imports = ["import type { z } from 'zod/v4';", ''];
for (const [moduleName, typeNames] of [...typesByModule].sort()) {
  const plainModule = moduleName === 'foundation'
    ? '../foundation/types.js'
    : `../${moduleName}/types.js`;
  imports.push(
    `import type { ${typeNames.sort().join(', ')} } from '${plainModule}';`,
  );
}
for (const [moduleName, schemaNames] of [...schemasByModule].sort()) {
  imports.push(
    `import { ${schemaNames.sort().join(', ')} } from './${moduleName}.js';`,
  );
}

const assertions = equalityRecords.flatMap(([typeName, schemaName]) => [
  `  Assert<Extends<z.output<typeof ${schemaName}>, ${typeName}>>,`,
  `  Assert<Extends<${typeName}, z.output<typeof ${schemaName}>>>,`,
]);

writeGenerated(
  'zod/typeEquality.generated.ts',
  [
    header('typeEquality.generated.ts', 'Schema and plain type equality proof'),
    ...imports,
    '',
    'type Extends<Left, Right> = [Left] extends [Right] ? true : false;',
    'type Assert<Value extends true> = Value;',
    '',
    'export type AgentProtocolSchemaTypeAssertions = readonly [',
    ...assertions,
    '];',
    '',
  ].join('\n'),
);

process.stdout.write(
  `${checkOnly ? 'Checked' : 'Generated'} agent protocol contract surfaces.\n`,
);
