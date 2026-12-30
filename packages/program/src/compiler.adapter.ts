import { type AuthorModule, localPath, type Project, projectOf } from "./compiler-project.adapter.ts";
import { type CheckObjective, compileProgram, type ProgramPlan, type Source } from "./reactions.policy.ts";
import { isRecord } from "./schema.policy.ts";
import { errorLocation, extractLocations } from "./source-locations.adapter.ts";

const BUN_MODE = "BUN_BE_BUN";
const ALL_IMPORTS = /.*/u;
const RUNTIME_IMPORT = /\b(?:import|require|__require)\s*\(/u;
const TRAILING_SLASHES = /\/+$/u;
const mutationFailure = /read.only|readonly|not extensible|not writable|non.configurable|non.extensible/iu;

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
}
function __seatdStrip(value) {
  if (Array.isArray(value)) return value.map(__seatdStrip);
  if (value !== null && typeof value === "object") {
    const cleaned = {};
    for (const [key, entry] of Object.entries(value)) {
      if (!key.startsWith("__source_")) cleaned[key] = __seatdStrip(entry);
    }
    return cleaned;
  }
  return value;
}
function __seatdSerialize(value) {
  if (typeof value === "string") return JSON.stringify(__seatdStrip(JSON.parse(value)));
  if (value !== null && typeof value === "object") return JSON.stringify(__seatdStrip(value));
  throw new Error("Expected a Source, ProgramPlan, LessonPlan, or JSON proposal string");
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
  readonly builtInModules?: readonly AuthorModule[];
}

interface BuildInlineSourceOptions {
  readonly cwd: string;
  readonly modules?: readonly AuthorModule[];
  readonly builtInModules?: readonly AuthorModule[];
}

export type { AuthorModule } from "./compiler-project.adapter.ts";
export type { BuildInlineSourceOptions, BuildProgramOptions };

/** Only build evaluates the trusted project. A check never imports this module or reads source files. */
export async function buildSource(
  path: string,
  modules: readonly AuthorModule[] = [],
  options?: { readonly builtInModules?: readonly AuthorModule[] },
): Promise<unknown> {
  return await constructSource(
    await projectOf(path, {
      modules,
      ...(options?.builtInModules !== undefined && { builtInModules: options.builtInModules }),
    }),
  );
}

export async function buildSourceFromText(code: string, options: BuildInlineSourceOptions): Promise<unknown> {
  const virtualEntry = `${options.cwd.replace(TRAILING_SLASHES, "")}/__proposal_${crypto.randomUUID()}.ts`;
  return await constructSource(
    await projectOf(virtualEntry, {
      modules: options.modules ?? [],
      ...(options.builtInModules !== undefined && { builtInModules: options.builtInModules }),
      inlineText: code,
    }),
  );
}

export async function buildProgram(
  path: string,
  objective?: CheckObjective,
  options?: BuildProgramOptions,
): Promise<ProgramPlan> {
  const project = await projectOf(path, {
    modules: options?.modules ?? [],
    ...(options?.builtInModules !== undefined && { builtInModules: options.builtInModules }),
    ...(options?.helpers !== undefined && { helpers: options.helpers }),
  });
  const raw = await constructSource(project);
  let rawSource: unknown = raw;
  let effectiveObjective: CheckObjective | undefined = objective;
  if (isRecord(raw) && isRecord(raw.source) && isRecord(raw.objective)) {
    rawSource = raw.source;
    effectiveObjective ??= JSON.parse(JSON.stringify(raw.objective));
  }
  const source: Source = JSON.parse(JSON.stringify(rawSource));
  try {
    return compileProgram(source, effectiveObjective);
  } catch (error) {
    if (!(error instanceof Error)) {
      throw error;
    }
    const location = errorLocation(error, project.locations, path);
    throw new Error(`${location}: ${error.message}`, { cause: error });
  }
}
