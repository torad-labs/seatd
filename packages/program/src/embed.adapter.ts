/** Bun macro: include the authoring API in compiled CLIs as well as in source builds. */
export async function authorSources(): Promise<Record<string, string>> {
  const names = [
    "program.types.ts",
    "program-data.types.ts",
    "capability-data.types.ts",
    "capability-actions.policy.ts",
    "bindings.ts",
    "shape-payload.types.ts",
    "agent-schema.policy.ts",
    "agent-prompts.policy.ts",
    "agent-binding.policy.ts",
    "subprogram-binding.policy.ts",
    "native-outcomes.policy.ts",
    "signal-profile.policy.ts",
    "stdio.policy.ts",
    "authoring.ts",
    "declarations.policy.ts",
    "program-builders.ts",
    "program-intents.types.ts",
    "capabilities.types.ts",
    "expr.types.ts",
    "expr-bounds.policy.ts",
    "expr-validate.policy.ts",
    "expr.policy.ts",
    "schema.policy.ts",
    "field-schema.policy.ts",
    "fragment-expr.policy.ts",
    "fragment-scope.policy.ts",
    "fragments.ts",
    "cluster.ts",
    "proposal.ts",
  ];
  const entries = names.map(
    async (name) => [name, await Bun.file(`${import.meta.dir}/${name}`).text()] as const,
  );
  return Object.fromEntries(await Promise.all(entries));
}
