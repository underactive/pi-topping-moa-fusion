# Changelog

## [Unreleased]

## [0.9.0]

### Changed

- The model picker pages the model list with PgUp and PgDn, clamped at the first and last model, including while the filter is open, and jumps the thinking pane to its first or last level. The key row names those keys where it still fits on one row; at 80 columns that hint is left out so the dialog stays 24 rows. The dialog's size is unchanged.

### Fixed

- The model picker: Tab and Shift+Tab while the filter is open close the filter and move to the next or previous pane in one press. Before, the first press only closed the filter and left the focus on the model list.
- The prompt editor (the plan-mode prompt and the plan editor) wraps a line wider than its box at word boundaries, and cuts a word only when the word is wider than the box. Before, the editor drew each line as a single row and cut it at the right edge, so a long prompt was hidden past the box. The text was still kept and submitted. Wrapping only changes how the text is drawn: the submitted text has no added line breaks, and the line counter still counts lines you typed. The dialog's size is unchanged.

## [0.8.0]

### Added

- The MoA Fusion dialogs can be used with the mouse in fullscreen mode: the settings and the roster manager, the pre-flight with its roster list and model pickers, the opinion and debate slot pickers, the prompt editor's buttons, the plan review, the conflict review, the verification findings, the select prompts, the cancel list, the observer and the working card's skip button. A click on a button, a row, a tab chip or a pane does what the keys do there, and the wheel moves the list or scrolls the text under the pointer. A click on the prompt editor's text focuses the editor and does not place the caret. The text of a plan, of the findings and of the observer stays selectable, so a click on it does nothing, and the fan-out table has nothing to click. When the observer and the cancel list are open over one another (`F3` and `F4`), only the upper one answers the mouse. The keyboard works as before, regular mode has no mouse, and the dialogs look the same. This needs the mouse support of `@underactive/pi-topping-opentui` and `@underactive/pi-topping-opentui-tools`, which shipped in 0.15.0, to which both dependencies are raised.

### Changed

- The fan-out table's phase band animates a comet along the rule under the active phase's card while the run is live, as in pi-topping-persona-audit's progress table. The rest of the rule, and the rule of a finished run, stay plain. The dialog's size is unchanged.
- Verified compatibility with pi 1.7.0 (including 1.6.1): no pi export this extension imports was removed or changed, and typecheck and the full test suite pass against 1.7.0. Pi 1.6.1 removed `SettingsManager.getShowCacheMissNotices()` / `setShowCacheMissNotices()`; this extension does not use them. Pi 1.7.0 removed install telemetry (`SettingsManager.getEnableInstallTelemetry()` / `setEnableInstallTelemetry()`, `PI_TELEMETRY`); this extension does not use them. Pi 1.6.0's `render(): readonly string[]` rule still holds: `MoaProgressWidget.render` returns a fresh array and this extension subclasses no `Container`.
- Updated all four pi development dependencies from 1.6.0 to 1.7.0.

## [0.7.0]

### Added

