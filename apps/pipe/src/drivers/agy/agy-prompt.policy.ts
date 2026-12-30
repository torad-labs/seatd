import { editor } from "./agy-editor.policy.ts";
import { idle } from "./agy-picker.policy.ts";

const PERMISSION_ROW = /^Requesting permission for:\n\s*(?<command>.*?)\n[\s\S]*?^> 1\. Yes, run command$/mu;
const fingerprint = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");
const ENTER = "\r";
function activePermission(frame: string): string | undefined {
  // The scrollback may still contain a previous confirmation. Never type
  // an approval at an editor, selector or unrelated newer permission.
  if (editor(frame) || idle(frame)) {
    return;
  }
  const panel = frame.slice(frame.lastIndexOf("Requesting permission for:"));
  if (panel.includes("\nSwitch Model\n")) {
    return;
  }
  return PERMISSION_ROW.exec(panel)?.[1];
}

export { activePermission, ENTER, fingerprint };
