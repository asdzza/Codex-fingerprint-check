#!/usr/bin/env node
import { runCli } from '../src/cli.mjs';

runCli(process.argv.slice(2))
  .then((code) => {
    process.exitCode = Number.isInteger(code) ? code : 0;
  })
  .catch((err) => {
    console.error(`[codex-fp] Error: ${err?.message || err}`);
    process.exitCode = 1;
  });
