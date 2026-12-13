import './support/requireHomeGuard.js';

import { registerSourceMatrix } from './support/credentialSourceCases.js';
import { storeRoutes, representativeSource } from './support/credentialSourceSelection.js';

registerSourceMatrix(storeRoutes, representativeSource);
