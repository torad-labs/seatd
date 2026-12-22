import { authorSource } from "./embed.adapter.ts" with { type: "macro" };
import type { Artifact, WorkflowPlan } from "./plan.types.ts";
import { isRecord } from "./schema.policy.ts";
import { PUBLISH_VERIFIED } from "./verified-output.policy.ts";
import { verifyPlan } from "./verify.policy.ts";

const ENTRY_NAME = /^[A-Za-z_$][\w$]*$/u;
const BUN_MODE = "BUN_BE_BUN";
const SDK = /^@seatd\/workflow$/u;
const RUNTIME_IMPORT = /\b(?:import|require|__require)\s*\(/u;

async function bundle(dir: string, entry: string): Promise<string> {
  const script = `${dir}.seatd-build-${crypto.randomUUID()}.ts`;
  const sdk = `${dir}.seatd-author/workflow.ts`;
  const author = await authorSource("workflow.ts");
  const graph = await authorSource("graph.policy.ts");
  const built = await Bun.build({
    entrypoints: [script],
    files: { [script]: entry, [sdk]: author, [`${dir}.seatd-author/graph.policy.ts`]: graph },
    target: "browser",
    metafile: true,
    format: "esm",
    minify: { whitespace: true },
    plugins: [
      {
        name: "workflow-sdk",
        setup(builder: Bun.PluginBuilder): void {
          builder.onResolve({ filter: SDK }, () => ({ path: sdk }));
        },
      },
    ],
  });
  const [output] = built.outputs;
  if (!built.success || built.outputs.length !== 1 || output === undefined) {
    throw new AggregateError(built.logs, "The workflow must bundle to one JavaScript file");
  }
  const code = await output.text();
  const external = Object.values(built.metafile?.inputs ?? {}).some((source) =>
    source.imports.some((entryRef) => entryRef.external === true),
  );
  if (external || RUNTIME_IMPORT.test(code)) {
    throw new Error("Workflow modules must use static imports");
  }
  return code;
}

const FREEZE = `function freeze(value) {
      if (value !== null && typeof value === "object") {
        for (const child of Object.values(value)) freeze(child);
        Object.freeze(value);
      }
      return value;
    }`;
/** A translator is called once for each frame, and what it answered for each is kept apart, so every cursor has its state. */
const REDUCE = `(async () => {
      let { state } = invocation;
      const steps = [];
      for (const frame of invocation.frames) {
        const { state: next, facts = [] } = (await invoke(freeze({ state, frame }))) ?? {};
        if (next !== undefined) state = next;
        steps.push({ state: next, facts });
      }
      return steps;
    })()`;

function pin(code: string): Artifact {
  return { code, sha256: Bun.CryptoHasher.hash("sha256", code, "hex") };
}

async function compileArtifact(dir: string, run: unknown, body = "invoke(invocation)"): Promise<Artifact> {
  if (run === "publish-verified") {
    return pin(PUBLISH_VERIFIED);
  }
  if (
    !(
      isRecord(run) &&
      typeof run.file === "string" &&
      typeof run.entry === "string" &&
      ENTRY_NAME.test(run.entry)
    )
  ) {
    throw new Error("Expected implementation(file, exportName)");
  }
  const code = await bundle(
    dir,
    `
    import { ${run.entry} as invoke } from ${JSON.stringify(run.file)};
    ${FREEZE}
    const invocation = freeze(JSON.parse(await Bun.stdin.text()));
    const answer = await ${body};
    await Bun.write(Bun.stdout, JSON.stringify(answer));`,
  );
  return pin(code);
}

function construct(code: string): unknown {
  const child = Bun.spawnSync([process.execPath, "--no-install", "-"], {
    env: { ...process.env, [BUN_MODE]: "1" },
    stdin: new TextEncoder().encode(code),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!child.success) {
    throw new Error(`Workflow construction failed (${child.exitCode}): ${child.stderr.toString().trim()}`);
  }
  return JSON.parse(child.stdout.toString());
}

/** Only build evaluates the trusted project. A check never imports this module or reads source files. */
export async function buildWorkflow(path: string): Promise<WorkflowPlan> {
  const file = Bun.pathToFileURL(path);
  const dir = Bun.fileURLToPath(new URL("./", file));
  const program = await bundle(
    dir,
    `
    import plan from ${JSON.stringify(Bun.fileURLToPath(file))};
    await Bun.write(Bun.stdout, JSON.stringify(plan));`,
  );
  const draft = construct(program);
  if (!(isRecord(draft) && isRecord(draft.nodes))) {
    throw new Error("Expected a default workflow export");
  }
  const { nodes } = draft;
  await Promise.all(
    Object.entries(nodes).map(async ([id, node]) => {
      if (isRecord(node) && (node.kind === "activity" || node.kind === "decision")) {
        const { run, ...declaration } = node;
        nodes[id] = { ...declaration, artifact: await compileArtifact(dir, run) };
      }
    }),
  );
  if (isRecord(draft.translator) && draft.translator.run !== undefined) {
    const { run, ...selection } = draft.translator;
    draft.translator = { ...selection, artifact: await compileArtifact(dir, run, REDUCE) };
  }
  const result = verifyPlan(draft);
  if (!result.ok) {
    throw new Error(
      result.diagnostics.map((d) => `${d.code}: ${d.message} [${d.trace.join(" → ")}]`).join("\n"),
    );
  }
  return result.plan;
}
