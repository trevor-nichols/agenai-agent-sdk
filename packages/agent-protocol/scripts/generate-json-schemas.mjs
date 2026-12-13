// ------------------------------------------------------------------------------------------------
//                generate-json-schemas.mjs - Deterministic protocol JSON Schema generator
// ------------------------------------------------------------------------------------------------

import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import { z } from 'zod/v4';
import { AgentEffectiveContentCatalogPortableSchema } from '../src/zod/effectiveContent.ts';
import { AgentCommandCatalogPortableSchema } from '../src/zod/commands.ts';
import { AgentExtensionCatalogPortableSchema } from '../src/zod/extensions.ts';
import { AgentEnvironmentSnapshotPortableSchema } from '../src/zod/environment.ts';


import { AgentAccountQuotaSnapshotPortableSchema } from '../src/zod/accountQuota.ts';
import { AgentArtifactDescriptorSchema } from '../src/zod/artifacts.ts';
import { AgentCapabilitiesPortableSchema } from '../src/zod/capabilities.ts';
import {
  AgentCollaborationControlInputSchema,
  AgentCollaborationNodePortableSchema,
  AgentCollaborationSpawnInputSchema,
} from '../src/zod/collaboration.ts';
import {
  AgentConfigurationCatalogPortableSchema,
  AgentConfigurationSelectionInputSchema,
} from '../src/zod/configuration.ts';
import { AgentEventPortableSchema } from '../src/zod/events.ts';
import { AgentErrorSchema } from '../src/zod/failures.ts';
import { AgentIntegrationCatalogPortableSchema } from '../src/zod/integrations.ts';
import { AgentManagedContentCatalogPortableSchema } from '../src/zod/managedContent.ts';
import {
  AgentOperationCatalogPortableSchema,
  AgentOperationInvocationPortableSchema,
  AgentOperationResultPortableSchema,
} from '../src/zod/operations.ts';
import {
  AgentOutputSchemaPortableSchema,
  AgentStructuredOutputCapabilityPortableSchema,
  AgentStructuredOutputRequestPortableSchema,
  AgentStructuredOutputResultPortableSchema,
} from '../src/zod/structuredOutput.ts';
import { AGENT_PROTOCOL_VERSION } from '../src/foundation/types.ts';
import {
  AgentRequestPortableSchema,
  AgentRequestResolutionPortableSchema,
} from '../src/zod/requests.ts';
import { AgentGeneratedResourceDescriptorPortableSchema } from '../src/zod/resources.ts';
import {
  AgentSessionBindingSchema,
  AgentSessionConfigurationPortableSchema,
  AgentSessionOpenInputPortableSchema,
} from '../src/zod/sessions.ts';
import {
  AgentSessionDecisionRequestPortableSchema,
  AgentSessionDecisionResponsePortableSchema,
  AgentSessionFormRequestPortableSchema,
  AgentSessionFormResponsePortableSchema,
  AgentSessionPlanReviewRequestPortableSchema,
  AgentSessionPlanReviewResponsePortableSchema,
  AgentSessionRequestPortableSchema,
  AgentSessionResponsePortableSchema,
} from '../src/zod/sessionInteractions.ts';
import {
  AgentTurnCompletedPayloadPortableSchema,
  AgentTurnInputContentSchema,
  AgentTurnRunInputPortableSchema,
} from '../src/zod/turns.ts';
import {
  AgentTokenUsageCapabilityPortableSchema,
  AgentTokenUsageObservationPortableSchema,
} from '../src/zod/usage.ts';

// ------------------------------------------------------------------------------------------------
//                Curated Protocol Contract Matrix
// ------------------------------------------------------------------------------------------------

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outputPath = resolve(packageRoot, 'src/jsonSchema/generated.ts');
const checkOnly = process.argv.includes('--check');
const dialect = 'https://json-schema.org/draft/2020-12/schema';
const failureParserInvariants = [
  'failure_quota_category',
  'quota_reset_observation_ordering',
  'serialized_failure_bytes',
];

