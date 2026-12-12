import './support/requireHomeGuard.js';

import { registerSourceMatrix } from './support/credentialSourceCases.js';
import { tomlRoutes, representativeSource } from './support/credentialSourceSelection.js';

registerSourceMatrix(tomlRoutes, representativeSource);
