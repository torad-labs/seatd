/**
 * Where the transcript tests' providers keep their transcripts, as a harness profile describes it
 * (docs/harness-profiles.md section 2). The adapters read no harness by name, so these tests name their
 * layouts here, in the two formats Claude Code and Codex write. A shell keeps none.
 */
import type { TranscriptLayout } from "#features/harnesses/harness.types.ts";

const LAYOUTS = new Map<string, TranscriptLayout>([
  ["claude", { format: "processRecords", recordsDir: ".claude/sessions", projectsDir: ".claude/projects" }],
  [
    "codex",
    { format: "dayFolders", roots: [".codex/sessions", ".openclaw/agents/*/agent/codex-home/sessions"] },
  ],
]);

/** The layout a provider's transcripts are kept in; undefined for a provider that keeps none, as a shell. */
export function harnessLayoutOf(provider: string): TranscriptLayout | undefined {
  return LAYOUTS.get(provider);
}
