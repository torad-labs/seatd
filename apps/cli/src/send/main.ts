#!/usr/bin/env bun

import { runSendEntry } from "./send-entry.ts";

await runSendEntry(Bun.argv.slice(2));
