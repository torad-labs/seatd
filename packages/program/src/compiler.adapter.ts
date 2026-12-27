import ts from "typescript";
import { authorSources } from "./embed.adapter.ts" with { type: "macro" };
import { type HelperScope, helperScope } from "./helper-scope.adapter.ts";
import { lowerSource } from "./lowering.adapter.ts";
import { type CheckObjective, compileProgram, type ProgramPlan, type Source } from "./reactions.policy.ts";
import { isRecord } from "./schema.policy.ts";

const BUN_MODE = "BUN_BE_BUN";
const SDK = "@seatd/workflow";
const MODULE_NAME = /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/u;
const ERROR_SEPARATOR = /[^\w.-]+/u;
const TYPESCRIPT = /\.tsx?$/u;
const ALL_IMPORTS = /.*/u;
const RUNTIME_IMPORT = /\b(?:import|require|__require)\s*\(/u;

interface AuthorModule {
  readonly name: string;
  readonly source: string;
  readonly abi: 1;
}

interface Project {
  readonly sources: Map<string, string>;
  readonly locations: Map<string, string>;
  readonly library: HelperScope;
  readonly helpers: Readonly<Record<string, string>>;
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
  if (
    name === SDK ||
    name.startsWith(`${SDK}/`) ||
    name === "@seatd/program" ||
    name.startsWith("@seatd/program/")
  ) {
    throw new Error(`Reserved workflow module: ${name}`);
  }
  if (abi !== 1) {
    throw new Error(`Unsupported workflow module ABI for ${name}; expected 1`);
  }
  return { name, source, abi };
}

function sourceLibrary(project: Pick<Project, "dir" | "files" | "paths" | "sources">): HelperScope {
  return helperScope((importer, specifier) => {
    let target = project.paths.get(specifier);
    if (target === undefined && specifier.startsWith(".")) {
      target = localPath(project, importer, specifier);
    }
    if (target !== undefined) {
      const text = project.sources.get(target);
      if (text !== undefined) {
        return { file: target, text };
      }
    }
  });
}

async function loadSource(project: Project, file: string, visited = new Set<string>()): Promise<void> {
  if (visited.has(file)) {
    return;
  }
  visited.add(file);
  const text = await Bun.file(file).text();
  project.sources.set(file, text);
  const ast = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const dependencies: string[] = [];
  for (const statement of ast.statements) {
    if (
      ts.isImportDeclaration(statement) &&
      !statement.importClause?.isTypeOnly &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      statement.moduleSpecifier.text.startsWith(".")
    ) {
      const target = localPath(project, file, statement.moduleSpecifier.text);
      if (TYPESCRIPT.test(target)) {
        dependencies.push(target);
      }
    }
  }
  await Promise.all(dependencies.map((target) => loadSource(project, target, visited)));
}

async function projectOf(
  path: string,
  modules: readonly AuthorModule[],
  helpers: Readonly<Record<string, string>> = {},
): Promise<Project> {
  const file = Bun.resolveSync(Bun.fileURLToPath(Bun.pathToFileURL(path)), process.cwd());
  const dir = Bun.fileURLToPath(new URL("./", Bun.pathToFileURL(file)));
  const home = `${dir}.seatd-author/`;
  const paths = new Map([
    [SDK, `${home}program.types.ts`],
    [`${SDK}/program`, `${home}program.types.ts`],
    [`${SDK}/fragments`, `${home}fragments.ts`],
    [`${SDK}/capabilities`, `${home}capabilities.types.ts`],
    [`${SDK}/cluster`, `${home}cluster.ts`],
    [`${SDK}/expr`, `${home}expr.policy.ts`],
    [`${SDK}/schema-v2`, `${home}schema-v2.policy.ts`],
  ]);
  for (const [name, target] of [...paths]) {
    paths.set(name.replace(SDK, "@seatd/program"), target);
  }
  const files: Record<string, string> = {};
  const sources = new Map<string, string>();
  for (const descriptor of modules) {
    const { name, source } = authorModule(descriptor);
    if (paths.has(name)) {
      throw new Error(`Duplicate workflow module: ${name}`);
    }
    const destination = `${home}modules/${name}.ts`;
    paths.set(name, destination);
    files[destination] = source;
    sources.set(destination, source);
  }
  const embedded = await authorSources();
  for (const [name, source] of Object.entries(embedded)) {
    files[`${home}${name}`] = source;
  }
  const locations = new Map<string, string>([["@tag", "__source_" + crypto.randomUUID()]]);
  const library = sourceLibrary({ dir, files, paths, sources });
  const project: Project = { dir, file, files, paths, helpers, library, locations, sources };
  for (const [target, text] of sources) {
    files[target] = lowerSource(target, { text, helpers, library, locations, isModule: true });
  }
  await loadSource(project, file);
  return project;
}

function localPath(project: Pick<Project, "dir" | "files">, importer: string, path: string): string {
  const home = `${project.dir}.seatd-author/`;
  if (importer.startsWith(home) && path.startsWith("./")) {
    const embeddedTarget = `${home}${path.slice(2)}`;
    if (Object.hasOwn(project.files, embeddedTarget)) {
      return embeddedTarget;
    }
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
      builder.onLoad({ filter: TYPESCRIPT }, async ({ path }) => {
        if (path === script || Object.hasOwn(project.files, path)) {
          return;
        }
        return {
          loader: "ts",
          contents: lowerSource(path, {
            text: project.sources.get(path) ?? (await Bun.file(path).text()),
            helpers: project.helpers,
            library: project.library,
            locations: project.locations,
          }),
        };
      });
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

function construct(code: string, cwd: string): unknown {
  const child = Bun.spawnSync([process.execPath, "--no-install", "-"], {
    cwd,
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
  const raw = construct(program, project.dir);
  const tag = project.locations.get("@tag");
  if (tag && isRecord(raw)) {
    for (const name of ["rules", "reducers", "specs"]) {
      const rows = raw[name];
      if (!Array.isArray(rows)) continue;
      for (const row of rows) {
        if (!isRecord(row)) continue;
        const location = row[tag];
        if (typeof location !== "string") continue;
        const identity = name === "specs" ? row.name : row.id;
        if (typeof identity === "string") project.locations.set("@" + identity, location);
        if (name === "rules" && typeof row.when === "string")
          project.locations.set("@event:" + row.when, location);
      }
    }
    return JSON.parse(
      JSON.stringify(raw, (key: string, value: unknown) => (key === tag ? undefined : value)),
    );
  }
  return raw;
}

interface BuildProgramOptions {
  /** Caller-pinned, closed expression arrows. They are parsed and inlined, never imported or called. */
  readonly helpers?: Readonly<Record<string, string>>;
  readonly modules?: readonly AuthorModule[];
}

export type { AuthorModule, BuildProgramOptions };

/** Only build evaluates the trusted project. A check never imports this module or reads source files. */
export async function buildSource(path: string, modules: readonly AuthorModule[] = []): Promise<unknown> {
  return await constructSource(await projectOf(path, modules));
}

export async function buildProgram(
  path: string,
  objective?: CheckObjective,
  options?: BuildProgramOptions,
): Promise<ProgramPlan> {
  const project = await projectOf(path, options?.modules ?? [], options?.helpers);
  const raw = await constructSource(project);
  const source: Source = JSON.parse(JSON.stringify(raw));
  try {
    return compileProgram(source, objective);
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    const tokens = error.message.split(ERROR_SEPARATOR);
    const location =
      tokens.map((key) => project.locations.get("@" + key)).find(Boolean) ??
      tokens
        .toReversed()
        .map((key) => project.locations.get("@event:" + key))
        .find(Boolean) ??
      tokens
        .toReversed()
        .map((key) => key && project.locations.get(key))
        .find(Boolean) ??
      project.locations.get("") ??
      `${path}:1:1`;
    throw new Error(`${location}: ${error.message}`, { cause: error });
  }
}
