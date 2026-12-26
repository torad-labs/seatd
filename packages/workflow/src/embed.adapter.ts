/** Bun macro: include the authoring API in compiled CLIs as well as in source builds. */
export async function authorSources(): Promise<Record<string, string>> {
  const names = ["workflow.ts", "graph.policy.ts", "program.types.ts", "fragments.ts"];
  const entries = names.map(
    async (name) => [name, await Bun.file(`${import.meta.dir}/${name}`).text()] as const,
  );
  return Object.fromEntries(await Promise.all(entries));
}
