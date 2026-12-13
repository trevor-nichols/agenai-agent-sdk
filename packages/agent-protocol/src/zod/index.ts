// ------------------------------------------------------------------------------------------------
//                index.ts - Deliberate Zod schema composition surface
// ------------------------------------------------------------------------------------------------

export {
  AgentApprovalOptionIdSchema,
  AgentArtifactIdSchema,
  AgentCollaborationIdSchema,
  AgentConfigurationRevisionIdSchema,
  AgentInstanceIdSchema,
  AgentIntegrationIdSchema,
  AgentIntegrationResourceIdSchema,
  AgentIntegrationServerIdSchema,
  AgentIntegrationToolIdSchema,
  AgentIsoDateTimeSchema,
  AgentItemIdSchema,
  AgentJsonValueSchema,
  AgentManagedContentIdSchema,
  AgentEnvironmentIdSchema,
  AgentEffectiveContentIdSchema,
  AgentCommandIdSchema,
  AgentExtensionIdSchema,
  AgentOperationIdSchema,
  AgentOperationInvocationIdSchema,
  AgentProviderConversationIdSchema,
  AgentProviderHistoryAnchorSchema,
  AgentProviderItemRefSchema,
  AgentProviderKeySchema,
  AgentProviderRefsSchema,
  AgentProviderRequestRefSchema,
  AgentProviderTurnRefSchema,
  AgentRequestFieldIdSchema,
  AgentRequestIdSchema,
  AgentSessionIdSchema,
  AgentGeneratedResourceIdSchema,
  AgentTurnIdSchema,
  AgentUsageObservationIdSchema,
  AgentUsagePopulationIdSchema,
  AgentUsageScopeIdSchema,
  AgentUsageViewIdSchema,
} from './foundation.js';
export {
  AgentErrorContextSchema,
  AgentErrorSchema,
  AgentFailureCategorySchema,
  AgentFailureQuotaReferenceSchema,
  AgentRecoveryHintSchema,
} from './failures.js';
export {
  AgentSessionBindingSchema,
  AgentSessionBranchSourceSchema,
  AgentSessionBranchInputSchema,
  AgentSessionConfigurationSchema,
  AgentSessionCreateInputSchema,
  AgentSessionOpenInputSchema,
  AgentSessionResumeInputSchema,
} from './sessions.js';
export {
  AgentSessionDecisionChoiceIdSchema,
  AgentSessionFormChoiceIdSchema,
  AgentSessionPlanReviewChoiceIdSchema,
  AgentSessionPlanIdSchema,
  AgentSessionPlanRevisionSchema,
  AgentSessionWorkspaceTargetSchema,
  AgentSessionDecisionConsequenceSchema,
  AgentSessionDecisionChoiceSchema,
  AgentSessionFormChoiceSchema,
  AgentSessionPlanSnapshotPortableSchema,
  AgentSessionPlanSnapshotSchema,
  AgentSessionPlanReviewChoiceSchema,
  AgentSessionDecisionRequestPortableSchema,
  AgentSessionDecisionRequestSchema,
  AgentSessionFormRequestPortableSchema,
  AgentSessionFormRequestSchema,
  AgentSessionPlanReviewRequestPortableSchema,
  AgentSessionPlanReviewRequestSchema,
  AgentSessionRequestPortableSchema,
  AgentSessionRequestSchema,
  AgentSessionDecisionResponsePortableSchema,
  AgentSessionDecisionResponseSchema,
  AgentSessionFormResponsePortableSchema,
  AgentSessionFormResponseSchema,
  AgentSessionPlanReviewResponsePortableSchema,
  AgentSessionPlanReviewResponseSchema,
  AgentSessionResponsePortableSchema,
  AgentSessionResponseSchema,
} from './sessionInteractions.js';
export {
  AgentBrowserActionDetailsSchema,
  AgentCollaborationToolCallDetailsSchema,
  AgentCommandExecutionDetailsSchema,
  AgentComputerActionDetailsSchema,
  AgentContentStreamKindSchema,
  AgentContextCompactionDetailsSchema,
  AgentDiffSummarySchema,
  AgentDynamicToolCallDetailsSchema,
  AgentFileChangeDetailsSchema,
  AgentFileChangeSchema,
  AgentImageViewDetailsSchema,
  AgentItemSnapshotSchema,
  AgentMcpToolCallDetailsSchema,
  AgentPlanStepSchema,
  AgentReviewDetailsSchema,
  AgentTurnCompletedPayloadSchema,
  AgentTurnInputContentCompositionSchema,
  AgentTurnInputContentSchema,
  AgentTurnInteractionModeSchema,
  AgentTurnInputPartSchema,
  AgentContentReferenceInputPartSchema,
  AgentTurnInterruptionInputSchema,
  AgentTurnRunInputSchema,
  AgentWebSearchDetailsSchema,
} from './turns.js';
export {
  AgentApprovalConsequenceSchema,
  AgentApprovalRequestSchema,
  AgentApprovalResolutionSchema,
  AgentElicitationRequestSchema,
  AgentRequestResolutionSchema,
  AgentRequestSchema,
} from './requests.js';
export {
  AgentOperationCatalogSchema,
  AgentOperationDescriptorSchema,
  AgentOperationFieldSchema,
  AgentOperationInvocationSchema,
  AgentOperationResultSchema,
} from './operations.js';
export {
  AgentManagedContentCatalogSchema,
  AgentManagedContentDescriptorSchema,
} from './managedContent.js';
export {
  AgentConfigurationCatalogSchema,
  AgentConfigurationDependentOptionsSchema,
  AgentConfigurationFieldPortableSchema,
  AgentConfigurationSelectionInputSchema,
  AgentConfigurationValueSchema,
} from './configuration.js';
export {
  AgentIntegrationCatalogSchema,
  AgentIntegrationDescriptorSchema,
  AgentMcpIntegrationDescriptorSchema,
} from './integrations.js';
export {
  AgentCollaborationControlInputSchema,
  AgentCollaborationNodeSchema,
  AgentCollaborationSpawnInputSchema,
} from './collaboration.js';
export { AgentGeneratedResourceDescriptorSchema } from './resources.js';
export {
  AgentApprovalCapabilitySchema,
  AgentCapabilitiesSchema,
  AgentContentReferenceInputCapabilitySchema,
} from './capabilities.js';
export { AgentArtifactDescriptorSchema } from './artifacts.js';
export { AgentContextUsageSchema, AgentEventSchema } from './events.js';
export {
  AgentTokenCountSchema,
  AgentTokenUsageCapabilityPortableSchema,
  AgentTokenUsageCapabilitySchema,
  AgentTokenUsageObservationPortableSchema,
  AgentTokenUsageObservationSchema,
  AgentTokenUsageViewSchema,
} from './usage.js';
export type { AgentProtocolSchemaTypeAssertions } from './typeEquality.generated.js';
export * from './accountQuota.js';

export * from './environmentFacts.js';
export * from './effectiveContent.js';
export * from './commands.js';
export { zodOutput } from './outputDefinition.js';
export * from './extensions.js';
export * from './environment.js';

export {
  AgentOutputSchemaPortableSchema,
  AgentOutputSchemaSchema,
  AgentStructuredOutputCapabilityPortableSchema,
  AgentStructuredOutputCapabilitySchema,
  AgentStructuredOutputRequestPortableSchema,
  AgentStructuredOutputRequestSchema,
  AgentStructuredOutputResultPortableSchema,
  AgentStructuredOutputResultSchema,
  AgentStructuredOutputNonJsonResultPortableSchema,
  AgentStructuredOutputNonJsonResultSchema,
} from './structuredOutput.js';
