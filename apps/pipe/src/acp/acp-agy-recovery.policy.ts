import forms from "./acp-agy-recovery.json" with { type: "json" };

const PREFIX = new RegExp(forms.prefix, "iu");
const TRANSIENT = forms.transient.map((pattern) => new RegExp(pattern, "iu"));
const PERMANENT = new RegExp(forms.permanent, "iu");

/**
 * Whether `agy` gave the turn up over a call that can be made again, which its backend dropped or whose reply came out
 * broken: by its own word, or by one of the failures known to pass. A spent quota, a reply the safety filters blocked
 * and the like do not pass within a turn, whatever `agy` says of them.
 */
function isBackendDrop(failure: { readonly message: string; readonly canRetry?: boolean }): boolean {
  const { canRetry } = failure;
  const message = failure.message.replace(PREFIX, "");
  return (
    !PERMANENT.test(message) && (canRetry === true || TRANSIENT.some((pattern) => pattern.test(message)))
  );
}

export { isBackendDrop };
