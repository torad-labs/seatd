import type { TranscriptLayout } from "#features/harnesses/harness.types.ts";
import { withoutTrailingSlash } from "./transcript.policy.ts";

/*
 * A profile's path templates as one seat reads them (docs/harness-profiles.md, Transcripts): `${VAR:-fallback}` from the
 * seat's launch environment, or the values its harness actually runs with, and `~` or a relative path from its home.
 */

const PATH_TEMPLATE_VARIABLE = /\$\{(?<key>[A-Za-z_][A-Za-z0-9_]*)(?::-(?<fallback>[^}]*))?\}/gu;
/** Template syntax a launch environment's value may not hold: a placeholder's braces, or a dayFolders wildcard. */
const TEMPLATE_SYNTAX = /[{}*]/u;
const REPEATED_SLASHES = /\/{2,}/gu;
const DOT_SEGMENTS: ReadonlySet<string> = new Set([".", ".."]);

interface LayoutContext {
  readonly homeDir: string;
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** Actual harness values mask launch values only for keys the profile references. */
  readonly ownedValues?: ReadonlyMap<string, string | undefined> | undefined;
}

function templatesOf(layout: TranscriptLayout): readonly string[] {
  if (layout.format === "processRecords") {
    return [layout.recordsDir, layout.projectsDir];
  }
  if (layout.format === "sessionFiles") {
    return [layout.path];
  }
  return layout.roots;
}

/** The variables a layout's templates name. */
function pathTemplateKeys(layout: TranscriptLayout): readonly string[] {
  return [
    ...new Set(
      templatesOf(layout).flatMap((template) =>
        [...template.matchAll(PATH_TEMPLATE_VARIABLE)].map((match) => match.groups?.key ?? ""),
      ),
    ),
  ].filter((key) => key.length > 0);
}

function configuredValue(context: LayoutContext, key: string): string | undefined {
  if (context.ownedValues?.has(key) === true) {
    return context.ownedValues.get(key);
  }
  return context.env?.[key];
}

function absoluteOf(expanded: string, homeDir: string): string {
  if (expanded === "~") {
    return homeDir;
  }
  if (expanded.startsWith("~/")) {
    return `${homeDir}/${expanded.slice(2)}`;
  }
  if (expanded.startsWith("/")) {
    return expanded;
  }
  return `${homeDir}/${expanded}`;
}

/**
 * A profile's path template as one seat reads it: `${VAR:-fallback}` from its launch environment, never the daemon's,
 * and `~` or a relative path from its home folder, each in one pass, with repeated slashes as one and no trailing one,
 * as the kernel names a file. A value that holds template syntax of its own (`{`, `}`, `*`) refuses the path, so a
 * launch environment never adds a placeholder or a wildcard a later expansion would read, and so does a path that
 * holds a `.` or `..` segment once expanded, which could leave the folders the profile names.
 */
function templatePathOf(template: string, context: LayoutContext): string | undefined {
  let isRefused = false;
  const literalOf = (key: string): string | undefined => {
    const configured = configuredValue(context, key);
    if (configured !== undefined && TEMPLATE_SYNTAX.test(configured)) {
      isRefused = true;
    }
    return configured;
  };
  // An empty HOME is no home, as `${VAR}` reads an empty value as unset: the daemon's own home stands in.
  const launchHome = literalOf("HOME");
  let { homeDir } = context;
  if (launchHome !== undefined && launchHome.length > 0) {
    homeDir = launchHome;
  }
  const expanded = template.replace(
    PATH_TEMPLATE_VARIABLE,
    (_match, key: string, fallback: string | undefined) => {
      const configured = literalOf(key);
      if (configured !== undefined && configured.length > 0) {
        return configured;
      }
      return fallback ?? "";
    },
  );
  const path = withoutTrailingSlash(absoluteOf(expanded, homeDir).replace(REPEATED_SLASHES, "/"));
  if (isRefused || path.split("/").some((segment) => DOT_SEGMENTS.has(segment))) {
    return undefined;
  }
  return path;
}

export type { LayoutContext };
export { pathTemplateKeys, templatePathOf };
