import type { CallFacts } from "./acp-permission-call.policy.ts";

import { isInside } from "./acp-permission-path.policy.ts";
import { CONTROL_CHARACTER, normalPathOf } from "./acp-permission-rule.policy.ts";

/*
 * How Desktop's permission rules and folder grants decide a call `agy` asks leave for (#135). The scope is read by
 * `acp-permission-scope.policy.ts`, the call by `acp-permission-call.policy.ts`.
 *
 * A call is decided deny first, then ask, then allow, as Claude Code decides one. A deny answers `agy` no without a
 * card, an ask always draws a card (never answered by a rule or a permission mode that would allow), and an allow, or
 * a read inside a granted folder, answers yes without one. Anything not proven allowed is asked of Desktop, as every
 * call was before. Proof is strict and a deny is generous:
 *
 * - a rule allows only the tool `agy` itself names the call as (`CallFacts.ownTool`): a card named from a title or a
 *   guess may be denied or asked, never allowed; a deny or an ask names either tool;
 * - a path is allowed only when the call names it, it has no control character, `~` or `.`/`..` part, and both its
 *   spelled form and its real one (symbolic links followed, `realPlaceOf`) fall inside the rule or the folder; a path
 *   is denied when either form matches, letter case ignored. A granted folder is bound to its real place when Desktop's
 *   write is accepted (`folderPlacesOf`), so a link retargeted later grants nothing new;
 * - a command is read word by word, and one the shell would rewrite before running is
 *   asked wherever a deny or an ask names commands;
 * - an MCP server rule allows only a tool whose name splits into that server and one tool unambiguously;
 * - a rule never decides the launch tool (`START_SESSION`): a place is always Desktop's to approve, and launch rules are
 *   their own.
 */

const DOT_PARTS = /(?:^|\/)\.\.?(?:\/|$)/u;

/** Where `agy` (the first), Claude and git find hooks and servers to run. */
const RUN_FROM: ReadonlySet<string> = new Set([".agents", ".claude", ".git"]);

interface PathContext {
  /** The folder the session works in. */
  readonly cwd: string;
  /** Folders, each as spelled and as it really was when it was granted. */
  readonly folders: readonly string[];
  /** A path's real form, symbolic links followed; undefined when it cannot be known. */
  realPlaceOf(path: string): string | undefined;
}

interface PathView {
  readonly spelled: string;
  readonly real: string | undefined;
  readonly isPlain: boolean;
}

function pathViewsOf(facts: CallFacts, context: PathContext): readonly PathView[] {
  return facts.paths.map((path) => {
    // A `..` is resolved by the file system after any link before it, not by its spelling, so it proves nothing.
    const isPlain = !(CONTROL_CHARACTER.test(path) || path.startsWith("~") || DOT_PARTS.test(path));
    let spelled = normalPathOf(path);
    if (!path.startsWith("/")) {
      spelled = normalPathOf(`${context.cwd}/${path}`);
    }
    return { spelled, real: context.realPlaceOf(spelled), isPlain };
  });
}

/** Proven: every path is plain, its real form is known, and both forms pass. */
function everyPathProven(views: readonly PathView[], passes: (path: string) => boolean): boolean {
  const isProven = (view: PathView): boolean =>
    view.isPlain && view.real !== undefined && passes(view.spelled) && passes(view.real);
  return views.length > 0 && views.every(isProven);
}

/**
 * The session's folders as spelled and as they really are now: Desktop's write's folders, the working directory and
 * the folders the session was started with. Bound when the write is accepted, so a link moved later moves nothing.
 */
function folderPlacesOf(
  folders: readonly string[],
  realPlaceOf: (path: string) => string | undefined,
): readonly string[] {
  return folders
    .filter((folder) => folder.startsWith("/"))
    .flatMap((folder) => {
      const spelled = normalPathOf(folder);
      const real = realPlaceOf(spelled);
      if (real === undefined) {
        return [spelled];
      }
      return [spelled, real];
    });
}

/** Whether the path lies in a folder inside `folder` whose files run commands. */
function isRunFrom(path: string, folder: string): boolean {
  const parts = path.slice(folder.length).split("/");
  return parts.some((part) => RUN_FROM.has(part.toLowerCase()));
}

/**
 * Whether the call names a path, and every one is inside the folders, both as spelled and as it really is. An edit of
 * a file that commands run from is never inside: it would run a command nobody was asked about.
 */
function isInsideFolders(facts: CallFacts, context: PathContext, kind: "read" | "edit"): boolean {
  return everyPathProven(pathViewsOf(facts, context), (path) =>
    context.folders.some((folder) => isInside(path, folder) && !(kind === "edit" && isRunFrom(path, folder))),
  );
}

export { folderPlacesOf, isInsideFolders };
