#!/usr/bin/env bun

import { runPipeEntry } from "./pipe-entry.ts";

const ARGV_OFFSET = 2;

await runPipeEntry(Bun.argv.slice(ARGV_OFFSET));