- Ported the `moa` OpenTUI mockup suite into generated dialogs (`src/ui/generated/moa`), with 32 parity cases and goldens recorded from real OpenTUI (settings, roster manager, pre-flight, opinion/debate slots, model picker, cancel, working, observe, extension-select, conflict review, plan review, findings viewer, the fan-out table frozen, live and in minimal mode, prompt editor, and a compact case for each dialog that changes shape). The port runs `pi-topping-opentui port` (22 files), and `port:check` is green in both modes; parity reports 0 differing rows/cells for every case. Hand-written adapters in `src/ui/moa-dialogs.ts` build each dialog's props from the extension's state. Every dialog is the generated one at every terminal size: each lays itself out in the terminal it is given, keeps its full size where there is room (96 columns; 31 to 37 rows for the pre-flight and settings surfaces; the plan review, findings viewer and observer take a share of the terminal, see Changed) and shrinks down to 80x24, below which it is cut. The previous pi-tui overlays (the menu, roster editor, two-pane picker, cancel list, observer, plan review, findings viewer, conflict review and prompt editor) and the terminal-size probe that chose between the two are gone. Every MoA host (the pre-flight, opinion and debate slots, the `/mf-plan-settings` slot view, the roster editor and the implementer switch) opens the model + thinking picker pi-topping-splash and pi-topping-persona-audit open, ported from the splash mockup into `src/ui/generated/splash`: models grouped by provider with a `/` filter, and the highlighted model's thinking levels with their descriptions. The dialogs are: prompt editor (with the repo's file paths behind `@name`), model pickers, opinion/debate slots, conflict review, verification findings, plan review (real plan text, proposals and verdicts; also the saved-plan and planning-brief reviews with their own wording), cancel and observe overlays (re-drawn from the live run every tick), and `/mf-plan-settings` with the nested roster manager and the classifier pick list over the Jev models pi has. The fan-out table is the generated one too (see Changed). The working card is the generated one too (see Changed).
- The mockup repo gains optional `defaults` seeding on `ModelSlots`, a `blink` freeze for `PromptEditor`, and markdown overrides on `PlanReview`; all default to the sample data so the mockups and goldens are unchanged.
- The verification repair dialog offers *Send verifier findings to a different model* in the TUI, after *Send verifier findings to the implementer*. It opens the implementing model/thinking picker, switches the session to the pick, saves it as the default implementer, shows it in the table's Implement band and row, and sends the repair round to it with a note about the switch. It uses one repair round, like the plain send. Cancelling the picker, or picking a model pi cannot switch to (not in the registry, or no API key), reopens the dialog without using a round.
- Added `/mf-plan-verify` to verify the current working tree against an approved plan without re-implementing. When no in-session handoff is available, it lists saved plans and requires explicit review before verification.
- Added a hidden verification outcome message for terminal statuses, resolving the pending marker in subsequent model context.
- Added automatic verifier failover through the configured verifier, synthesizer, implementer, and session model, with self-checks labelled.

### Changed

