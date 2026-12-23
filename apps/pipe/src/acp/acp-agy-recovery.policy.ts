import forms from "./acp-agy-recovery.json" with { type: "json" };

const NOTICE = new RegExp(forms.notice, "u");
const TRANSIENT = forms.transient.map((pattern) => new RegExp(pattern, "iu"));
const PERMANENT = new RegExp(forms.permanent, "iu");

/**
 * What `agy` says when it could not go on, as when its quota is spent: text of the turn, which it then ends like any
 * other. It sends the whole of it in one piece (agy 1.6.3): an empty line, the sign and one line, and a line saying so
 * once it gave up trying again. No reply of a model is that, or has a piece that is.
 */
function noticeIn(text: string): string | undefined {
  return NOTICE.exec(text)?.[1];
}

/** Whether `agy` gave a call up because its backend dropped it, so that the same conversation can make it again. */
function isBackendDrop(text: string): boolean {
  const notice = noticeIn(text);
  return notice !== undefined && !PERMANENT.test(notice) && TRANSIENT.some((pattern) => pattern.test(notice));
}

export { isBackendDrop, noticeIn };
