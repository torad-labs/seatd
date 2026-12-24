<!-- Thanks for contributing to seatd. Please keep this pull request focused on one change. -->

## Summary

<!-- What does this change do, and why? Describe the behavior before and after, not just the code touched. -->

## Linked issue

<!-- e.g. Closes #123. For anything beyond a small fix, design discussion belongs in the issue first. -->

## Type of change

- [ ] Bug fix
- [ ] Feature
- [ ] Refactor with no behavior change
- [ ] Performance
- [ ] Documentation
- [ ] Tests only
- [ ] Tooling, build or rules

## How it was tested

<!-- Name the test files you ran (bun test <path>) and, for a bug fix, the test that fails without this change. -->

## Checklist

- [ ] Full CI is green on Linux and macOS, independent review is resolved, and the session model sweep passed if applicable.
- [ ] Before requesting review: `bun run pre-review` (on Rig, `bun run pre-review:rig`) passed on the clean candidate SHA, plus the relevant focused tests.
- [ ] New or changed behavior is covered by behavior tests. Tests use the real `.memory.ts` implementations, with fakes only at the edges (PTY, systemd, clock, socket), and no test is skipped or left as todo.
- [ ] State-machine changes update the machine's transition table and its `*.machine.test.ts` cases together.
- [ ] Documentation is updated: `README.md` and the relevant guide in `docs/` for user-facing or architectural changes.
- [ ] No rule suppressions: no rule switched off in a file, no new disable comments, no widened ignore lists. Any rule change is in its config, with its reason stated.
- [ ] No new runtime npm dependency in the daemon or gateway, and nothing new requires a Node binary.
- [ ] No program-specific knowledge hardcoded outside profile JSON data, and no runtime code loading.
- [ ] **No security invariant is weakened**: frame limits, paste-end-marker refusal, socket and token permissions, the attach token's one-seat scope, daemon-controlled seat identity, and the environment denylist all still hold (see SECURITY.md).
- [ ] Wire protocol 1 stays compatible, or the change is gated behind a new hello capability.
- [ ] Commit subjects follow the conventional format used in this repository (`feat(seats): ...`, `fix(submit): ...`, `docs(architecture): ...`).
- [ ] I agree that my contribution is licensed under the MIT License. No CLA or DCO sign-off is required.
