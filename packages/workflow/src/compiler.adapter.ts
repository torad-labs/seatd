import { authorSources } from "./embed.adapter.ts" with { type: "macro" };
import type { Artifact, WorkflowPlan } from "./plan.types.ts";
import { isRecord } from "./schema.policy.ts";
import { PUBLISH_VERIFIED } from "./verified-output.policy.ts";
import { verifyPlan } from "./verify.policy.ts";

const ENTRY_NAME = /^[A-Za-z_$][\w$]*$/u;
const BUN_MODE = "BUN_BE_BUN";
const SDK = "@seatd/workflow";
const MODULE_NAME = /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/u;
const ALL_IMPORTS = /.*/u;
const RUNTIME_IMPORT = /\b(?:import|require|__require)\s*\(/u;

interface AuthorModule {
  readonly name: string;
  readonly source: string;
  readonly abi: 1;
}

interface Project {
  readonly dir: string;
  readonly file: string;
  readonly files: Record<string, string>;
  readonly paths: ReadonlyMap<string, string>;
}

function authorModule(descriptor: unknown): AuthorModule {
  if (
    !(isRecord(descriptor) && typeof descriptor.name === "string" && typeof descriptor.source === "string")
  ) {
    throw new Error("Expected a workflow module with name, TypeScript source and abi");
  }
  const { name, source, abi } = descriptor;
  if (!MODULE_NAME.test(name)) {
    throw new Error(`Expected an exact workflow module name, got ${name}`);
  }
  if (name === SDK || name.startsWith(`${SDK}/`)) {
    throw new Error(`Reserved workflow module: ${name}`);
  }
  if (abi !== 1) {
    throw new Error(`Unsupported workflow module ABI for ${name}; expected 1`);
  }
  return { name, source, abi };
}

async function projectOf(path: string, modules: readonly AuthorModule[]): Promise<Project> {
  const file = Bun.resolveSync(Bun.fileURLToPath(Bun.pathToFileURL(path)), process.cwd());
  const dir = Bun.fileURLToPath(new URL("./", Bun.pathToFileURL(file)));
  const home = `${dir}.seatd-author/`;
  const paths = new Map([
    [SDK, `${home}workflow.ts`],
    [`${SDK}/program`, `${home}program.types.ts`],
    [`${SDK}/fragments`, `${home}fragments.ts`],
  ]);
  const files: Record<string, string> = {};
  for (const descriptor of modules) {
    const { name, source } = authorModule(descriptor);
    if (paths.has(name)) {
      throw new Error(`Duplicate workflow module: ${name}`);
    }
    const destination = `${home}modules/${name}.ts`;
    paths.set(name, destination);
    files[destination] = source;
  }
  const embedded = await authorSources();
  for (const [name, source] of Object.entries(embedded)) {
    files[`${home}${name}`] = source;
  }
  return { dir, file, files, paths };
}

function localPath(project: Project, importer: string, path: string): string {
  const home = `${project.dir}.seatd-author/`;
  if (importer === `${home}workflow.ts` && path === "./graph.policy.ts") {
    return `${home}graph.policy.ts`;
  }
  if (importer === `${home}fragments.ts` && path === "./program.types.ts") {
    return `${home}program.types.ts`;
  }
  if (importer.startsWith(home) || !(path.startsWith("./") || path.startsWith("../"))) {
    throw new Error(`Unknown workflow import "${path}" in ${importer}; supply an exact module`);
  }
  const candidate = Bun.fileURLToPath(new URL(path, Bun.pathToFileURL(importer)));
  if (!candidate.startsWith(project.dir) || candidate.startsWith(home)) {
    throw new Error(`Workflow import outside project: ${path} in ${importer}`);
  }
  const resolved = Bun.resolveSync(candidate, project.dir);
  if (
    !resolved.startsWith(project.dir) ||
    resolved.startsWith(home) ||
    resolved.slice(project.dir.length).split("/").includes("node_modules")
  ) {
    throw new Error(`Workflow import outside project: ${resolved} in ${importer}`);
  }
  return resolved;
}

function resolver(project: Project, script: string): Bun.BunPlugin {
  return {
    name: "workflow-sdk",
    setup(builder: Bun.PluginBuilder): void {
      builder.onResolve({ filter: ALL_IMPORTS }, ({ importer, path, kind }) => {
        if (path === script) {
          return { path };
        }
        if (kind === "dynamic-import" || kind === "require-resolve") {
          throw new Error(`Workflow modules must use static imports: ${path} in ${importer}`);
        }
        return { path: project.paths.get(path) ?? localPath(project, importer, path) };
      });
    },
  };
}

async function bundle(project: Project, entry: string): Promise<string> {
  const script = `${project.dir}.seatd-build-${crypto.randomUUID()}.ts`;
  const built = await Bun.build({
    entrypoints: [script],
    files: { ...project.files, [script]: entry },
    target: "browser",
    metafile: true,
    format: "esm",
    minify: { whitespace: true },
    plugins: [resolver(project, script)],
    throw: false,
  });
  const [output] = built.outputs;
  if (!built.success || built.outputs.length !== 1 || output === undefined) {
    const details = built.logs.map((log) => log.message).join("\n");
    throw new AggregateError(built.logs, `The workflow must bundle to one JavaScript file: ${details}`);
  }
  const code = await output.text();
  const external = Object.values(built.metafile?.inputs ?? {}).some((source) =>
    source.imports.some((entryRef) => entryRef.external === true || entryRef.kind === "dynamic-import"),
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
const ANSWER = "await Bun.write(Bun.stdout, JSON.stringify(await invoke(invocation)));";
/**
 * A translator is called once for each frame, and each answer is a line of its own, written before the next frame is
 * read: every cursor has its state, and a frame that ends the program takes back nothing it said of those before it.
 */
const REDUCE = `let { state } = invocation;
    const answers = Bun.stdout.writer();
    for (const frame of invocation.frames) {
      const { state: next, facts = [] } = (await invoke(freeze({ state, frame }))) ?? {};
      if (next !== undefined) state = next;
      answers.write(JSON.stringify({ state: next, facts }) + "\\n");
      await answers.flush();
    }`;

function pin(code: string): Artifact {
  return { code, sha256: Bun.CryptoHasher.hash("sha256", code, "hex") };
}

async function compileArtifact(project: Project, run: unknown, body = ANSWER): Promise<Artifact> {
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
    project,
    `
    import { ${run.entry} as invoke } from ${JSON.stringify(run.file)};
    ${FREEZE}
    const invocation = freeze(JSON.parse(await Bun.stdin.text()));
    ${body}`,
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

async function constructSource(project: Project): Promise<unknown> {
  const entry = `./${project.file.slice(project.dir.length)}`;
  const program = await bundle(
    project,
    `
    import plan from ${JSON.stringify(entry)};
    await Bun.write(Bun.stdout, JSON.stringify(plan));`,
  );
  return construct(program);
}

export type { AuthorModule };

/** Only build evaluates the trusted project. A check never imports this module or reads source files. */
export async function buildSource(path: string, modules: readonly AuthorModule[] = []): Promise<unknown> {
  return await constructSource(await projectOf(path, modules));
}

export async function buildWorkflow(
  path: string,
  modules: readonly AuthorModule[] = [],
): Promise<WorkflowPlan> {
  const project = await projectOf(path, modules);
  const draft = await constructSource(project);
  if (!(isRecord(draft) && isRecord(draft.nodes))) {
    throw new Error("Expected a default workflow export");
  }
  const { nodes } = draft;
  await Promise.all(
    Object.entries(nodes).map(async ([id, node]) => {
      if (isRecord(node) && (node.kind === "activity" || node.kind === "decision")) {
        const { run, ...declaration } = node;
        nodes[id] = { ...declaration, artifact: await compileArtifact(project, run) };
      }
    }),
  );
  if (isRecord(draft.translator) && draft.translator.run !== undefined) {
    const { run, ...selection } = draft.translator;
    draft.translator = { ...selection, artifact: await compileArtifact(project, run, REDUCE) };
  }
  const result = verifyPlan(draft);
  if (!result.ok) {
    throw new Error(
      result.diagnostics.map((d) => `${d.code}: ${d.message} [${d.trace.join(" → ")}]`).join("\n"),
    );
  }
  return result.plan;
}
