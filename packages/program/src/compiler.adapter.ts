import ts from "typescript";
import { constructorScope } from "./constructor-scope.adapter.ts";
import { authorSources } from "./embed.adapter.ts" with { type: "macro" };
import { type HelperScope, helperScope } from "./helper-scope.adapter.ts";
import { planSource } from "./lowering.adapter.ts";
import { type CheckObjective, compileProgram, type ProgramPlan, type Source } from "./reactions.policy.ts";
import { isRecord } from "./schema.policy.ts";
import { errorLocation, extractLocations } from "./source-locations.adapter.ts";

const BUN_MODE = "BUN_BE_BUN";
const SDK = "@seatd/program";
const MODULE_NAME = /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/u;
const TYPESCRIPT = /\.tsx?$/u;
const ALL_IMPORTS = /.*/u;
const RUNTIME_IMPORT = /\b(?:import|require|__require)\s*\(/u;

interface AuthorModule {
  readonly name: string;
  readonly source: string;
  readonly abi: 1;
}

interface Project {
  readonly guard: string;
  readonly sources: Map<string, string>;
  readonly locations: Map<string, string>;
  readonly dir: string;
  readonly file: string;
  readonly files: Record<string, string>;
  readonly paths: ReadonlyMap<string, string>;
}

function authorModule(descriptor: unknown): AuthorModule {
  if (
    !(isRecord(descriptor) && typeof descriptor.name === "string" && typeof descriptor.source === "string")
  ) {
    throw new Error("Expected a program module with name, TypeScript source and abi");
  }
  const { name, source, abi } = descriptor;
  if (!MODULE_NAME.test(name)) {
    throw new Error(`Expected an exact program module name, got ${name}`);
  }
  if (name === SDK || name.startsWith(`${SDK}/`)) {
    throw new Error(`Reserved program module: ${name}`);
  }
  if (abi !== 1) {
    throw new Error(`Unsupported program module ABI for ${name}; expected 1`);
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

async function loadSource(
  project: Pick<Project, "dir" | "files" | "sources">,
  file: string,
  visited = new Set<string>(),
): Promise<void> {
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
      ((ts.isImportDeclaration(statement) && !statement.importClause?.isTypeOnly) ||
        (ts.isExportDeclaration(statement) && !statement.isTypeOnly)) &&
      statement.moduleSpecifier &&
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
    [`${SDK}/field-schema`, `${home}field-schema.policy.ts`],
  ]);
  const files: Record<string, string> = {};
  const sources = new Map<string, string>();
  for (const descriptor of modules) {
    const { name, source } = authorModule(descriptor);
    if (paths.has(name)) {
      throw new Error(`Duplicate program module: ${name}`);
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
  const locations = new Map<string, string>([["@tag", `__source_${crypto.randomUUID()}`]]);
  const library = sourceLibrary({ dir, files, paths, sources });
  const input = { dir, files, sources };
  await loadSource(input, file);
  const scope = constructorScope(sources, (importer, specifier) => {
    if (specifier.startsWith(".")) {
      return localPath(input, importer, specifier);
    }
    return paths.get(specifier);
  });
  const guard = `__capture_${crypto.randomUUID().replaceAll("-", "")}`;
  const plans = new Map<string, ReturnType<typeof planSource>>();
  for (const target of sources.keys()) {
    plans.set(
      target,
      planSource(target, { helpers, library, locations, isModule: target.startsWith(home), scope }),
    );
  }
  for (const [target, render] of plans) {
    files[target] = render(guard);
  }
  return { dir, file, files, paths, locations, sources, guard };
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
    throw new Error(`Unknown program import "${path}" in ${importer}; supply an exact module`);
  }
  const candidate = Bun.fileURLToPath(new URL(path, Bun.pathToFileURL(importer)));
  if (!candidate.startsWith(project.dir) || candidate.startsWith(home)) {
    throw new Error(`Program import outside project: ${path} in ${importer}`);
  }
  const resolved = Bun.resolveSync(candidate, project.dir);
  if (
    !resolved.startsWith(project.dir) ||
    resolved.startsWith(home) ||
    resolved.slice(project.dir.length).split("/").includes("node_modules")
  ) {
    throw new Error(`Program import outside project: ${resolved} in ${importer}`);
  }
  return resolved;
}

function resolver(project: Project, script: string): Bun.BunPlugin {
  return {
    name: "program-sdk",
    setup(builder: Bun.PluginBuilder): void {
      builder.onResolve({ filter: ALL_IMPORTS }, ({ importer, path, kind }) => {
        if (path === script) {
          return { path };
        }
        if (kind === "dynamic-import" || kind === "require-resolve") {
          throw new Error(`Program modules must use static imports: ${path} in ${importer}`);
        }
        return { path: project.paths.get(path) ?? localPath(project, importer, path) };
      });
    },
  };
}

// Only in the trusted construction bundle. Freeze the graph at its origin
// before aliases can escape. A separate holder of the value stays mutable.
function captureGuard(name: string): string {
  return `"use strict";
function ${name}(value, seen = new WeakSet()) {
  if (value === null || (typeof value !== "object" && typeof value !== "function") || seen.has(value)) return value;
  seen.add(value);
  for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(value))) {
    if ("value" in descriptor) ${name}(descriptor.value, seen);
  }
  return Object.freeze(value);
}`;
}

async function bundle(project: Project, entry: string): Promise<string> {
  const script = `${project.dir}.seatd-build-${crypto.randomUUID()}.ts`;
  const built = await Bun.build({
    entrypoints: [script],
    banner: captureGuard(project.guard),
    files: { ...project.files, [script]: entry },
    target: "browser",
    define: { programCheckedHandlerTag: JSON.stringify(project.locations.get("@tag")) },
    metafile: true,
    format: "esm",
    minify: { whitespace: true },
    plugins: [resolver(project, script)],
    throw: false,
  });
  const [output] = built.outputs;
  if (!built.success || built.outputs.length !== 1 || output === undefined) {
    const details = built.logs.map((log) => log.message).join("\n");
    throw new AggregateError(built.logs, `The program must bundle to one JavaScript file: ${details}`);
  }
  const code = await output.text();
  const external = Object.values(built.metafile?.inputs ?? {}).some((source) =>
    source.imports.some((entryRef) => entryRef.external === true || entryRef.kind === "dynamic-import"),
  );
  if (external || RUNTIME_IMPORT.test(code)) {
    throw new Error("Program modules must use static imports");
  }
  return code;
}

const mutationFailure = /read.only|readonly|not extensible|not writable|non.configurable|non.extensible/iu;
function construct(code: string, cwd: string): unknown {
  const child = Bun.spawnSync([process.execPath, "--no-install", "-"], {
    cwd,
    env: { ...process.env, [BUN_MODE]: "1" },
    stdin: new TextEncoder().encode(code),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (!child.success) {
    const detail = child.stderr.toString().trim();
    let reason = "";
    if (mutationFailure.test(detail)) {
      reason = "impure constructor capture: mutated value: ";
    }
    throw new Error(`Program construction failed (${child.exitCode}): ${reason}${detail}`);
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
  return extractLocations(raw, project.locations);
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
    const location = errorLocation(error, project.locations, path);
    throw new Error(`${location}: ${error.message}`, { cause: error });
  }
}
