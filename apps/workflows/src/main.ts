import { runWorkflowsEntry } from "./workflows-entry.ts";

await runWorkflowsEntry(Bun.argv.slice(2));
