#!/usr/bin/env bun

import { runAttachEntry } from "./attach-entry.ts";

await runAttachEntry(Bun.argv.slice(2));
