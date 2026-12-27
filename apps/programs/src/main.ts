import { runProgramsEntry } from "./programs-entry.ts";

await runProgramsEntry(Bun.argv.slice(2));
