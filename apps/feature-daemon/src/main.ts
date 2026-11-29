import { runDaemonEntry } from "./daemon-entry.ts";

await runDaemonEntry(Bun.argv.slice(2));
