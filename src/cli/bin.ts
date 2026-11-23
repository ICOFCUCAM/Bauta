#!/usr/bin/env node
// The `stopalava` command.
import { main } from './index.js';

process.exitCode = await main(process.argv.slice(2));
