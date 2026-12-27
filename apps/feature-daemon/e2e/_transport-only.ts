import { runDaemonEntry } from "../src/daemon-entry.ts";

// These tests supply their own interruptible program writer.
await runDaemonEntry([]);
