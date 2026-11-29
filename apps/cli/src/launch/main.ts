#!/usr/bin/env bun

import { runSeatEntry } from "./seat-entry.ts";

await runSeatEntry(Bun.argv.slice(2));
