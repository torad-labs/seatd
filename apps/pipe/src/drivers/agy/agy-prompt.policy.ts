import { editor } from "./agy-editor.policy.ts";
import { idle } from "./agy-picker.policy.ts";
import { defaultTerminal } from "./agy-terminal-profile.policy.ts";

const fingerprint = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");
function activePermission(frame: string, ui = defaultTerminal): string | undefined {
  // The scrollback may still contain a previous confirmation. Never type
  // an approval at an editor, selector or unrelated newer permission.
  if (editor(frame, [], ui) || idle(frame, ui)) {
    return;
  }
  const start = frame.lastIndexOf(ui.labels.permission);
  if (start < 0) {
    return;
  }
  const panel = frame.slice(start);
  if (panel.includes(`\n${ui.labels.selector}\n`)) {
    return;
  }
  return ui.patterns.permissionRow.exec(panel)?.[1];
}

export { activePermission, fingerprint };
