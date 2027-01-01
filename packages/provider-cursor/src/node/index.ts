// ------------------------------------------------------------------------------------------------
//                index.ts - Node entry for the Cursor SDK provider
// ------------------------------------------------------------------------------------------------

export { createCursorControlledProvider, type CursorControlledProvider, type CursorControlledProviderOptions } from './controls.js';
export { createCursorProviderDriver, type CursorProviderDriver } from './driver.js';
export type {
  CursorAgent, CursorLocalAgentStore, CursorMcpServerConfig, CursorProviderDiagnostic, CursorProviderOptions, CursorRun, CursorSdkModule, CursorSettingSource,
} from './options.js';
export type {
  CursorControlHandlers, CursorControlRequestContext, CursorMcpElicitationDecision, CursorMcpElicitationRequest,
  CursorToolApprovalDecision, CursorToolApprovalRequest,
} from './controlRequests.js';
