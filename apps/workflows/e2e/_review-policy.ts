// A small, immutable edge policy for the role connection. The serving
// identity comes from the bytes used for inference, never from a Git tool.
const artifact = JSON.stringify({
  redirect: [1, 0, 0],
  migrate: [0, 1, 0],
  guard: [0, 0, 1],
  text: [1, 0, 0],
  empty: [0, 1, 0],
  zero: [0, 0, 1],
});
const editorCheckpoint = Bun.CryptoHasher.hash("sha256", artifact, "hex");

function serveEditor(options: readonly string[], task: string): { option: string; servedCheckpoint: string } {
  const weights: Record<string, number[]> = JSON.parse(artifact);
  const context = weights[task];
  if (!context) {
    throw new Error("Unknown policy input");
  }
  const scores = options.map((option) => ({
    option,
    score: weights[option]?.reduce((sum, weight, i) => sum + weight * (context[i] ?? 0), 0) ?? 0,
  }));
  const [best] = scores.toSorted((left, right) => right.score - left.score);
  if (!best || best.score <= 0) {
    throw new Error("No permitted choice");
  }
  return { option: best.option, servedCheckpoint: Bun.CryptoHasher.hash("sha256", artifact, "hex") };
}

export { editorCheckpoint, serveEditor };
