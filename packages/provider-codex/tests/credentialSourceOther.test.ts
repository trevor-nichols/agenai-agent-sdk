import './support/requireHomeGuard.js';

import { registerSourceMatrix } from './support/credentialSourceCases.js';
import { otherRoutes, representativeSource } from './support/credentialSourceSelection.js';

registerSourceMatrix(otherRoutes, representativeSource);
