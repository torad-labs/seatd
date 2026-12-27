import { isPlainRecord, stringProperty } from "./pipe-child-seats.policy.ts";

/*
 * The permission mode a swapped-in program starts in. A program takes its mode from `--permission-mode` on its
 * argv and from Desktop's `set_permission_mode` after that, and changes it itself as well: entering or leaving plan
 * mode, or a permission answer that carries a mode. A replacement is started from the first launch's argv, so
 * without this it would start in the mode the session began in (or in the one-time bypass of its first launch,
 * docs/architecture.md section 3) and silently undo a stricter mode the session is in since.
 */

const PERMISSION_MODE_FLAG = "--permission-mode";

/** `args` with every `--permission-mode`, in either spelling, replaced by one `--permission-mode=<mode>`. */
function withPermissionMode(args: readonly string[], mode: string): string[] {
  const kept: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    if (arg === PERMISSION_MODE_FLAG) {
      index += 1;
    } else if (!arg.startsWith(`${PERMISSION_MODE_FLAG}=`)) {
      kept.push(arg);
    }
  }
  return [...kept, `${PERMISSION_MODE_FLAG}=${mode}`];
}

/**
 * The mode a program says it is in now, when `line` is the `status` it writes to Desktop each time its mode
 * changes, whoever changed it: `{"type":"system","subtype":"status","permissionMode":"plan",…}`.
 */
function permissionModeSaidBy(line: string): string | undefined {
  if (!line.includes('"permissionMode"')) {
    return undefined;
  }
  let said: unknown;
  try {
    said = JSON.parse(line);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  if (!isPlainRecord(said) || said.type !== "system" || said.subtype !== "status") {
    return undefined;
  }
  const mode = stringProperty(said, "permissionMode");
  if (mode === "") {
    return undefined;
  }
  return mode;
}

export { permissionModeSaidBy, withPermissionMode };
