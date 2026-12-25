// Loaded before the integration, end-to-end and smoke tests (package.json): the test servers run
// Sentinel as if licensed, as most tests exercise it. Tests of the unlicensed behaviour turn this
// off (grantSentinelForTests(false)). Not reachable from configuration or the API.
import { grantSentinelForTests } from '../src/licensing/sentinel.js';

grantSentinelForTests(true);
