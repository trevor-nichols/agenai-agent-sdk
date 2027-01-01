// ------------------------------------------------------------------------------------------------
//                permission.ts - Fail on contrary permission reports without inferring enforcement
// ------------------------------------------------------------------------------------------------

import { ControlError } from '@agen-ai/provider-kit';
import { GROK_BUILD_SESSION_HEADER_KEYS, recordGrokBuildValue as record } from '../nativeShape.js';
import type { GrokBuildControlRuntime } from './runtime.js';

// Inspect only session headers. Command descriptions and model catalogs can describe
// other modes, and Grok's generic "mode" options can mean reasoning effort.
function agrees(value: unknown, expected: string, depth = 0): boolean {
  if (depth > 6) return false;
  const row = record(value);
  for (const name of ['permission_mode', 'permissionMode']) {
    if (Object.hasOwn(row, name) && row[name] !== expected) return false;
  }
  if (Array.isArray(row.configOptions)) {
    for (const item of row.configOptions) {
      const option = record(item);
      if ((option.id === 'permission_mode' || option.id === 'permissionMode') && option.currentValue !== expected) return false;
    }
  }
  for (const name of GROK_BUILD_SESSION_HEADER_KEYS) {
    if (Object.hasOwn(row, name) && !agrees(row[name], expected, depth + 1)) return false;
  }
  return true;
}

/** A launch flag cannot prove enforcement. A contrary native report can still disprove it. */
export function assertGrokBuildControlMode(value: unknown, control: GrokBuildControlRuntime) {
  const expected = control.execution?.selection.permissionMode;
  if (expected !== undefined && !agrees(value, expected)) {
    control.invalidate('permissionMode');
    throw new ControlError('mismatch', control.sent() ? 'observe' : 'open', 'permissionMode');
  }
}
