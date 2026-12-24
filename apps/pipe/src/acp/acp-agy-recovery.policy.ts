import forms from "./acp-agy-recovery.json" with { type: "json" };

const TRANSIENT = forms.transient.map((pattern) => new RegExp(pattern, "iu"));
const PERMANENT = new RegExp(forms.permanent, "iu");

/**
 * Whether `agy` gave the turn up because its backend dropped a call that can be made again: by its own word, or by one
 * of the failures known to pass. A spent quota and the like do not pass within a turn, whatever `agy` says of them.
 */
function isBackendDrop(failure: { readonly message: string; readonly canRetry?: boolean }): boolean {
  const { message, canRetry } = failure;
  return (
    !PERMANENT.test(message) && (canRetry === true || TRANSIENT.some((pattern) => pattern.test(message)))
  );
}

export { isBackendDrop };
