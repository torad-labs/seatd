import { runDaemonEntry } from "../../../scripts/daemon-runtime.ts";

await runDaemonEntry(Bun.argv.slice(2));
