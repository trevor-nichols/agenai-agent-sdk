// ------------------------------------------------------------------------------------------------
//                credentialUrlUnits.test.ts - Every port at a URL value's start, masked whole (exhaustive lane)
// ------------------------------------------------------------------------------------------------
// The full port sweep of tests/credentialUrlUnits.test.ts (tests/support/urlPorts.ts).

import { portSweep } from '../support/urlPorts.js';

portSweep('exhaustive', 'every port at the value\'s start, and every thirteenth with a leading zero, has a twin and is masked whole; a default port is dropped');
