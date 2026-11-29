/**
 * How long the workspace holds a key that may begin its prefix chord or an escape sequence, a lone Escape
 * among them, before it types it: the legacy attach's 50 ms (`attach/Attach.kt:322-329`), short enough that
 * a lone Escape is never felt as lag. An attach's detach prefix waits longer (`session/detach-gate.policy.ts`),
 * since it holds only the prefix.
 */
export const HELD_INPUT_WAIT_MS = 50;
