// ------------------------------------------------------------------------------------------------
//                index.ts - Cursor provider identity, description and capabilities
// ------------------------------------------------------------------------------------------------

export { createCursorCapabilities } from './capabilities.js';
export { CURSOR_PROVIDER_DESCRIPTION } from './description.js';
export { CURSOR_PROVIDER_KEY } from './harness.js';
export { CURSOR_RUN_SELECTION_SOURCE, parseCursorRunSelection, type CursorRunSelection } from './runSelection.js';

export const CURSOR_DEFAULT_SETTING_SOURCES = Object.freeze(['project', 'user', 'team', 'mdm', 'plugins'] as const);
export const CURSOR_DEFAULT_OPTION = 'cursor-default';
export const CURSOR_CONFIGURATION_FIELDS = Object.freeze({ model: 'model', autoReview: 'auto-review', parameterPrefix: 'model-param.' });
