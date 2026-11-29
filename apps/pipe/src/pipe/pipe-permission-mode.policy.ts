/*
 * The permission mode a swapped-in program starts in. A program takes its mode from `--permission-mode` on its
 * argv and from Desktop's `set_permission_mode` after that. A replacement is started from the first launch's argv,
 * so without this it would start in the mode the session began in (or in the one-time bypass of its first launch,
 * 32-pipe-seats.md section 3) and silently undo a stricter mode the person chose since.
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

export { withPermissionMode };