const structuredSchemaParserInvariants = [
  'bounded_plain_json_data',
  'serialized_utf8_bytes',
  'schema_node_and_depth_limits',
  'exact_required_properties',
  'consistent_schema_bounds',
  'unique_string_enum_values',
  'normalized_nullable_branches',
  'root_schema_dialect_only',
];
const structuredResultParserInvariants = [
  'bounded_plain_json_data',
  'structured_value_node_and_depth_limits',
  'structured_value_collection_limits',
  'serialized_utf8_bytes',
  'structured_issue_utf8_bytes',
];

const tokenUsageObservationParserInvariants = [
  'bounded_acyclic_input',
  'usage_canonical_reasons',
  'usage_exact_requires_complete_coverage',
  'usage_counter_subsets',
  'usage_count_basis_consistency',
  'usage_measurement_matches_view_accounting',
  'usage_initial_epoch_cause',
  'usage_detail_containment',
  'usage_model_row_order_and_reconciliation',
];
const tokenUsageCapabilityParserInvariants = [
  'canonical_token_usage_reported_counters',
  'canonical_token_usage_attribution_kinds',
  'unique_token_usage_view_ids',
  'single_authoritative_token_usage_view',
  'token_usage_count_basis_consistency',
];

const definitions = [
  {
    exportName: 'AGENT_OUTPUT_SCHEMA_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.output-schema',
    direction: 'input',
    schema: AgentOutputSchemaPortableSchema,
    parserInvariants: structuredSchemaParserInvariants,
  },
  {
    exportName: 'AGENT_STRUCTURED_OUTPUT_CAPABILITY_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.structured-output-capability',
    direction: 'output',
    schema: AgentStructuredOutputCapabilityPortableSchema,
  },
  {
    exportName: 'AGENT_STRUCTURED_OUTPUT_REQUEST_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.structured-output-request',
    direction: 'input',
    schema: AgentStructuredOutputRequestPortableSchema,
    parserInvariants: structuredSchemaParserInvariants,
  },
  {
    exportName: 'AGENT_STRUCTURED_OUTPUT_RESULT_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.structured-output-result',
    direction: 'output',
    schema: AgentStructuredOutputResultPortableSchema,
    parserInvariants: structuredResultParserInvariants,
  },
  {
    exportName: 'AGENT_TURN_COMPLETED_PAYLOAD_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.turn-completed-payload',
    direction: 'output',
    schema: AgentTurnCompletedPayloadPortableSchema,
    parserInvariants: [...failureParserInvariants, ...structuredResultParserInvariants],
  },
  {
    exportName: 'AGENT_SESSION_DECISION_REQUEST_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.session-decision-request',
    direction: 'output',
    schema: AgentSessionDecisionRequestPortableSchema,
    parserInvariants: ['bounded_acyclic_json_data', 'utf16_text_lengths', 'utf8_field_bytes', 'serialized_utf8_bytes', 'unique_choice_ids'],
  },
  {
    exportName: 'AGENT_SESSION_DECISION_RESPONSE_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.session-decision-response',
    direction: 'input',
    schema: AgentSessionDecisionResponsePortableSchema,
    parserInvariants: ['bounded_acyclic_json_data', 'utf8_field_bytes', 'serialized_utf8_bytes', 'offered_choice_membership'],
  },
  {
    exportName: 'AGENT_SESSION_FORM_REQUEST_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.session-form-request',
    direction: 'output',
    schema: AgentSessionFormRequestPortableSchema,
    parserInvariants: ['bounded_acyclic_json_data', 'utf16_text_lengths', 'utf8_field_bytes', 'serialized_utf8_bytes', 'unique_choice_ids', 'unique_choice_actions', 'unique_field_ids', 'unique_choice_values', 'field_selection_bounds'],
  },
  {
    exportName: 'AGENT_SESSION_FORM_RESPONSE_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.session-form-response',
    direction: 'input',
    schema: AgentSessionFormResponsePortableSchema,
    parserInvariants: ['bounded_acyclic_json_data', 'utf16_text_lengths', 'utf8_field_bytes', 'serialized_utf8_bytes', 'offered_choice_membership', 'offered_action_correlation', 'field_answer_correlation', 'unique_choice_selections', 'exact_plan_revision', 'request_kind_correlation'],
  },
  {
    exportName: 'AGENT_SESSION_PLAN_REVIEW_REQUEST_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.session-plan-review-request',
    direction: 'output',
    schema: AgentSessionPlanReviewRequestPortableSchema,
    parserInvariants: ['bounded_acyclic_json_data', 'utf16_text_lengths', 'utf8_field_bytes', 'serialized_utf8_bytes', 'unique_choice_ids', 'unique_choice_actions', 'plan_text_utf8_bytes'],
  },
  {
    exportName: 'AGENT_SESSION_PLAN_REVIEW_RESPONSE_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.session-plan-review-response',
    direction: 'input',
    schema: AgentSessionPlanReviewResponsePortableSchema,
    parserInvariants: ['bounded_acyclic_json_data', 'utf16_text_lengths', 'utf8_field_bytes', 'serialized_utf8_bytes', 'offered_choice_membership', 'offered_action_correlation', 'field_answer_correlation', 'unique_choice_selections', 'exact_plan_revision', 'request_kind_correlation'],
  },
  {
    exportName: 'AGENT_SESSION_REQUEST_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.session-request',
    direction: 'output',
    schema: AgentSessionRequestPortableSchema,
    parserInvariants: ['bounded_acyclic_json_data', 'utf16_text_lengths', 'utf8_field_bytes', 'serialized_utf8_bytes', 'unique_choice_ids', 'unique_choice_actions', 'unique_field_ids', 'unique_choice_values', 'field_selection_bounds', 'plan_text_utf8_bytes'],
  },
  {
    exportName: 'AGENT_SESSION_RESPONSE_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.session-response',
    direction: 'input',
    schema: AgentSessionResponsePortableSchema,
    parserInvariants: ['bounded_acyclic_json_data', 'utf16_text_lengths', 'utf8_field_bytes', 'serialized_utf8_bytes', 'offered_choice_membership', 'offered_action_correlation', 'field_answer_correlation', 'unique_choice_selections', 'exact_plan_revision', 'request_kind_correlation'],
  },
  {
    exportName: 'AGENT_ERROR_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.error',
    direction: 'output',
    schema: AgentErrorSchema,
    parserInvariants: failureParserInvariants,
  },
  {
    exportName: 'AGENT_EFFECTIVE_CONTENT_CATALOG_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.effective-content-catalog',
    direction: 'output',
    schema: AgentEffectiveContentCatalogPortableSchema,
    parserInvariants: ['bounded_acyclic_input', 'canonical_identity_order', 'qualified_reference_consistency', 'serialized_utf8_bytes', 'aggregate_collection_limits', 'effective_content_semantics'],
  },
  {
    exportName: 'AGENT_COMMAND_CATALOG_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.command-catalog',
    direction: 'output',
    schema: AgentCommandCatalogPortableSchema,
    parserInvariants: ['bounded_acyclic_input', 'canonical_identity_order', 'qualified_reference_consistency', 'serialized_utf8_bytes', 'aggregate_collection_limits'],
  },
  {
    exportName: 'AGENT_EXTENSION_CATALOG_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.extension-catalog',
    direction: 'output',
    schema: AgentExtensionCatalogPortableSchema,
    parserInvariants: ['bounded_acyclic_input', 'canonical_identity_order', 'qualified_reference_consistency', 'serialized_utf8_bytes', 'aggregate_collection_limits'],
  },
  {
    exportName: 'AGENT_ENVIRONMENT_SNAPSHOT_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.environment-snapshot',
    direction: 'output',
    schema: AgentEnvironmentSnapshotPortableSchema,
    parserInvariants: ['bounded_acyclic_input', 'canonical_identity_order', 'qualified_reference_consistency', 'serialized_utf8_bytes', 'aggregate_collection_limits', 'effective_content_semantics'],
  },

  {
    exportName: 'AGENT_ACCOUNT_QUOTA_SNAPSHOT_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.account-quota-snapshot',
    direction: 'output',
    schema: AgentAccountQuotaSnapshotPortableSchema,
    parserInvariants: ['quota_observation_ordering', 'quota_quantity_presence', 'quota_reset_ordering', 'serialized_bytes', 'unique_model_ids', 'unique_pool_window_ids'],
  },
  {
    exportName: 'AGENT_SESSION_BINDING_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.session-binding',
    direction: 'output',
    schema: AgentSessionBindingSchema,
  },
  {
    exportName: 'AGENT_SESSION_CONFIGURATION_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.session-configuration',
    direction: 'input',
    schema: AgentSessionConfigurationPortableSchema,
    parserInvariants: ['configuration_entry_count', 'serialized_bytes'],
  },
  {
    exportName: 'AGENT_SESSION_OPEN_INPUT_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.session-open-input',
    direction: 'input',
    schema: AgentSessionOpenInputPortableSchema,
    parserInvariants: [
      'configuration_entry_count',
      'distinct_branch_session_ids',
      'serialized_bytes',
      ...structuredSchemaParserInvariants,
    ],
  },
  {
    exportName: 'AGENT_TURN_INPUT_CONTENT_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.turn-input-content',
    direction: 'input',
    schema: AgentTurnInputContentSchema,
    parserInvariants: ['inline_image_decoded_byte_size', 'serialized_bytes', 'content_reference_limits', 'unique_content_references'],
  },
  {
    exportName: 'AGENT_TURN_RUN_INPUT_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.turn-run-input',
    direction: 'input',
    schema: AgentTurnRunInputPortableSchema,
    parserInvariants: ['inline_image_decoded_byte_size', 'serialized_bytes', 'content_reference_limits', 'unique_content_references', 'turn_run_request_bytes', ...structuredSchemaParserInvariants],
  },
  {
    exportName: 'AGENT_REQUEST_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.request',
    direction: 'output',
    schema: AgentRequestPortableSchema,
    parserInvariants: [
      'unique_approval_option_ids',
      'unique_field_ids',
      'unique_choice_values',
    ],
  },
  {
    exportName: 'AGENT_REQUEST_RESOLUTION_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.request-resolution',
    direction: 'input',
    schema: AgentRequestResolutionPortableSchema,
    parserInvariants: [
      'request_resolution_correlation',
      'unique_choice_selections',
    ],
  },
  {
    exportName: 'AGENT_OPERATION_CATALOG_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.operation-catalog',
    direction: 'output',
    schema: AgentOperationCatalogPortableSchema,
    parserInvariants: [
      'canonical_operation_order',
      'unique_operation_field_ids',
      'unique_operation_ids',
      'unique_operation_option_ids',
    ],
  },
  {
    exportName: 'AGENT_OPERATION_INVOCATION_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.operation-invocation',
    direction: 'input',
    schema: AgentOperationInvocationPortableSchema,
    parserInvariants: [
      'operation_descriptor_correlation',
      'operation_revision_correlation',
      'unique_operation_values',
    ],
  },
  {
    exportName: 'AGENT_OPERATION_RESULT_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.operation-result',
    direction: 'output',
    schema: AgentOperationResultPortableSchema,
    parserInvariants: [
      ...failureParserInvariants,
      'operation_invocation_correlation',
      'operation_result_error_consistency',
      'operation_result_kind_consistency',
      'unique_operation_result_references',
    ],
  },
  {
    exportName: 'AGENT_MANAGED_CONTENT_CATALOG_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.managed-content-catalog',
    direction: 'output',
    schema: AgentManagedContentCatalogPortableSchema,
    parserInvariants: [
      'canonical_managed_content_order',
      'unique_managed_content_ids',
    ],
  },
  {
    exportName: 'AGENT_CONFIGURATION_CATALOG_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.configuration-catalog',
    direction: 'output',
    schema: AgentConfigurationCatalogPortableSchema,
    parserInvariants: [
      'canonical_configuration_field_order',
      'canonical_dependent_option_entry_order',
      'canonical_dependent_option_order',
      'configuration_current_value_bounds',
      'dependent_option_default_membership',
      'dependent_option_descriptor_count',
      'dependent_option_field_reference',
      'dependent_option_single_controller',
      'dependent_option_single_level',
      'unique_configuration_field_keys',
      'unique_configuration_option_ids',
      'unique_dependent_option_entry_keys',
      'unique_dependent_option_ids',
    ],
  },
  {
    exportName: 'AGENT_CONFIGURATION_SELECTION_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.configuration-selection',
    direction: 'input',
    schema: AgentConfigurationSelectionInputSchema,
    parserInvariants: [
      'configuration_catalog_correlation',
      'configuration_dependent_option_membership',
      'configuration_field_correlation',
      'configuration_selection_bounds',
    ],
  },
  {
    exportName: 'AGENT_INTEGRATION_CATALOG_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.integration-catalog',
    direction: 'output',
    schema: AgentIntegrationCatalogPortableSchema,
    parserInvariants: [
      'canonical_integration_order',
      'unique_integration_ids',
      'unique_integration_server_ids',
      'unique_integration_tool_ids',
      'unique_integration_resource_ids',
    ],
  },
  {
    exportName: 'AGENT_COLLABORATION_NODE_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.collaboration-node',
    direction: 'output',
    schema: AgentCollaborationNodePortableSchema,
    parserInvariants: [
      ...failureParserInvariants,
      'collaboration_parent_consistency',
      'collaboration_result_consistency',
      'collaboration_terminal_error_consistency',
      'collaboration_terminal_timestamp_consistency',
    ],
  },
  {
    exportName: 'AGENT_COLLABORATION_SPAWN_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.collaboration-spawn',
    direction: 'input',
    schema: AgentCollaborationSpawnInputSchema,
    parserInvariants: ['collaboration_parent_consistency'],
  },
  {
    exportName: 'AGENT_COLLABORATION_CONTROL_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.collaboration-control',
    direction: 'input',
    schema: AgentCollaborationControlInputSchema,
    parserInvariants: ['serialized_turn_input_bytes'],
  },
  {
    exportName: 'AGENT_GENERATED_RESOURCE_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.generated-resource',
    direction: 'output',
    schema: AgentGeneratedResourceDescriptorPortableSchema,
    parserInvariants: [
      ...failureParserInvariants,
      'generated_resource_artifact_consistency',
      'generated_resource_digest_consistency',
      'generated_resource_error_consistency',
      'generated_resource_media_consistency',
    ],
  },
  {
    exportName: 'AGENT_TOKEN_USAGE_OBSERVATION_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.token-usage-observation',
    direction: 'output',
    schema: AgentTokenUsageObservationPortableSchema,
    parserInvariants: tokenUsageObservationParserInvariants,
  },
  {
    exportName: 'AGENT_TOKEN_USAGE_CAPABILITY_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.token-usage-capability',
    direction: 'output',
    schema: AgentTokenUsageCapabilityPortableSchema,
    parserInvariants: tokenUsageCapabilityParserInvariants,
  },
  {
    exportName: 'AGENT_CAPABILITIES_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.capabilities',
    direction: 'output',
    schema: AgentCapabilitiesPortableSchema,
    parserInvariants: [
      'canonical_artifact_kinds',
      'canonical_approval_modes',
      'canonical_approval_scope_kinds',
      'canonical_authentication_flows',
      'canonical_collaboration_control_actions',
      'canonical_collaboration_roles',
      'canonical_configuration_field_kinds',
      'canonical_elicitation_field_kinds',
      'canonical_generated_resource_kinds',
      'canonical_image_input_media_types',
      'canonical_image_input_source_kinds',
      'canonical_integration_kinds',
      'canonical_managed_content_kinds',
      'canonical_operation_execution_modes',
      'canonical_operation_field_kinds',
      'canonical_operation_kinds',
      'canonical_context_compaction_triggers',
      'canonical_context_measurement_scopes',
      'image_input_pixels_bounded_by_dimensions',
      'image_input_total_bytes_admits_max_image',
      'image_input_total_bytes_bounded_by_count',
      ...tokenUsageCapabilityParserInvariants,
    ],
  },
  {
    exportName: 'AGENT_ARTIFACT_DESCRIPTOR_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.artifact-descriptor',
    direction: 'output',
    schema: AgentArtifactDescriptorSchema,
  },
  {
    exportName: 'AGENT_EVENT_JSON_SCHEMA',
    contractId: 'agenai.agent-protocol.event',
    direction: 'output',
    schema: AgentEventPortableSchema,
    parserInvariants: [
      ...failureParserInvariants,
      'event_state_correlation',
      'context_usage_bounds',
      'file_change_path_ordering_and_uniqueness',
      'item_detail_identification',
      'item_final_content_position_order',
      'item_final_content_terminal_status',
      'item_final_content_utf8_budget',
      'non_empty_provider_refs',
      'request_semantics',
      'retry_counter_ordering',
      'serialized_bytes',
      ...structuredResultParserInvariants,
      ...tokenUsageObservationParserInvariants.filter((invariant) => invariant !== 'bounded_acyclic_input'),
    ],
  },
];

