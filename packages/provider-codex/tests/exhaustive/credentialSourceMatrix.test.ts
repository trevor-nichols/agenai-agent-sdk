import '../support/requireHomeGuard.js';

import { registerSourceMatrix } from '../support/credentialSourceCases.js';
import { CREDENTIAL_MATRIX_ROUTES } from '../support/credentialSourceFixtures.js';

registerSourceMatrix(CREDENTIAL_MATRIX_ROUTES, () => ({ allShapes: true, allCuts: true, exhaustive: true }));
