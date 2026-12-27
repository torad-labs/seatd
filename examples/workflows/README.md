# Programs with a caller-owned worker

Start with [ordinary executables](../programs/dispatch.ts) for managed I/O. These examples cover a different case: another application already owns the work. A workflow is one program, not a second daemon.

- [Research](research.ts) requests a draft, checks a review and asks for approval. Findings or rejection send the topic back for revision. A lock alone is insufficient: the measurement must have a verified receipt.
- [Closeout](closeout.ts) checks the receipt before requesting a summary. It asks for answers only when questions remain.
- [Portable hosts](portable/README.md) reuse one reading under different acceptance rules.

The two recorded programs declare their effects in [sessions.ts](sessions.ts) and [checks.ts](checks.ts). The host supplies the matching receipts. They do not launch an agent, read a local result file or assume that accepting work means completing it.

```sh
seatd check examples/workflows/research.ts
seatd check examples/workflows/closeout.ts
seatd test examples/workflows/closeout.ts examples/workflows/refused.json
```

In the last case the measurement exists but its receipt is negative. The program must stop with failure before asking for a summary. See the [recorded cases](../../apps/workflows/e2e/recorded-examples.e2e.test.ts) for revision, approval and both closeout paths.
