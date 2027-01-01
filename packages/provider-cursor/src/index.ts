// ------------------------------------------------------------------------------------------------
//                index.ts - Cursor provider identity, description and capabilities
// ------------------------------------------------------------------------------------------------

export { createCursorCapabilities } from './capabilities.js';
export { CURSOR_PROVIDER_DESCRIPTION } from './description.js';
export { CURSOR_PROVIDER_KEY } from './harness.js';
export { CURSOR_RUN_SELECTION_SOURCE, parseCursorRunSelection, type CursorRunSelection } from './runSelection.js';
export { parseCursorControlReceipt } from './controlReceipt.js';
export type {
  CursorControlField, CursorControlMenu, CursorControlModel, CursorControlModelRow, CursorControlReceipt,
  CursorControlSelection, CursorControlSettingSource, CursorControlTool,
} from './controlTypes.js';

export { cursorControlSettingSources as CURSOR_DEFAULT_SETTING_SOURCES } from './controlTypes.js';
export const CURSOR_DEFAULT_OPTION = 'cursor-default';
export const CURSOR_CONFIGURATION_FIELDS = Object.freeze({ model: 'model', autoReview: 'auto-review', parameterPrefix: 'model-param.' });
