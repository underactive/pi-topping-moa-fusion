# Handoff: Pin pi dependencies to 1.3.0

## Context

`package.json` pins all four `@earendil-works/*` devDependencies to exact `1.1.0`
(`pi-agent-core`, `pi-ai`, `pi-coding-agent`, `pi-tui`); `peerDependencies` are `"*"`.
`package-lock.json` is gitignored, so `package.json` is the pin. All four packages are
published at `1.3.0` on npm (released 2026-10-15), and the host `pi --version` on this
machine is already `1.3.0`. The gap to review is therefore **1.1.0 → 1.3.0**, i.e. the
1.2.0 and 1.3.0 releases.

Sources: [changelog](https://pi.dev/changelog),
[1.2.0](https://pi.dev/changelog/releases/1.2.0),
[1.3.0](https://pi.dev/changelog/releases/1.3.0).

## Pre-verification already done (in a throwaway copy, repo untouched)

A copy of the repo at `/tmp/moa-pi130` was installed with all four packages at `1.3.0`:

- `tsc --noEmit`: clean (exit 0).
- `npm test`: **120/120 pass**. (First run showed 119/120; the single failure was
  `test/rename-verification.test.mjs:15` calling `git ls-files` in the non-git copy — it
  passes after `git init`. Not a regression; the test passes in the real repo on 1.1.0.)
- Export diff of all `.d.ts` files, 1.1.0 → 1.3.0:
  - Removed, **zero usages in this repo** (verified by grep + typecheck):
    `ParsedModelResult`, `isCodemodeTool`, `isMcpAppResource`, `isToolSearchTool`,
    `parseModelPattern` (pi-coding-agent); `AssistantMessageFrame`,
    `AssistantMessageFrameEncoder`, `reduceAssistantMessageFrames` (pi-ai).
  - pi-agent-core and pi-tui removed nothing. Removed 1.2.0 source-only exports
    (`./client`, `./experimental/plugin`, `@earendil-works/pi-client|protocol|server`)
    are not imported here.
  - Added: `BeforeAgentStartUserEvent`, `BeforeAgentStartCustomEvent`,
    `BeforeAgentStartTrigger`, `reachesTools`-related types, published config schemas, etc.

**Conclusion: no compile-time or API breakage.** The unit suite mocks pi, so the runtime
deltas below are unexercised and need the required verification steps.

## Required work (minimum scope)

1. `package.json` → bump the four devDependencies from `1.1.0` to exact `1.3.0`.
   Exact, no caret — matches existing style and pi 1.3.0's own fix #10865 ("Pinned
   internal Pi dependencies to exact release versions"). Do not touch
   `peerDependencies: "*"`. Do not commit `package-lock.json` (gitignored;
   `test/rename-verification.test.mjs` only asserts on its `name` fields, so a version
   bump is safe).
2. `npm install`, then `npm run typecheck`, then `npm test` (expect 120/120).
3. `CHANGELOG.md`: `## [Unreleased]` is currently empty. Create `### Changed` and append,
   mirroring the 0.4.4/0.4.3 wording:
   - "Verified compatibility with pi 1.3.0: no pi export this extension imports was removed
     or changed, and typecheck and the full test suite pass against 1.3.0."
   - "Updated all four pi development dependencies from 1.1.0 to 1.3.0."

## Required verification (live smoke on pi 1.3.0)

The suite fakes the pi host (`test/plan-resume-tool-restore.test.mjs:36`), so these
1.2/1.3 runtime semantics are untested. Run once against the real host:

1. `/mf-plan` end-to-end: enter plan mode → MoA fan-out → approve → `exit_plan_mode` →
   implementation kickoff. Exercises the `sendUserMessage(…, TRIGGER_TURN)` paths
   (`src/index.ts:252`, `src/moa/fanout.ts:260`, `src/moa/reviewLoop.ts:164,167`,
   `src/planning/tools/enterPlanMode.ts:102`).
2. Resume a saved plan-mode session. 1.3.0 #10785 changed resume to restore the session's
   active tools; `src/planning/planMode.ts:799-810` infers "the active set is the plan
   loadout" from `PLAN_ONLY_REGISTERED_TOOLS` contamination and falls back to
   `fullLoadoutFallback()`. Confirm the loadout restores correctly and no plan-only tool
   leaks into normal mode (and no user tool is silently re-added) — `plan-tool-leak` and
   `plan-resume-tool-restore` scenarios, but live.
3. Spawn `mf_plan_subagent` with `moa-explore` — see risk A.

## Risk / decision items (decide during planning)

### A. `--model` ambiguity error for bare frontmatter ids (1.3.0 #10160) — highest priority

1.3.0 changed `--model` resolution: when a bare id matches several providers, pi now
prefers the one with credentials and otherwise **hard-errors** instead of picking catalog
order (`dist/core/model-resolver.js:339-352`):
`Model "X" is ambiguous across providers: … More than one matching provider is
authenticated. Use --provider or provider/model.`

Exposure in this repo:

- `src/runtime/runner.ts:163` passes `--model ${modelOverride ?? agent.model}` to every child.
- `moa-explore` never receives an override (`src/planning/tools/mfPlanSubagent.ts:144`
  only overrides `mf-plan`), so its frontmatter reaches `--model` verbatim. The shipped
  default `agents/moa-explore.md:5` is the **bare id** `claude-haiku-4-5`
  (`agents/mf-plan.md:5` is bare too, but `mf-plan` is always overridden by the session
  model when `ctx.model` exists).
- The first-run setup gate that writes full `provider/id` refs
  (`src/ui/moaSetupOverlay.ts:401`) only runs in the `/mf-plan` TUI flow when
  `agentDefaultsConfigured` is false (`src/planning/tools/enterPlanMode.ts:46-52`;
  default is false, `src/config/settings.ts:105`). The model-initiated `enter_plan_mode`
  → `mf_plan_subagent` path never runs it, and installed frontmatter is explicitly
  authoritative even when hand-edited.
- `hasConfiguredAuth` is presence-based (`model-runtime.js:366`). On this machine
  `auth.json` has `anthropic`, `cursor`, and `ramp-router`, and `pi --list-models` shows
  all three offer `claude-haiku-4-5` → the child errors where 1.1.0 silently picked
  catalog order (anthropic) and worked.

Options: (a) resolve bare ids at spawn against `ctx.modelRegistry` and pass a qualified
ref (restores 1.1.0 behavior deliberately); (b) ship provider-qualified defaults in
`agents/*.md`; (c) force the setup gate before any subagent spawn; (d) accept and
document. Recommend (a), or (b) plus (a) for hand-edits. Minimum scope does not require
the fix, but the smoke test must confirm whether it bites, and the decision must be
recorded.

### B. `-p` now exits 1 when the final response is truncated (1.2.0 #10799)

Print mode used to exit 0 silently when output was cut off at the model's token limit; it
now prints the partial text, warns on stderr, and exits 1. `isFailedResult`
(`src/runtime/results.ts:79`) treats `exitCode !== 0` as failure, and it drives status
across fan-out, synthesis, debate, opinion, and `mf_plan_subagent` — so a truncated but
usable child reply is now classified as failed (previously "success"). Decide whether to
treat "exit 1 + messages present + truncation stop reason/stderr warning" as
success-with-warning, or accept the stricter classification. Low frequency (only
output-token-limit truncation); verify if a low max-output model is easy to exercise.

### C. `before_agent_start` union and busy-while-starting (1.2.0 #10267/#10739)

- `before_agent_start` now also fires for runs started by another extension's
  `pi.sendMessage(…, { triggerTurn: true })`, and `BeforeAgentStartEvent` is a union on
  `messageType` (`"user"` carries `prompt`/`images`; `"custom"` carries `message`).
  `onBeforeAgentStart` (`src/planning/planMode.ts:742`) takes no event argument, so it is
  signature-compatible, but it now injects plan/exit-reminder messages into foreign custom
  runs, and the one-shot `needsExitReminder` latch could be consumed by a custom run
  before the user's next real prompt. This extension creates no custom runs itself.
  Recommended: type the handler as `BeforeAgentStartEvent` and gate injection on
  `event.messageType === "user"` (upstream's guidance for prompt-only handlers).
- The session now counts as busy while a run starts: `ctx.isIdle()` is false during
  `before_agent_start` (footer shows `working` instead of `waiting` during start —
  cosmetic, arguably more correct), and `pi.sendUserMessage()` requires `deliverAs` in
  that window. `TRIGGER_TURN` (`src/shared/modelRefs.ts:7`) has no `deliverAs`; the call
  sites fire from tool handlers, commands, and post-settle async flows, so landing inside
  the start window is unlikely (the verification kickoff race already has `.catch`
  handling). Verify during the smoke test; only add `deliverAs` if a failure is observed.

## Passive improvements noticed (no work required)

- 1.3.0 clean model switching drops the previous model's thinking instead of sending it as
  text — benefits `/mf-plan`'s implementer model switches (`applyImplementingSelection`).
- 1.2.0 codemode declarations show input constraints (`@` tags) for this repo's TypeBox
  tool parameters — free improvement for codemode script authors.
- 1.3.0 #10999 fixes `ctx.ui.custom({ overlay: true })` `done()` closing the topmost
  overlay instead of its own — relevant to the setup → roster manager → picker overlay
  stacking. No workaround exists in this repo to remove (checked).
- 1.2.0 `serializeConversation()` omits thinking blocks — smaller compaction/summary
  requests, no repo involvement.
- 1.3.0 resumed sessions keep active tools with `--tools +name/-name`: children spawn
  fresh with `--no-session`, so no effect on `src/runtime/runner.ts`.
- 1.3.0 kimi-coding `models.json` base-URL overrides must include `/v1`: user-config
  note only, worth a README/docs line if any user overrides that provider.
- `reachesTools` (1.2.0): no registered tool here reaches other pi tools
  (`mf_plan_subagent` spawns a subprocess, not `ctx.executeTool`), so nothing to declare.

## Do not do without asking

- Do not remove the legacy-host fallbacks: the `--no-mcp` version probe
  (`src/runtime/piCapabilities.ts`, min 1.0.4), the `settleBoundarySeen` gating in
  `onAgentSettled`, or `test/verification-legacy-host-dispatch.test.mjs` /
  `test/verification-without-settle-boundary.test.mjs`. They exist because
  `peerDependencies` is `"*"`.
- Do not tighten `peerDependencies` to `^1.3.0` without an explicit decision — it would
  discard the older-host compatibility layers above.
- Do not commit (AGENTS.md: commit only when asked).