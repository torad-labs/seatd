/** Shared domain vocabulary for a conservative observation, never input authority. */
export const SCREEN_VERDICTS = ["prompt", "working", "question", "approval", "menu", "unknown"] as const;
export type ScreenVerdict = (typeof SCREEN_VERDICTS)[number];
