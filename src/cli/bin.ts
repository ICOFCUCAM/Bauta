#!/usr/bin/env node
// The `bauta` command.
import { main } from './index.js';
import { adoptLegacyEnv } from '../legacy-name.js';

adoptLegacyEnv(process.env); // STOPALAVA_* from before the rename to Bauta

process.exitCode = await main(process.argv.slice(2));
