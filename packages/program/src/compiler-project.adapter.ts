import ts from "typescript";
import { constructorScope } from "./constructor-scope.adapter.ts";
import { authorSources } from "./embed.adapter.ts" with { type: "macro" };
import { type HelperScope, helperScope } from "./helper-scope.adapter.ts";
import { planSource } from "./lowering.adapter.ts";
import { isRecord } from "./schema.policy.ts";

const SDK = "@seatd/program";
const MODULE_NAME = /^(?:@[\w-][\w.-]*\/)?[\w-][\w.-]*(?:\/[\w-][\w.-]*)*$/u;
const TYPESCRIPT = /\.tsx?$/u;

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

interface ProjectLoadOptions {
  readonly modules: readonly AuthorModule[];
  readonly builtInModules?: readonly AuthorModule[];
  readonly helpers?: Readonly<Record<string, string>>;
  readonly inlineText?: string;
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
  options?: { readonly visited?: Set<string>; readonly inlineText?: string },
): Promise<void> {
  const visited = options?.visited ?? new Set<string>();
  if (visited.has(file)) {
    return;
  }
  visited.add(file);
  const text = options?.inlineText ?? (await Bun.file(file).text());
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
  await Promise.all(dependencies.map((target) => loadSource(project, target, { visited })));
}

function sdkPathMap(home: string): Map<string, string> {
  return new Map([
    [SDK, `${home}program.types.ts`],
    [`${SDK}/program`, `${home}program.types.ts`],
    [`${SDK}/fragments`, `${home}fragments.ts`],
    [`${SDK}/capabilities`, `${home}capabilities.types.ts`],
    [`${SDK}/cluster`, `${home}cluster.ts`],
    [`${SDK}/expr`, `${home}expr.policy.ts`],
    [`${SDK}/field-schema`, `${home}field-schema.policy.ts`],
  ]);
}

function resolveProjectEntryFile(path: string, inlineText: string | undefined): string {
  const normalized = Bun.fileURLToPath(Bun.pathToFileURL(path));
  if (inlineText !== undefined) {
    return normalized;
  }
  return Bun.resolveSync(normalized, process.cwd());
}

function registerProjectModules(
  home: string,
  options: Pick<ProjectLoadOptions, "builtInModules" | "modules">,
  target: { paths: Map<string, string>; files: Record<string, string>; sources: Map<string, string> },
): void {
  for (const descriptor of options.builtInModules ?? []) {
    const { name, source } = authorModule(descriptor);
    const destination = `${home}builtin/${name}.js`;
    target.paths.set(name, destination);
    target.files[destination] = source;
  }
  for (const descriptor of options.modules) {
    const { name, source } = authorModule(descriptor);
    if (target.paths.has(name) && !target.paths.get(name)?.startsWith(`${home}builtin/`)) {
      throw new Error(`Duplicate program module: ${name}`);
    }
    const destination = `${home}modules/${name}.ts`;
    target.paths.set(name, destination);
    target.files[destination] = source;
    target.sources.set(destination, source);
  }
}

async function projectOf(path: string, options: ProjectLoadOptions): Promise<Project> {
  const helpers = options.helpers ?? {};
  const file = resolveProjectEntryFile(path, options.inlineText);
  const dir = Bun.fileURLToPath(new URL("./", Bun.pathToFileURL(file)));
  const home = `${dir}.seatd-author/`;
  const paths = sdkPathMap(home);
  const files: Record<string, string> = {};
  const sources = new Map<string, string>();
  registerProjectModules(home, options, { paths, files, sources });
  const embedded = await authorSources();
  for (const [name, source] of Object.entries(embedded)) {
    files[`${home}${name}`] = source;
  }
  const locations = new Map<string, string>([["@tag", `__source_${crypto.randomUUID()}`]]);
  const library = sourceLibrary({ dir, files, paths, sources });
  const input = { dir, files, sources };
  await loadSource(input, file, {
    ...(options.inlineText !== undefined && { inlineText: options.inlineText }),
  });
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

export type { AuthorModule, Project, ProjectLoadOptions };
export { localPath, projectOf };
