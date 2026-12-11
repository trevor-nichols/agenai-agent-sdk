// ------------------------------------------------------------------------------------------------
//                index.ts - Runtime testing and conformance entrypoint - Dependencies: testing modules
// ------------------------------------------------------------------------------------------------

export * from "./conformance.js";
export { AgentProviderConformanceError } from "./conformanceError.js";
export type { CloseBesideTurnObservation, NativeOperationKind } from "./closeConformance.js";
export { findConfigurationDependentOptionsIssue } from "./dependentOptionsConformance.js";
export type { AgentProviderTransitionFixture } from "./transitionConformance.js";
export * from "./fakeProvider.js";
export {
  FAKE_AGENT_ACCOUNT_LABEL,
  FAKE_AGENT_DEVICE_VERIFICATION_URL,
  FakeAgentAuthenticationError,
  type FakeAgentAuthenticationControl,
  type FakeAgentAuthenticationOptions,
  type FakeAgentAuthenticationSnapshot,
} from "./fakeAuthentication.js";