- The plan review (and the saved-plan and planning-brief reviews), the verification findings viewer and the observer size themselves from the terminal they open in instead of a fixed 96x36: 90% of its columns and rows, at most 140x60 so lines of prose stay readable, and never under 80x24. The size is worked out when the viewer opens, from pi's own terminal size; a terminal made smaller afterwards still shrinks it, and a larger one takes effect the next time it opens. In a 260x86 terminal the plan review is 140x60 and shows 44 lines of the plan at a time instead of 20. The other dialogs keep their fixed sizes.
- The MoA Fusion table, and the MoA Opinion and MoA Debate tables that reuse it, is now drawn by the generated `MoaTable` (`src/ui/moaProgressOpenTui.ts` feeds it the widget's rows, clock, meters and previews every frame), in the design language of the other MoA dialogs and of pi-topping-persona-audit's progress table: a rail panel titled `MOA FUSION · <plan name>`, UPPERCASE phase headings, working rows on a dim highlight, and a footer with the total cost and time (`*` while a started row has no reported cost, `(+M:SS waiting)` for time spent on prompts) beside the shortcuts. The phase band's Powerline chevrons and shimmer are replaced by tab chips: the active phase is a solid accent chip with a spinner, drawn in reverse video so it also shows on a terminal that reports no colours; finished phases are marked `✓`, a phase with a failed or cancelled row `✗`, and under each name one `■` swatch per row shows its thinking-level colour (the Plan chip one per proposer) before the model, named by its id without the provider instead of a family short name. With the minimal fan-out header on, the active phase's heading is drawn as that chip instead of shimmering. A long model ref now shortens before a row's status text does, the table needs no Nerd Font, and a frame that cannot be drawn shows a one-line error instead of throwing out of pi's render loop.
- The working card (`Naming the plan`/`opinion`/`debate`/`spec`, `Sizing the roster`, and `/mf-spec`'s `Drafting the planning brief` and `Choosing the next question`) is now drawn by the generated `WorkingOverlay`, in the design language of the other MoA dialogs: a rail panel with an UPPERCASE title, the spinner and shimmering detail, a note saying what skipping does, and a footer with the elapsed clock, a skip button (`Skip naming`, `Skip sizing`, `Stop drafting`, `Stop asking`) and the key row. Enter now skips as well as Esc. It is 80 columns wide instead of half the terminal. Its timing is unchanged: it appears only after 200 ms of waiting and stays at least 500 ms, and other keys are still swallowed. `WorkingOverlayOptions` takes `note` and `skipLabel` in place of `hint`, and `skip` is now required.
- The TUI's select and confirm prompts are now the generated `ExtensionSelect` dialog in the shared design language instead of pi's built-in selector: the prompt's first line as the heading, the rest as its body, one row per option, Select / Cancel, and a footer that says what Esc does there. That covers the verification decision and the verification retry/skip prompts, the synthesizer and implementation failure prompts, the cancelled-proposer prompt, `/mf-spec`'s draft-failed, discard, save-failed and stop-questions prompts, the saved-plan list, and *Clear completed plan?* (now *Clear the plan* / *Keep it*). The verification decision's summary is cut to the dialog's width rather than the terminal's. Outside the TUI pi's own `select` and `confirm` still ask, and a prompt whose dialog cannot be drawn is reported and asked through pi's select. The mockup's `ExtensionSelect` gains optional `escNote` and `cancelHint` props for that footer; they default to the verification wording, so its goldens are unchanged.
- `applyImplementingSelection`, and the `MoaRunHost` and `InteractivePlanModeHost` methods of the same name, now resolve to whether the session model switched. Existing callers ignore the result.
- The delegation directive now requires delegated children to report and be integrated before the implementer finishes, and prohibits implementers from starting or waiting for final verification. The pending-marker wording now explains automatic verification and the recorded outcome.
- Verifier preflight now has a 90-second first-assistant-response deadline and automatically advances through eligible verifier candidates before offering a manual TUI picker. Every non-cancelled failed full run tries the remaining candidates before recovery; diagnostics distinguish startup failures from other full-run failures. Provider errors after an assistant message starts also advance the chain. The verifier row and subprocess use the same candidate thinking level.
- Verified compatibility with pi 1.5.2: no pi export this extension imports was removed or changed, no package entry point moved, and typecheck and the full test suite pass against 1.5.2. Pi 1.5.1's stopping of custom `readFile` callbacks for grep context lines and its omission of an empty `tools` array in OpenAI-compatible requests do not apply here: this extension does not register or override grep operations, and request serialization is pi's own. Pi 1.5.2's Continue/Fork/Cancel choice for a session whose directory is gone is host behaviour; this extension does not call `switchSession()`.
- Updated all four pi development dependencies from 1.5.0 to 1.5.2.
- Verified compatibility with pi 1.6.0: no pi export this extension imports was removed or changed, and typecheck and the full test suite pass against 1.6.0. Pi 1.6.0's breaking change (extension component `render()` returns `readonly string[]`; `Container` returns a cached array while its children are unchanged) does not apply here: this extension implements pi-tui's `Component` and returns freshly built arrays, and subclasses no `Container`.
- Updated all four pi development dependencies from 1.5.2 to 1.6.0.
- Pin `@underactive/pi-topping-opentui` to `0.14.4` (was `^0.14.1`). 0.14.2 commits each key's dialog update before `input()` returns, which the republished 0.14.1 tarball no longer does; without it a fresh install can break the dialog tests. 0.14.3 draws dialog panels on pi's `toolPendingBg` darkened by 20% (or `#2b2d30` when pi gives no RGB value) instead of the terminal default, so the transcript background no longer shows through. 0.14.4 has no source or API change.
- Pin `@underactive/pi-topping-opentui-tools` to `0.14.4` (was `^0.14.1`), which names `../pi-topping-mockups` in its example manifest and depends on `@underactive/pi-topping-opentui` 0.14.4, so the port tooling and the runtime are the same version.
- Pin `@underactive/pi-topping-primitives` to `0.13.0` (was `^0.12.1`). 0.13.0 reports the title of an open `showMenu` or `showClassifierPicker` overlay as an OSC 7501 question-blocked status, and extends the primitives repo's own loader-probe script. No export this extension imports was removed, renamed or changed, and typecheck and the full test suite pass against 0.13.0.
- Overlays that wait on a decision (plan review, verification findings, conflict review, the setup, roster, and model pickers, and the prompt editor) now pass pi 1.5.1's `blocked` option, so pi reports the terminal as blocked on the user while they are open, including inside an agent turn, where pi otherwise reports Working. It is the same record the program-status bridge already writes for its own waits, so the two cannot disagree; hosts older than 1.5.1 ignore the option and the bridge reports alone, as before. Progress, observe, and cancel overlays are unchanged.
- Every MoA dialog follows your pi keybindings, not just the verification findings viewer. The settings, roster manager, pre-flight, model and slot pickers, conflict review, cancel list and verification decision use `tui.select.up`, `down`, `pageUp`, `pageDown`, `confirm` and `cancel`. The plan review, findings viewer and observer add `tui.altScreen.top` and `bottom`, with plain Home and End still jumping beside them. The prompt editor uses `tui.select.cancel`, `tui.input.submit`, `tui.input.newLine` and `app.editor.external`, so Ctrl+J adds a line there, and the working card skips on `tui.select.confirm` and `cancel`. A default key you have moved off its action no longer does it, as in pi's own dialogs. Key rows name your keys and leave out an action you have unbound, except the model picker's, which keeps the default keys. The prompt editor's editing keys (`tui.editor.*`) are not followed, and hint text that mentions a key by name still uses the default key.

### Fixed

- Verification no longer races outstanding asynchronous delegated subagents; a settled implementation waits for their completion notice, while `/mf-plan-verify` can explicitly override that deferral.
- Cancel and tool-stop skips now explain why verification did not start when both an implementation handoff and verifier are configured; cases without a handoff remain silent.
- Repair kickoffs use follow-up delivery when another turn is already running, instead of attempting to start a concurrent turn.
- The verification findings popup builds its key hints from the keybindings and theme pi passes to the overlay, instead of pi's module-global `keyHint`, which can belong to a different copy of the pi packages and show default keys instead of the user's bindings. Actions the user has unbound are omitted from the hint row.
- The active phase chip's model row keeps its normal background and thinking-level swatch colours, with a left accent rail instead of inverting the swatches to ink.

## [0.6.0]

### Added

- A **decision classifier**, configured in `/mf-plan-settings` under a new *decision classifier* section. The Jev classifier model pi serves (the one `pi-topping-routesense` routes with) rates each submitted plan request SIMPLE, MEDIUM, COMPLEX or REASONING, and the MoA Fusion Pre-flight opens with the saved roster mapped to that tier already applied, with a note row under the title saying which roster and why; every slot stays editable and clearable, and a complete suggestion lands the cursor on Start fan-out. The same classifier rates each synthesizer conflict material or detail: details take the synthesizer's recommendation, are listed under an *Auto-reconciled* heading on the review overlay's Submit tab, and are fed back to the synthesizer as accepted without user review; a round whose conflicts are all details skips the overlay with a notification. The feature is off by default. Off, no credentialed classifier, a pi without classifier models, a timeout, or any classifier error leaves the pre-flight and the conflict overlay exactly as they were.
- Settings rows: *decision classifier* (Space toggles), *classifier model* (Enter opens the classifier picker shared with routesense: `auto` names the first Jev model with credentials; a pin reads `(unavailable)` once its credentials go), and one *simple* / *medium* / *complex* / *reasoning roster* row each (←/→ over the saved rosters, or `(none)`). The block persists as `decision` in `~/.pi/agent/mf-plan/settings.json` with `enabled`, `provider`, `model`, `timeoutMs` (default 3000), `circuitBreakerEnabled` (default on), `circuitBreakerCooldownSeconds` (default 30) and `tierRosters`; malformed fields fall back one by one, a half pin reads as `auto`, and a tier mapped to a roster that no longer exists reads as unmapped.
- The pre-flight classification runs behind a small *Sizing the roster* card that Esc skips. A classification that outlives `timeoutMs` is a timeout, not a verdict; with the breaker on, a timeout also skips the classifier for the cooldown and then admits one probe, and non-timeout errors never open it. The pre-flight and the conflict overlay share one breaker.
- `ConflictAnswer.kind` gains `auto` for a recommendation taken without user review.

### Changed

- Planless MoA proposer retries now start as soon as their slot settles, instead of waiting for the slowest proposer. They reuse the proposer's concurrency slot and cancel-overlay row; cancelling a retry still drops that slot without the replacement prompt.
- Update `@underactive/pi-topping-primitives` from `^0.10.0` to `^0.12.1`. 0.11.0 added glyphs this extension does not use; 0.12.0 adds `./classifier`, which the decision classifier imports for the Jev model chain, the normalized classify call, the answer readers, the circuit breaker, the persisted selection shape and the shared classifier picker; 0.12.1 fixes the primitives repo's own package-shape guard test, so CI passes for 0.12.0's export map and the published contents are unaffected.
- `/mf-plan-settings` now also configures the decision classifier; its command description says so.
- Verified compatibility with pi 1.5.0: no pi export this extension imports was removed or changed, no package entry point moved, and typecheck and the full test suite pass against 1.5.0. The function-key test now records that pi-tui 1.5.0 recognises Kitty F1-F4 release and repeat events itself; the bare `ESC[1Q` compatibility shim stays.
- Updated all four pi development dependencies from 1.4.0 to 1.5.0.

### Fixed

- Verification no longer loses sight of committed work. Implementation handoffs record the commit checked out at approval, and the verifier's git evidence diffs from that baseline to the working tree, listing the commits made since, the changed files and the patch. Criteria such as "only these files changed" or "README is unchanged from `main`" could previously only come back `cannot-verify` once the implementer committed, because the verifier saw only `git diff HEAD` and cannot run git itself. Patches are packed whole, smallest file first, within the existing 64 KB budget, and any omitted file is named. Criteria generation is told to phrase scope checks against that baseline diff. A handoff saved before this change falls back to `git diff HEAD`, and the evidence says that committed work is not shown.
- Herdr-app's Agent pane no longer reads Idle while MoA Fusion works outside a pi turn. Fan-out, synthesis, criteria generation, project checks and verification report Working over OSC 7501, MoA prompts report Blocked, and the end of a run reports finished.
- Herdr-app's Agent pane now reads Blocked instead of Working while a pending `ask_user_question` questionnaire or the Proposed Plan review opened by `exit_plan_mode` waits for you inside a pi turn, and while `/mf-plan-implement` asks you to review a plan found on disk. It returns to Working as soon as you answer.

## [0.5.0]

### Changed

- Depend on `@underactive/pi-topping-primitives` `^0.10.0` (was `^0.8.0`). Nothing it imports changed in between: 0.9.0 added `./env` and `./abort`, which it does not use, and 0.10.0 removed only the `pi-topping-compact` entry names from `./contracts`, which it never referenced. Every topping now asks for the same range, so an install of several shares one copy of the library. No visible change.
- Model references, registry catalogues, label truncation and the unframed model/thinking picker now use `@underactive/pi-topping-primitives` 0.5.0. MoA framing, saved/current thinking preferences and the registry's `off` fallback remain local.
- Saved model references with an empty provider or id are now treated as unset rather than accepted as valid references.
- Enter on Select with no matching model is now inert instead of returning to the overview; Cancel and Escape still go back.
- Model filters now accept printable pasted text and kitty-encoded characters, including while the action buttons are focused. Backspace edits one Unicode code point and returns focus to models.
- Picker list colours now follow the injected host theme (accent selection and muted descriptions, scroll indicators and no-match text) rather than pi's global select-list theme. Footer hints start at the body edge instead of a two-column inset and can use that extra wrapping space; action buttons keep their alignment.
- Use `PI_VIRTUAL_MODEL_API` from the shared primitives contracts for virtual-model detection.
- MoA settings now go through the shared `@underactive/pi-topping-primitives` 0.2.0 settings store. Every read-modify-write (debate, opinion, implementer, planning, roster changes and the setup overlay) is a locked update, which closes the lost-update race between concurrent sessions. The file keeps its path and tab format; writes are atomic, and the file is created 0600 (and its directory 0700 when new).
- A settings file that is not valid JSON is no longer silently overwritten: it reads as defaults without console output, and saves are refused with `Could not save MoA settings: …` until the file is fixed or removed.
- A failed settings save now shows that warning and the run continues; only the setup overlay still aborts, returning without reporting success.
- The vendored activity meter, shimmer, tool-activity labels and output-token tracker now come from `@underactive/pi-topping-primitives` 0.3.0 (`./activity` and `./activity-tui`).
- The MoA progress table's activity meters now saturate at an inclusive 80 tokens/s instead of a strict 40 (the shared `rateToLevel` default).
- The shimmer now matches a colour carried inside a compound SGR.
- Cost formatting (`formatCost`) and the braille and quadrant spinner frames now come from `@underactive/pi-topping-primitives` 0.6.0 (`./text`, `./glyphs`); rendered output is unchanged. The progress table's joined box glyphs stay local.
- Finding the pi to spawn, the SIGTERM-to-SIGKILL escalation, the tracked-process registry, the concurrency map, the pi version helpers and the agent `.md` loader now come from `@underactive/pi-topping-primitives` 0.8.0 (`./process`). The registry is still this extension's own (`trackedProcesses`), made by the shared `createProcessTracker()`, so `/reload` kills only what moa-fusion started. The `--no-mcp` probe and its cache stay local.
- An agent file that is malformed (bad YAML, or a non-string `name`, `description`, `tools`, `model` or `thinking`) is now skipped, and the rest of the directory still loads; before, one bad file aborted discovery. A YAML `null` for `tools`, `model` or `thinking` now counts as absent.
- A Debian-style `nodejs` binary is treated as a generic runtime, like `node` and `bun`, when moa-fusion looks for the pi to spawn.
- Verified compatibility with pi 1.4.0: no pi export this extension imports was removed or changed, no package entry point moved, and typecheck and the full test suite pass against 1.4.0.
- Updated all four pi development dependencies from 1.3.0 to 1.4.0.

### Fixed

- Tool-activity labels are cleaned (terminal sequences and stray control characters removed) before they are truncated, so an escape sequence is never cut in half.
- A subagent reply cut off at the model's output-token limit was passed on as if complete. `mf_plan_subagent` output (single and parallel) and `/mf-opinion` answers now start with `[Response was truncated: the model reached its output token limit.]`. The reply still counts as a success: children run in pi's JSON mode, which exits 0 on a truncated response.

## [0.4.5]

### Changed

- Verified compatibility with pi 1.3.0: no pi export this extension imports was removed or changed, and typecheck and the full test suite pass against 1.3.0.
- Updated all four pi development dependencies from 1.1.0 to 1.3.0.

### Fixed

- On pi 1.3.0 and later, a bare model id in `moa-explore` or `mf-plan` frontmatter (e.g. `gpt-6-luna`) no longer makes the `mf_plan_subagent` child exit with `Model "…" is ambiguous across providers` when several authenticated providers offer that id. Earlier pi picked the first in catalog order. The tool now qualifies a bare id as `provider/id` before spawning: it prefers a provider with working credentials, then catalog order. Qualified refs and ids the registry does not know are passed through unchanged.
- On pi 1.2.0 and later, `before_agent_start` also fires for runs another extension starts with `pi.sendMessage(…, { triggerTurn: true })`. Those runs no longer receive plan-mode instructions or consume the one-shot plan-exit reminder meant for the user's next prompt. Hosts that do not report the run's message type are treated as user runs, as before.

## [0.4.4]

### Added

- Added the opt-in `minimalFanoutHeader` setting to hide the phase/model band and shimmer the active phase name in all progress tables.

### Changed

- Verified compatibility with pi 1.1.0: no pi export this extension imports was removed or changed, and typecheck and the full test suite pass against 1.1.0.
- Updated all four pi development dependencies from 1.0.3 to 1.1.0.
- README and related comments clarify planning, verification, and subagent tool behavior.

### Fixed

- Fan-out, synthesis, verification, debate, and implementation cost rows no longer overstate cost for tiered-price models (e.g. Claude Haiku 5.5). The displayed cost is now the sum of the per-response costs the child reports, each priced at its own tier. Registry rates over cumulative tokens are used only when the child reports no cost.
- On pi 1.0.4 and later, pi's built-in MCP `codemode`/`tool_search` tools stay available under a `--tools` allowlist, so a read-only child that loads all extensions (extension-registered providers) could reach write-capable MCP servers. Those children now run with `--no-mcp`. Support is probed on the pi executable the child spawns, not the locally installed pi package. Default and isolated children already exclude built-in MCP through `--no-extensions` and are unchanged. Failed or indeterminate version probes are not cached, so later children can retry the capability check.
- Cancelling an implementation while a tool is running no longer starts the verifier; the Implement row settles as cancelled. A provider error before any assistant reply still offers the retry. Hosts without an `agent_before_settle` boundary still dispatch verification for normal completed implementations. Known limit: on pi before 1.1, a cancel that arrives just as the implementation turn finishes can still start the verifier.
- `/mf-plan` proposers, synthesizer, and verifier, `/mf-opinion`, `/mf-debate`, and the `mf_plan_subagent` tool no longer fail to spawn a child for `litellm-auto/*` (or any extension-registered virtual model). Such models are registered via pi's `registerVirtualModel`, which keeps their provider out of `getRegisteredProviderIds()`, so the child was launched with a plain `--no-extensions`, stripped the autorouter extension, and died with `Model "litellm-auto/auto" not found`. Extension-registered virtual models are now detected by pi's virtual-model api id and load extensions in the child, matching native extension providers such as claude-bridge.
- Control characters cannot reach verifier or debate tasks, the observer transcript, or the verification findings popup. This prevents malformed child output from breaking a subprocess argument or controlling the terminal.
- Long newline-delimited child stdout events are no longer truncated before parsing.
- The minimal fan-out header keeps inactive phase headings dim.
- The selected conflict tab in the plan review overlay now uses a wider label with wrapping. Inactive tabs keep the short width on the same row.

## [0.4.3]

### Changed

- Verified compatibility with pi 1.0.3: no pi export this extension imports was removed or changed, and typecheck and the full test suite pass against 1.0.3.
- Updated all four pi development dependencies from 1.0.0 to 1.0.3.

### Fixed

- `/mf-plan` no longer aborts the whole run when a proposer's reply contains a NUL or other control character. Retry tasks now strip control characters (keeping newlines, tabs, and carriage returns) before quoting a previous reply, and accepted proposals are cleaned the same way before synthesis. If a subagent task still cannot be passed as a process argument, only that agent fails, with the reason shown in its progress row, and the remaining proposers continue.
- On pi 1.0.3, Home and End jump to the top and bottom of the verification findings popup again. pi 1.0.3 moved its `tui.altScreen.top`/`bottom` bindings to Ctrl+Home/Ctrl+End. The popup now accepts those bindings and plain Home/End, which matches the plan review, observer, and menu views. Its hint row shows the configured binding.

## [0.4.2]

### Changed

- Verified compatibility with pi 1.0.0: no pi export this extension imports was removed or changed, and typecheck and the full test suite pass against 1.0.0.
- Updated all four pi development dependencies from 0.99.2 to 1.0.0.

### Fixed

- The MoA progress footer now keeps one cumulative elapsed time across fan-out, synthesis, implementation, verification, and verifier-driven repair rounds, while excluding time spent waiting for user input.
- Other sessions no longer run `moa-verifier` as a general-purpose subagent. Earlier versions installed `moa-proposer`, `moa-synthesizer`, and `moa-verifier` into `~/.pi/agent/agents/`, which subagent tools such as pi-subagents' `Agent` scan in every session, so a session outside `/mf-plan` could hand the verifier unrelated work. These three agents are no longer installed, and copies left by earlier versions are removed at session start. MoA runs already loaded them from the extension package, so edits to those copies never took effect.
- The `mf_plan_subagent` tool description now states its structured result shape, including the fields of each `results` entry. pi 1.0.0 codemode shortens each tool's declared output to one line of top-level field names, which left `results` as a bare name; the tool description is the one part of that summary kept verbatim, so script authors see the nested shape without calling `describeTool()`. The structured result itself is unchanged.

## [0.4.1]

### Added

- `write_plan`, `enter_plan_mode`, `exit_plan_mode`, and `mf_plan_subagent` now declare a pi 0.99 `outputSchema` and return matching `structuredContent` for RPC/JSON consumers, `tool_result` handlers, and codemode scripts: per-agent status, exit code, stop reason, usage, and capped output for subagent runs, and the approval outcome and kickoff route for plan exit. Model-facing text is unchanged.
- The same four tools now declare MCP-style `annotations`, so permission extensions see accurate destructive and idempotent hints. None claims to be read-only.

### Changed

- Updated all four pi development dependencies from 0.87.0 to 0.99.2.
- Plan-only tools stay out of normal mode by being removed from the active tool set, not through pi 0.99's `prepareLoadout`, which leaves hidden tools active and callable.

### Fixed

- Plan-only tools are now also removed on the first turn after leaving plan mode. Previously the exit-reminder turn skipped the leak repair, so a leaked `write_plan`, `exit_plan_mode`, or `mf_plan_subagent` stayed declared for that turn.

## [0.3.0]

### Added

- Added `/mf-spec`, an in-process requirements-clarification flow that asks up to five focused questions, reviews and saves approved `__spec.md` planning briefs, and prepares a `/mf-plan` handoff without exposing specs to `/mf-plan-implement`.
- A hidden `mf-plan-verification-pending` session marker now records when an approved implementation is expected to enter independent verification. Resuming before a verifier result is recorded warns that the implementation is still unverified.

### Changed

- Updated all four pi development dependencies from 0.86.0 to 0.87.0.
- The pi 0.87 settle-boundary context-edit and verification-marker integrations are capability-gated and remain inert on older hosts, which retain the existing request-time filtering and verification dispatch behavior.

### Fixed

- An assigned slot in the MoA Fusion Pre-flight overview can now be cleared back to `(none)` with Backspace or Delete. Previously a slot could only be reassigned to another model, never emptied.
- Reusable `[PLAN MODE ACTIVE]` and `[PLAN MODE RE-ENTRY]` instruction entries are now durably omitted with settle-boundary null context edits after plan-mode exit, preventing later compaction from carrying stale plan instructions into implementation.
- Custom OpenAI-compatible endpoints used by proposers and verifiers now benefit from pi 0.87's upstream strict-schema capability fix: unknown endpoints no longer receive strict tool schemas unless they explicitly advertise support.
- Saving or deleting an agent roster now takes effect immediately, without requiring a second save from the main settings overlay.
- A failed agent's error is now readable in full without widening the terminal. Provider failures were cut to 80 characters before reaching the progress table and then truncated again at the ACTIVITY column edge, hiding the part naming the cause. The message is now kept whole and word-wrapped beneath its row — breaking the JSON payload mid-token when it has no spaces to break on — while a short error stays inline as before.

## [0.2.0]

### Added

- A `Naming the plan`/`Naming the opinion`/`Naming the debate` working overlay while the cheap/fast model summarizes a submitted prompt into its slug, so the TUI no longer sits unresponsive during that call. Press **Esc** to skip naming and fall back to a name derived from the prompt.
- Panel dependence note in the synthesizer input: a blinded summary of proposal count, distinct models, and same-model clusters so agreement is weighted by dependence, not vote count alone.
- Pre-flight and replacement-time diversity warning when proposer slots share a model or provider, reminding that agreement between them is not independent evidence.
- Evidence-backed vs asserted tags in synthesizer `### Proposer alignment`, plus distinct-model support counts on conflict recommendation Details lines.
- Configurable `maxConcurrentAgents` setting (1–8, default 1) for MoA, opinion, debate, and plan subagent fan-outs.
- Configurable `maxVerificationRepairs` setting (0–5, default 2) for verifier-driven implementation repairs. When repairs are exhausted or disabled, a `.pi/mf-plan/<slug>__verification-handoff.md` file is written with every criterion's status, the full frozen checklist, gaps, and guidance to continue verification manually — and its path is named in the exhaustion notification.
- Cancelling a single proposer from the MoA cancel overlay now prompts, once the fan-out settles, to replace that slot with a different model or continue without it, instead of silently dropping the proposal and proceeding with the survivors. **Cancel ALL** (including during a replacement run) still aborts the run.

### Fixed

- Resuming, forking, or `--continue`-ing a session saved mid-plan no longer leaves the implementer with a read-only tool loadout after approval. The pre-plan-mode loadout is now persisted with the plan state.
- Subagent runs no longer log two spurious `event parse error: invalid session event` lines per run. pi 0.86.0's `system` wire messages are accepted instead of leading every failure report.
- Typechecking against pi 0.84.3 and newer declarations.
- Remove trailing ellipses from status labels.
- Correct progress timing and running counts for agents waiting in the concurrency queue.
- Show concurrency-limited fan-out agents as queued until they acquire a process-pool slot.
- Use success colors for positive verification notices instead of warning colors.

### Changed

- Child-agent concurrency default drops from the previous hard-coded limit of 5 to **1** via the new `maxConcurrentAgents` setting.
- Plan naming now uses `ctx.modelRegistry.streamSimple()` instead of the temporary `pi-ai/compat` entry, so proxy and OAuth base-URL overrides are honored.
- The subagent `CTX` column can now advance mid-turn from `message_update` usage, so one-long-turn provider bridges that report streaming usage are no longer forced to sit at `0.0%` until the run ends. A malformed usage reading is ignored without discarding the subagent's output.

### Removed

- The unfiled `docs/upstream-issue-live-usage.md` draft for a change that has shipped upstream.

## [0.1.0]

- Initial commit
