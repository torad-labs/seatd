import forms from "./acp-agy-recovery.json" with { type: "json" };

/** Only agy's own short, standalone warning line can be a failed attempt. */
const MAX_WARNING = 2048;
const TRANSIENT = forms.transient.map((pattern) => new RegExp(pattern, "iu"));
const PERMANENT = new RegExp(forms.permanent, "iu");

function couldBeWarning(text: string): boolean {
  const trimmed = text.trim();
  return (
    text.length <= MAX_WARNING &&
    (trimmed.startsWith(forms.marker) || trimmed.length === 0) &&
    !trimmed.includes("\n")
  );
}

function isBackendDrop(text: string): boolean {
  const line = text.trim();
  if (!line.startsWith(forms.marker) || PERMANENT.test(line)) {
    return false;
  }
  const detail = line.slice(forms.marker.length).trimStart();
  return TRANSIENT.some((pattern) => pattern.test(detail));
}

export { couldBeWarning, isBackendDrop };