function stableJson(value) {
  if (Array.isArray(value)) return value.map(stableJson);
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, stableJson(item)]),
    );
  }
  return value;
}

function artifact(definition) {
  const schema = stableJson({
    $id: `urn:${definition.contractId}:v${AGENT_PROTOCOL_VERSION}:${definition.direction}`,
    ...z.toJSONSchema(definition.schema, {
      target: 'draft-2020-12',
      io: definition.direction,
      unrepresentable: 'throw',
      cycles: 'ref',
      reused: 'ref',
    }),
  });
  const serialized = `${JSON.stringify(schema)}\n`;
  return {
    contractId: definition.contractId,
    protocolVersion: AGENT_PROTOCOL_VERSION,
    direction: definition.direction,
    dialect,
    parserInvariants: definition.parserInvariants ?? [],
    sha256: createHash('sha256').update(serialized).digest('hex'),
    schema,
  };
}

const artifacts = definitions.map((definition) => ({
  exportName: definition.exportName,
  artifact: artifact(definition),
}));

const source = `// ------------------------------------------------------------------------------------------------
//                generated.ts - Curated deterministic agent protocol JSON Schemas
// ------------------------------------------------------------------------------------------------

// This file is generated by scripts/generate-json-schemas.mjs. Do not edit by hand.

export const AGENT_PROTOCOL_JSON_SCHEMA_DIALECT =
  '${dialect}' as const;

export type AgentProtocolJsonSchemaDirection = 'input' | 'output';

export interface AgentProtocolJsonSchemaArtifact {
  readonly contractId: string;
  readonly protocolVersion: ${AGENT_PROTOCOL_VERSION};
  readonly direction: AgentProtocolJsonSchemaDirection;
  readonly dialect: typeof AGENT_PROTOCOL_JSON_SCHEMA_DIALECT;
  readonly parserInvariants: readonly string[];
  readonly sha256: string;
  readonly schema: Readonly<Record<string, unknown>>;
}

${artifacts
  .map(
    ({ artifact: value, exportName }) =>
      `export const ${exportName} = ${JSON.stringify(value, null, 2)} as const satisfies AgentProtocolJsonSchemaArtifact;`,
  )
  .join('\n\n')}

export const AGENT_PROTOCOL_JSON_SCHEMA_REGISTRY = [
${artifacts.map(({ exportName }) => `  ${exportName},`).join('\n')}
] as const satisfies readonly AgentProtocolJsonSchemaArtifact[];
`;

let existing = null;
try {
  existing = readFileSync(outputPath, 'utf8');
} catch (error) {
  if (error?.code !== 'ENOENT') throw error;
}

if (existing !== source) {
  if (checkOnly)
    throw new Error('Generated agent protocol JSON Schemas are stale.');
  mkdirSync(dirname(outputPath), { recursive: true });
  writeFileSync(outputPath, source);
}

process.stdout.write(
  `${checkOnly ? 'Checked' : 'Generated'} agent protocol JSON Schemas.\n`,
);
