import test from 'node:test';
import { testDepthFourTaskTraces } from './support/taskDepthFour.js';

test('all depth-four Task traces preserve ingress position, association and final evidence at 8 items', (t) =>
  testDepthFourTaskTraces(t, true));
