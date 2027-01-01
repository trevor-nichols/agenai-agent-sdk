// ------------------------------------------------------------------------------------------------
//                core.test.ts - Run the core entry behavior tests
// ------------------------------------------------------------------------------------------------

import './concurrency/boundedAsyncQueue.test.js';
import './concurrency/latestValueSubscriptions.test.js';
import './configuration/dependentOptions.test.js';
import './configuration/dependentOptionsFinalField.test.js';
import './configuration/selectField.test.js';
import './display/sensitiveMaterial.test.js';
import './events/providerEventFactory.test.js';
import './harness/version.test.js';
import './lifecycle/abortScope.test.js';
import './lifecycle/awaitSignal.test.js';
import './lifecycle/capacityLimiter.test.js';
import './lifecycle/cleanupScope.test.js';
import './lifecycle/environmentObservation.test.js';
import './lifecycle/environmentRead.test.js';
import './lifecycle/sessionMaterializationLifecycle.test.js';
import './lifecycle/startupCleanup.test.js';
import './lifecycle/turnErrors.test.js';
import './outputs/providerOutput.test.js';
import './sessions/sessionContracts.test.js';
import './controls/admission.test.js';
import './controls/driver.test.js';
import './controls/ports.test.js';
import './controls/projection.test.js';
import './controls/receipt.test.js';
