#!/usr/bin/env bun

import { runSeatdEntry } from "./seatd-run-entry.ts";

await runSeatdEntry(Bun.argv.slice(2));
