import assert from "node:assert/strict";

const { MoaProgressWidget, MoaProgressTableComponent } = await import("../src/ui/moaProgressWidget.ts");
const { tableLayout } = await import("../src/ui/generated/moa/progress.ts");
const { formatAgentPreview } = await import("../src/ui/agentTranscript.ts");
const { formatElapsed, formatTokens, usageBar, contextPercent } = await import("../src/ui/agentStatus.ts");
const { resolveModelCost } = await import("../src/moa/modelRuntime.ts");
const { visibleWidth } = await import("@earendil-works/pi-tui");

const strip = (s) => s.replace(/\x1b\[[0-9;]*m/g, "");
const PROPOSERS = [
	{ provider: "anthropic", id: "claude-opus-4" },
	{ provider: "openai", id: "gpt-5" },
];
const SYNTHESIZER = { provider: "google", id: "gemini-3-pro" };
const IMPLEMENTER = { provider: "anthropic", id: "claude-opus-4" };
const VERIFIER = { provider: "openai", id: "gpt-5" };
const CONTEXT_WINDOW = 200_000;
const PLAN_NAME = "voice-transcribe-plan";

/**
 * pi theme doubles for the OpenTUI runtime, which resolves the table's palette from a theme's
 * `colors`, `getColorMode()` and, when present, the escape sequences pi opens each token with.
 * CODED_THEME opens every token the table uses with its own 256-colour index, so a rendered
 * cell can be traced back to the pi token it was painted with. PLAIN_THEME has no colours at
 * all: every token paints the terminal default, as pi's theme does on a terminal that reports
 * none.
 */
const TOKEN_CODES = {
	accent: 31, text: 32, dim: 33, muted: 34, borderMuted: 35, success: 36, error: 37, warning: 38,
	mdLink: 39, mdHeading: 40, selectedBg: 41, toolPendingBg: 42,
	thinkingOff: 90, thinkingMinimal: 91, thinkingLow: 92, thinkingMedium: 93,
	thinkingHigh: 94, thinkingXhigh: 95, thinkingMax: 96,
};
const CODE = TOKEN_CODES;
const CODED_THEME = {
	colors: {},
	getColorMode: () => "truecolor",
	getFgAnsi: (token) => `\x1b[38;5;${TOKEN_CODES[token] ?? 15}m`,
	getBgAnsi: (token) => `\x1b[48;5;${TOKEN_CODES[token] ?? 16}m`,
};
const PLAIN_THEME = { colors: {}, getColorMode: () => "truecolor" };

/**
 * A rendered line as its styled runs. The runtime opens every run with a reset that carries the
 * run's attributes (`\x1b[0;1;7m`: bold, reverse), then its foreground and background.
 */
function runs(line) {
	const found = [];
	for (const m of line.matchAll(/\x1b\[0((?:;\d+)*)m((?:\x1b\[[34][\d;]*m)*)([^\x1b]*)/g)) {
		const attrs = new Set(m[1].split(";").filter(Boolean).map(Number));
		const fg = /\x1b\[38;5;(\d+)m/.exec(m[2])?.[1];
		const bg = /\x1b\[48;5;(\d+)m/.exec(m[2])?.[1];
		found.push({
			bold: attrs.has(1), dim: attrs.has(2), reverse: attrs.has(7),
			fg: fg === undefined ? undefined : Number(fg), bg: bg === undefined ? undefined : Number(bg),
			text: m[3],
		});
	}
	return found;
}
/** The styled run that draws `text`. */
const runOf = (line, text) => runs(line).find((run) => run.text.includes(text));

// The panel's rows: its top rail row, the title, the blank under the title, then the body,
// which starts with the band when it shows and the column header otherwise.
const TITLE_ROW = 1;
const FIRST_BODY_ROW = 3;
/** A row with nothing on it but the panel's rail. */
const blank = (line) => /^▌?\s*$/.test(line);
const headerIndex = (lines) => lines.findIndex((line) => /MODEL.*CTX.*MONITOR/.test(line));
const footerRuleIndex = (lines) => lines.findLastIndex((line) => /^▌ ─+\s*$/.test(line));
/** The rows between the column header and the footer rule: headings, agent rows and sub-rows. */
const bodyRows = (lines) => lines.slice(headerIndex(lines) + 1, footerRuleIndex(lines));
/** A phase heading, plain or drawn as the active chip. */
const headingIndex = (lines, name) => lines.findIndex((line) => new RegExp(`^▌ +(?:[◐◓◑◒●] )?${name}\\s*$`).test(line));

/** Fake ExtensionContext mirroring pi's setExtensionWidget replace/dispose semantics. */
function fakeCtx(mode = "tui", theme = CODED_THEME) {
	const state = { widget: undefined, mounts: 0, disposed: 0, order: [] };
	const tui = { requestRender: () => {}, terminal: { rows: 40, columns: 120 } };
	const ctx = {
		mode,
		ui: {
			// pi disposes the widget already registered under a key before
			// installing its replacement, so one key is at most one component.
			setWidget: (_key, factory) => {
				if (state.widget) {
					state.widget.dispose?.();
					state.widget = undefined;
					state.disposed++;
					state.order.push("widgetDisposed");
				}
				if (!factory) return;
				state.widget = factory(tui, theme);
				state.mounts++;
			},
			custom: () => assert.fail("progress surfaces must never open a focus-stealing overlay"),
		},
	};
	return { ctx, state, current: () => state.widget };
}

const assistantMessage = (text) => ({ role: "assistant", content: [{ type: "text", text }] });

/** The 256-colour index CODED_THEME paints each thinking level's token with. */
const THINKING_HUE = { off: 90, minimal: 91, low: 92, medium: 93, high: 94, xhigh: 95, max: 96 };
const BRAILLE_ANY = "⢀⣀⣠⣤⣴⣶⣾⣿";
/** The foreground index painted on each MONITOR braille glyph in a rendered line. */
function meterHueCodes(line) {
	return runs(line).flatMap((run) => [...run.text].filter((ch) => BRAILLE_ANY.includes(ch)).map(() => run.fg));
}
/** Drive the first `count` rows' meters off idle with a steady high output rate. */
function driveMeters(widget, component, count) {
	let now = 1_000;
	for (let sample = 0; sample < 8; sample++) {
		for (let i = 0; i < count; i++) widget.updateOutput(i, sample * 40, 0);
		component.sampleMeters((now += 100));
	}
}

function makeWidget(mode = "tui", planName = PLAN_NAME) {
	const seen = { closeStacked: 0 };
	const { ctx, state, current } = fakeCtx(mode);
	const widget = new MoaProgressWidget(ctx, () => CONTEXT_WINDOW, {
		closeStacked: () => {
			seen.closeStacked++;
			state.order.push("closeStacked");
		},
	}, planName);
	return { widget, state, current, seen };
}

// ── token counts use compact k/m suffixes ─────────────────────────────────
{
	assert.equal(formatTokens(999), "999");
	assert.equal(formatTokens(10_300), "10.3k");
	assert.equal(formatTokens(1_250_000), "1.3m");
}

// ── cost uses registry rates and accumulated token usage ──────────────────
{
	const model = { provider: "test", id: "model", cost: { input: 2, output: 4, cacheRead: 1, cacheWrite: 3 } };
	const ctx = { modelRegistry: { find: () => model } };
	const usage = { input: 1_000, output: 2_000, cacheRead: 3_000, cacheWrite: 4_000, cacheWrite1h: 0 };
	assert.equal(resolveModelCost(ctx, { provider: "test", id: "model" }, usage), 0.025);
	assert.equal(resolveModelCost({ modelRegistry: { find: () => undefined } }, { provider: "test", id: "missing" }, usage), undefined);
}

// ── reported per-response cost wins over cumulative registry tiers ────────
{
	// Three requests of 60k input + 1k output on a tier that applies above 100k
	// input tokens. Each request is priced at the base rate; pricing the 180k
	// cumulative total as one request would use the higher tier (5x overstated).
	const model = {
		provider: "test",
		id: "tiered",
		cost: {
			input: 0.1,
			output: 0.5,
			cacheRead: 0,
			cacheWrite: 0,
			tiers: [{ inputTokensAbove: 100_000, input: 0.5, output: 2.5, cacheRead: 0, cacheWrite: 0 }],
		},
	};
	const ctx = { modelRegistry: { find: () => model } };
	const perResponse = 0.006 + 0.0005;
	const usage = { input: 180_000, output: 3_000, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, cost: perResponse * 3 };
	assert.equal(resolveModelCost(ctx, { provider: "test", id: "tiered" }, usage), perResponse * 3);
	// No reported cost: registry fallback still applies.
	const fallback = resolveModelCost(ctx, { provider: "test", id: "tiered" }, { ...usage, cost: 0 });
	assert.equal(typeof fallback, "number");
	assert.ok(fallback > perResponse * 3);
}

// ── context states distinguish unknown from a reported zero ───────────────
{
	assert.equal(contextPercent(undefined, CONTEXT_WINDOW).trim(), "—");
	assert.equal(usageBar(undefined, CONTEXT_WINDOW), "      [??????????]");
	assert.match(contextPercent(0, CONTEXT_WINDOW), /0\.0%\/200\.0K/);
	assert.equal(usageBar(0, CONTEXT_WINDOW), "  0.0% [░░░░░░░░░░]");
	assert.match(contextPercent(42_000, CONTEXT_WINDOW), /21\.0%\/200\.0K/);
}

// ── progress is a widget, so it works headless and never blocks ───────────
{
	const { widget, state } = makeWidget("print");
	widget.startFanout(PROPOSERS);
	widget.switchToSynthesizing(SYNTHESIZER, "synthesizing plan");
	assert.equal(state.mounts, 1, "every mode takes the same widget path");
	widget.stopWidget();
	assert.equal(state.widget, undefined);
}

// ── fan-out mounts the agent table once and holds it through synthesis ───
{
	const { widget, state, current } = makeWidget();
	widget.startFanout(PROPOSERS);
	assert.equal(state.mounts, 1, "fan-out mounts the widget");
	assert.ok(current() instanceof MoaProgressTableComponent, "fan-out renders the agent table");

	widget.switchToSynthesizing(SYNTHESIZER, "synthesizing plan");
	assert.equal(state.mounts, 1, "synthesis reuses the mounted table rather than remounting");

	widget.stopWidget();
	assert.equal(state.disposed, 1, "stopping disposes the table component, clearing its ticker");
}

// ── table structure ───────────────────────────────────────────────────────
{
	const { widget, current } = makeWidget();
	widget.startFanout(PROPOSERS);
	widget.updateUsage(0, 42_000, 7, 3, 0.123);
	widget.updateActivity(0, 'grep  "handleRequest"');
	widget.updateOutput(0, 1200, 0);
	widget.update(1, "error", "spawn failed");

	// Wide enough for the whole model ref: below this a long label gives way to the status text.
	const lines = current().render(120).map(strip);
	assert.ok(lines.every((line) => line.startsWith("▌")), "the table is a rail panel: the rail runs down every row");
	assert.ok(blank(lines[0]) && blank(lines.at(-1)), "the rail runs through a blank row above the title and below the last line");
	assert.match(lines[TITLE_ROW], /^▌ MOA FUSION · VOICE-TRANSCRIBE-PLAN\s*$/, "the title is uppercase and carries the plan name");
	assert.ok(blank(lines[TITLE_ROW + 1]), "a blank row sits under the title");
	assert.match(lines[FIRST_BODY_ROW], /MODEL.*CTX.*MONITOR.*ACTIVITY.*TURNS.*TOOLS.*COST.*TIME/);
	assert.match(lines[FIRST_BODY_ROW + 1], /^▌ PLAN\s*$/, "the first phase group carries an UPPERCASE heading");
	assert.match(lines.at(-2), /esc cancel · f2 toggle preview · f3 observe\s*$/, "the shortcuts sit at the right of the action bar");
	assert.match(lines.at(-2), /^▌ total cost /, "with the totals at its left");
	assert.match(lines.at(-3), /^▌ ─+\s*$/, "a single-line rule separates the footer");

	const working = lines.find((l) => l.includes("anthropic/claude-opus-4"));
	assert.match(working, /21\.0%/, "context percentage is right-aligned to one decimal");
	assert.match(working, /[⢀⣀⣠⣤⣴⣶⣾⣿]{8}/, "eight monitor cells");
	assert.match(working, /7 {6}3 {3}\$0\.123 {3}0:00 {2}$/, "turns, tool calls, cost, and elapsed are right-justified against the table edge");
	assert.match(working, /exploring/, "the activity status remains visible when the stats block narrows the column");

	const sub = lines.find((l) => l.includes("↳ grep"));
	assert.ok(sub, "live tool activity renders beneath the working row");

	const failed = lines.find((l) => l.includes("openai/gpt-5"));
	assert.match(failed, /✗ openai\/gpt-5/);
	assert.match(failed, /spawn fail/, "error details remain visible when the stats block narrows the column");
	assert.ok(!lines.some((l) => l.includes("↳ ") && l.includes("gpt-5")), "settled rows drop their activity sub-row");
	widget.stopWidget();
}

// ── activity highlighting: dim arrow, bold link-coloured name, accent argument ──
{
	const { ctx, current } = fakeCtx("tui", CODED_THEME);
	const widget = new MoaProgressWidget(ctx, () => CONTEXT_WINDOW, {}, PLAN_NAME);
	widget.startFanout(PROPOSERS);
	widget.queueRoleRow("Synthesize", SYNTHESIZER);
	widget.updateActivity(0, "read  src/a/very/long/path/to/some/file.ts");
	widget.updateActivity(1, 'grep  "handleRequest"');
	widget.switchToSynthesizing(SYNTHESIZER, "synthesizing");
	widget.updateRoleActivity("Synthesize", "bash  npm test");

	const lines = current().render(140);
	const cases = [
		["read  src/a/very/long/path/to/some/file.ts", "read", "src/a/very/long/path/to/some/file.ts"],
		['grep  "handleRequest"', "grep", '"handleRequest"'],
		["bash  npm test", "bash", "npm test"],
	];
	for (const [original, tool, arg] of cases) {
		const line = lines.find((l) => strip(l).includes(`↳ ${original}`));
		assert.ok(line, `activity line for ${JSON.stringify(original)} renders`);
		const arrow = runs(line).find((run) => run.text === "↳ ");
		assert.ok(arrow, "the gutter arrow is its own segment");
		assert.equal(arrow.fg, CODE.dim, "and it is dim");
		const name = runs(line).find((run) => run.text === tool);
		assert.ok(name?.bold && name.fg === CODE.mdLink, "the tool name is bold, in pi's link colour as persona-audit draws it");
		const argument = runs(line).find((run) => run.text.startsWith(arg));
		assert.ok(argument, "the argument is its own segment");
		assert.equal(argument.fg, CODE.accent, "the argument is accent-colored");
		assert.equal(argument.text.trimEnd(), arg, `the argument is ${JSON.stringify(arg)} exactly`);
		assert.equal(strip(line).includes(`↳ ${original}`), true, "stripped text preserves the original activity exactly, including repeated spaces");
	}
	widget.stopWidget();
}

// ── activity highlighting stays aligned and truncates safely across widths ──
{
	const { ctx, current } = fakeCtx("tui", CODED_THEME);
	const widget = new MoaProgressWidget(ctx, () => CONTEXT_WINDOW, {}, PLAN_NAME);
	widget.startFanout(PROPOSERS);
	widget.updateActivity(0, "read  src/a/very/long/path/to/some/file.ts");
	widget.updateActivity(1, 'grep  "handleRequest"');
	const component = current();
	for (let width = 20; width <= 140; width++) {
		const rendered = component.render(width);
		const widths = new Set(rendered.map(visibleWidth));
		assert.equal(widths.size, 1, `ragged right edge at width ${width}`);
		assert.ok([...widths][0] <= width, `line overflows at width ${width}`);
	}
	widget.stopWidget();
}

// ── the title bar carries the summarized plan name, until it cannot ───────
{
	const { widget, current } = makeWidget();
	widget.startFanout(PROPOSERS);
	const component = current();

	assert.match(strip(component.render(100)[TITLE_ROW]), /^▌ MOA FUSION · VOICE-TRANSCRIBE-PLAN\s*$/, "the plan name follows the title");

	// Too narrow for both: the name goes, since a cut-off slug names a different plan.
	const narrow = strip(component.render(30)[TITLE_ROW]);
	assert.ok(!narrow.toLowerCase().includes(PLAN_NAME), "a narrow title drops the name instead of truncating it");
	assert.match(narrow, /^▌ MOA FUSION\s*$/, "and keeps the title");
	widget.stopWidget();
}

// ── an unnamed run keeps the bare title bar ────────────────────────────
{
	const { ctx, current } = fakeCtx();
	const widget = new MoaProgressWidget(ctx, () => CONTEXT_WINDOW);
	widget.startFanout(PROPOSERS);
	assert.match(strip(current().render(100)[TITLE_ROW]), /^▌ MOA FUSION\s*$/);
	widget.stopWidget();
}

// ── opinion flow can override display labels without changing phases ──────
{
	const { ctx, current } = fakeCtx();
	const widget = new MoaProgressWidget(ctx, () => CONTEXT_WINDOW, {
		title: "MoA Opinion",
		phaseLabels: { Plan: "Opinion" },
		fanoutWorkingText: "analyzing & answering",
	});
	widget.setPhaseModels({ Plan: PROPOSERS });
	widget.startFanout(PROPOSERS);
	const lines = current().render(140).map(strip);
	assert.match(lines[TITLE_ROW], /^▌ MOA OPINION\s*$/);
	assert.notEqual(headingIndex(lines, "OPINION"), -1, "the phase heading uses the display label");
	assert.equal(headingIndex(lines, "PLAN"), -1, "and never the internal phase name");
	assert.ok(lines.some((line) => line.includes("analyzing & answering")));
	assert.match(lines[FIRST_BODY_ROW], /◐ Opinion\s/, "the phase band uses the display label");
	widget.stopWidget();
}

// ── preview formatting follows the tail and is bottom-aligned ────────────
{
	assert.deepEqual(
		formatAgentPreview([], assistantMessage("latest words"), 80, 4),
		["", "", "latest words", "(generating…)"],
		"short streaming output is padded above and ends with its generation marker",
	);
	const waiting = formatAgentPreview([], undefined, 80, 4);
	assert.equal(waiting.at(-1), "_(waiting for first response…)_", "empty output carries the waiting placeholder");
	assert.equal(waiting.filter(Boolean).length, 1, "the waiting placeholder is bottom-aligned");

	const tailed = formatAgentPreview(
		[assistantMessage("old output"), assistantMessage("new output with \x1b[31mred\x1b[0m text")],
		undefined,
		18,
		2,
	);
	assert.ok(!tailed.join(" ").includes("\x1b"), "terminal escapes are stripped before wrapping");
	assert.match(tailed.join(" "), /red text/, "the newest wrapped content remains in the tail window");
	assert.ok(tailed.every((line) => visibleWidth(line) <= 18), "every preview line fits its width");
	assert.equal(visibleWidth(formatAgentPreview([assistantMessage("x".repeat(100))], undefined, 12, 1)[0]), 12, "long words are bounded");
}

// ── every rendered line fits its width, at any width ──────────────────────
{
	const { widget, current } = makeWidget();
	widget.startFanout(PROPOSERS);
	widget.updateActivity(0, "read  src/a/very/long/path/to/some/file.ts");
	widget.updateTranscript(0, [assistantMessage(`preview \x1b[31mred\x1b[0m ${"x".repeat(100)}`)]);
	const component = current();
	for (let width = 20; width <= 140; width++) {
		const rendered = component.render(width);
		const widths = new Set(rendered.map(visibleWidth));
		assert.equal(widths.size, 1, `ragged right edge at width ${width}`);
		assert.ok([...widths][0] <= width, `line overflows at width ${width}`);
		assert.ok(!rendered.join("\n").includes("\x1b[31m"), `raw transcript ANSI leaked at width ${width}`);
	}
	widget.stopWidget();
}

// ── working transcripts render four-line, bottom-pinned gutter blocks ────
{
	const { ctx, current } = fakeCtx("tui", CODED_THEME);
	const widget = new MoaProgressWidget(ctx, () => CONTEXT_WINDOW, {}, PLAN_NAME);
	widget.startFanout(PROPOSERS);
	widget.updateActivity(0, "read a.ts");
	widget.updateActivity(1, "read b.ts");
	widget.updateTranscript(0, [assistantMessage("first proposer newest")]);
	widget.updateTranscript(1, [assistantMessage("second proposer newest")]);
	const component = current();
	const rendered = component.render(80);
	const lines = rendered.map(strip);
	const first = lines.findIndex((line) => line.includes("anthropic/claude-opus-4"));
	const second = lines.findIndex((line) => line.includes("openai/gpt-5"));
	assert.equal(runOf(rendered[first], "exploring & planning").fg, CODE.muted, "a working row's status is the brighter grey (pi's muted)");
	assert.equal(runOf(rendered[first], "exploring & planning").bg, CODE.toolPendingBg, "on the working row's dim selection background");
	const firstActivity = lines.findIndex((line, index) => index > first && line.includes("↳ read a.ts"));
	assert.match(lines[firstActivity + 1], /│ /, "the preview follows activity without a blank separator");
	assert.ok(blank(lines[second - 1]), "the preview ends with a blank separator");
	const firstPreviewOutput = rendered.find((line) => strip(line).includes("│ first proposer newest"));
	assert.ok(firstPreviewOutput, "the first preview output renders");
	assert.equal(runOf(firstPreviewOutput, "│ ").fg, CODE.borderMuted, "the preview gutter is drawn in the border colour");
	assert.equal(runOf(firstPreviewOutput, "first proposer newest").fg, CODE.dim, "preview output uses the dim colour");
	const firstPreview = lines.slice(first + 1, second).filter((line) => line.includes("│ "));
	const secondPreview = lines.slice(second + 1).filter((line) => line.includes("│ "));
	assert.equal(firstPreview.length, 4, "the first working row receives four preview lines");
	assert.equal(secondPreview.length, 4, "the second working row receives four preview lines");
	assert.match(firstPreview.at(-1), /first proposer newest/, "newest first-agent output is bottom-pinned");
	assert.match(secondPreview.at(-1), /second proposer newest/, "newest second-agent output is bottom-pinned");
	assert.ok(firstPreview.slice(0, -1).every((line) => /^▌\s+│\s*$/.test(line)), "short previews are padded above");

	widget.updateTranscript(0, [assistantMessage(`preview ${"x".repeat(120)}`)]);
	const wideLines = component.render(100).map(strip);
	const wideHeader = wideLines.find((line) => line.includes("MODEL"));
	const widePreview = wideLines.find((line) => line.includes("│ preview"));
	assert.ok(wideHeader && widePreview, "the long preview and full-width header render");
	const statsStart = wideHeader.indexOf("TURNS");
	assert.ok(statsStart >= 0, "the wide table includes the right-aligned stats columns");
	assert.equal(widePreview.slice(statsStart).trim(), "", "live output stops before the stats columns");

	// The table may take 65% of the terminal. Its panel, header and footer cost seven rows, the two
	// agent rows and their heading three: 24 rows leave five for sub-rows, 19 rows leave two.
	component.tui.terminal.rows = 24;
	const short = component.render(80).map(strip);
	assert.equal(short.filter((line) => line.includes("↳ ")).length, 2, "activity survives before previews");
	assert.equal(short.filter((line) => line.includes("│ ")).length, 3, "preview lines degrade evenly on a short terminal");
	component.tui.terminal.rows = 19;
	const tighter = component.render(80).map(strip);
	assert.equal(tighter.filter((line) => line.includes("↳ ")).length, 2, "all activity survives when previews are dropped");
	assert.equal(tighter.filter((line) => line.includes("│ ")).length, 0, "previews drop after activity");

	component.tui.terminal.rows = 40;
	assert.equal(component.render(20).map(strip).filter((line) => line.includes("│ ")).length, 0, "narrow terminals suppress previews");

	const mutable = assistantMessage("before revision");
	widget.updateTranscript(0, [mutable]);
	assert.match(component.render(80).map(strip).join("\n"), /before revision/);
	mutable.content[0].text = "after revision";
	widget.updateTranscript(0, [mutable]);
	const revised = component.render(80).map(strip).join("\n");
	assert.match(revised, /after revision/, "a revision invalidates cached output even when a message mutates in place");
	assert.ok(!revised.includes("before revision"));

	widget.update(0, "done");
	assert.ok(!component.render(80).map(strip).some((line) => line.includes("first proposer newest")), "settled rows stay compact");
	widget.update(0, "working", "retrying");
	assert.equal(widget.progressRows()[0].transcript, undefined, "retrying clears the previous attempt transcript");
	assert.equal(widget.progressRows()[0].statusText, "retrying", "a working row renders its detail instead of the default working text");
	assert.equal(widget.progressRows()[1].statusText, "exploring & planning", "a working row without detail keeps the default working text");
	widget.update(0, "working");
	assert.equal(widget.progressRows()[0].statusText, "exploring & planning", "clearing the detail restores the default working text");
	widget.stopWidget();
}

// ── F2 toggles live transcript previews without touching activity rows ───
{
	const { ctx, current } = fakeCtx("tui", CODED_THEME);
	const widget = new MoaProgressWidget(ctx, () => CONTEXT_WINDOW, {}, PLAN_NAME);
	widget.startFanout(PROPOSERS);
	widget.updateActivity(0, "read a.ts");
	widget.updateActivity(1, "read b.ts");
	widget.updateTranscript(0, [assistantMessage("first proposer newest")]);
	widget.updateTranscript(1, [assistantMessage("second proposer newest")]);
	const component = current();

	assert.equal(widget.previewVisible, true, "previews render by default");
	const initial = component.render(80).map(strip);
	assert.equal(initial.filter((l) => l.includes("↳ read")).length, 2, "both activity rows render before any toggle");
	assert.ok(initial.some((l) => l.includes("│ ")), "preview rows render before any toggle");

	const afterFirstToggle = widget.togglePreview();
	assert.equal(afterFirstToggle, false, "togglePreview reports the new visibility");
	assert.equal(widget.previewVisible, false);
	const hidden = component.render(80).map(strip);
	assert.equal(hidden.filter((l) => l.includes("↳ read")).length, 2, "activity rows survive hiding previews");
	assert.ok(!hidden.some((l) => l.includes("│ ")), "preview rows are hidden after the first toggle");

	const afterSecondToggle = widget.togglePreview();
	assert.equal(afterSecondToggle, true, "a second toggle restores visibility");
	assert.equal(widget.previewVisible, true);
	const restored = component.render(80).map(strip);
	assert.equal(restored.filter((l) => l.includes("↳ read")).length, 2, "activity rows remain after restoring previews");
	assert.ok(restored.some((l) => l.includes("│ first proposer newest")), "the first preview is restored");
	assert.ok(restored.some((l) => l.includes("│ second proposer newest")), "the second preview is restored");
	widget.stopWidget();
}

// ── snapshots recorded while hidden render immediately after togglePreview ──
{
	const { ctx, current } = fakeCtx("tui", CODED_THEME);
	const widget = new MoaProgressWidget(ctx, () => CONTEXT_WINDOW, {}, PLAN_NAME);
	widget.startFanout(PROPOSERS);
	widget.updateActivity(0, "read a.ts");
	widget.updateActivity(1, "read b.ts");
	const component = current();

	assert.equal(widget.togglePreview(), false, "preview hidden");
	widget.updateTranscript(0, [assistantMessage("hidden-proposer-0")]);
	widget.updateTranscript(1, [assistantMessage("hidden-proposer-1")]);
	widget.switchToSynthesizing(SYNTHESIZER, "synthesizing");
	widget.updateRoleTranscript("Synthesize", [assistantMessage("hidden-synthesizer")]);

	const hidden = component.render(80).map(strip);
	assert.ok(!hidden.some((line) => line.includes("│ ")), "preview rows stay hidden");

	assert.equal(widget.togglePreview(), true, "preview restored");
	const restored = component.render(80).map(strip);
	assert.ok(restored.some((line) => line.includes("hidden-proposer-0")), "proposer 0 snapshot displays after re-show");
	assert.ok(restored.some((line) => line.includes("hidden-proposer-1")), "proposer 1 snapshot displays after re-show");
	assert.ok(restored.some((line) => line.includes("hidden-synthesizer")), "role snapshot displays after re-show");
	widget.stopWidget();
}

// ── agent rows reserve activity slots, which yield on short terminals ────
{
	const { widget, current } = makeWidget();
	widget.startFanout(PROPOSERS);
	const component = current();

	const initial = component.render(80).map(strip);
	const body = bodyRows(initial);
	assert.equal(body.filter(blank).length, PROPOSERS.length, "one reserved activity line below each active agent");
	assert.match(body[0], /^▌ PLAN\s*$/, "the body opens with the phase heading");
	assert.ok(!blank(body[1]), "the phase heading is followed by the first agent");
	assert.ok(blank(body[2]), "the first reserved slot separates the agents");
	assert.ok(blank(body.at(-1)), "the last slot reserves room for the final agent's activity");

	widget.updateActivity(0, "read  a.ts");
	widget.updateActivity(1, "read  b.ts");
	const roomy = component.render(80).map(strip);
	assert.equal(roomy.length, initial.length, "activity fills the reserved slots without expanding the table");
	assert.equal(bodyRows(roomy).filter(blank).length, 0, "every reserved slot is filled once agents report activity");
	assert.ok(roomy.some((l) => l.includes("↳ read  a.ts")));

	// The reduced budget leaves room for activity but not cosmetic placeholders: at 17 rows the
	// table may take 11, and its panel, header, footer, two agents and their heading take ten.
	component.tui.terminal.rows = 17;
	const tight = component.render(80).map(strip);
	assert.equal(bodyRows(tight).filter(blank).length, 0, "cosmetic padding yields first");
	assert.ok(tight.some((l) => l.includes("↳ read  a.ts")), "tool activity outranks padding");
	widget.stopWidget();
}

// ── short terminals drop sub-rows, never agent rows or the footer ─────────
{
	const { widget, current } = makeWidget();
	widget.startFanout(PROPOSERS);
	widget.updateActivity(0, "read  a.ts");
	widget.updateActivity(1, "read  b.ts");
	const component = current();

	assert.equal(component.render(80).filter((l) => strip(l).includes("↳")).length, 2);
	component.tui.terminal.rows = 12;
	const tight = component.render(80).map(strip);
	assert.equal(tight.filter((l) => l.includes("↳")).length, 0, "sub-rows yield first when space is tight");
	assert.ok(tight.some((l) => l.includes("anthropic/claude-opus-4")));
	assert.ok(tight.some((l) => l.includes("openai/gpt-5")));
	assert.ok(tight.some((l) => l.includes("esc cancel · f2 toggle preview · f3 observe")), "footer must survive");
	widget.stopWidget();
}

// ── fan-out → synthesis keeps one overlay and appends the synthesizer ─────
{
	const { widget, state, current } = makeWidget();
	widget.startFanout(PROPOSERS);
	const fanoutComponent = current();
	widget.updateOutput(0, 10_300, 0);
	widget.update(0, "done");
	widget.update(1, "done");

	widget.switchToSynthesizing(SYNTHESIZER, "adjudicating proposed plans");
	assert.equal(state.mounts, 1, "synthesis must reuse the fan-out table");
	assert.equal(current(), fanoutComponent);

	widget.updateRoleUsage("Synthesize", 10_000, 2, 1, 0.456);
	const lines = current().render(100).map(strip);
	// At 100 columns the label gives way to the status text: the proposer's ref is cut, not dropped.
	assert.ok(lines.some((l) => l.includes("✓ anthropic/claude")), "proposer rows are retained");
	assert.match(widget.progressRows()[0].statusText, /^done \(10\.3k tokens\)$/);
	const wideLines = current().render(140).map(strip);
	assert.ok(wideLines.some((l) => l.includes("✓ anthropic/claude-opus-4") && l.includes("done (10.3k tokens)")), "completed rows show their output-token count");
	assert.ok(lines.some((l) => l.includes("google/gemini-3-pro") && l.includes("adjudicati")), "the synthesizer status remains visible within the activity column");
	assert.notEqual(headingIndex(lines, "SYNTHESIZE"), -1, "the synthesis phase group carries its own heading");
	widget.stopWidget();
}

// ── a synthesis round after a user prompt remounts the table ─────────────
{
	const { widget, state, current } = makeWidget();
	widget.startFanout(PROPOSERS);
	widget.stopWidget();
	assert.equal(state.widget, undefined, "stopWidget removes the widget");
	assert.equal(state.disposed, 1, "removal disposes the component (clearing its timer)");

	widget.switchToSynthesizing(SYNTHESIZER, "synthesizing plan");
	assert.equal(state.mounts, 2, "a synthesis round after a prompt remounts");
	assert.ok(current().render(100).some((l) => strip(l).includes("google/gemini-3-pro")));

	widget.stopWidget();
	widget.stopWidget();
	assert.equal(state.widget, undefined, "stopWidget is idempotent");
	assert.equal(state.mounts, 2, "a redundant stop must not remount");
}

// ── the cancel/observe overlays never outlive the run they report on ──────
{
	const { widget, state, seen } = makeWidget();
	widget.startFanout(PROPOSERS);
	widget.stopWidget();
	assert.deepEqual(state.order, ["closeStacked", "widgetDisposed"]);

	widget.stopWidget();
	assert.equal(seen.closeStacked, 1, "a stop with no table up must not disturb other overlays");
}

// ── meters: freeze when settled, reset when exact usage supersedes ────────
{
	const { widget, current } = makeWidget();
	widget.startFanout(PROPOSERS);
	const component = current();
	const LEVELS = "⢀⣀⣠⣤⣴⣶⣾⣿";
	const meterOf = (lines, label) => strip(lines.find((l) => l.includes(label))).match(/[⢀⣀⣠⣤⣴⣶⣾⣿]{8}/)[0];

	let now = 1_000;
	for (let i = 0; i < 8; i++) {
		widget.updateOutput(0, i * 20, 0);
		widget.updateOutput(1, i * 20, 0);
		component.sampleMeters((now += 100));
	}
	const busy = meterOf(component.render(120), "anthropic/claude-opus-4");
	// Cells scroll in from the right, so the last cell is the most recent sample.
	const newest = (label) => LEVELS.indexOf(meterOf(component.render(120), label)[7]);
	const peak = newest("openai/gpt-5");
	assert.notEqual(busy, "⢀".repeat(8), "generation must move the meter off idle");

	widget.update(0, "done");
	for (let i = 0; i < 20; i++) component.sampleMeters((now += 100));
	assert.equal(meterOf(component.render(120), "anthropic/claude-opus-4"), busy, "settled rows keep their final trace");
	assert.ok(newest("openai/gpt-5") < peak, "a working row that stops generating decays");

	// An exact-usage correction jumps the cumulative total; the revision bump
	// must reset the tracker so the jump isn't metered as real generation.
	widget.updateOutput(1, 50_000, 1);
	component.sampleMeters((now += 100));
	assert.equal(newest("openai/gpt-5"), 0, "revision change must reset the rate tracker");
	widget.stopWidget();
}

// ── column layout shrinks agent and activity, in that order ──────────────
// The generated table's layout, which the widget also uses to wrap previews. Widths are the
// table's render width: its body is four columns narrower (the rail, the gap and the padding).
{
	const labels = ["anthropic/claude-opus-4-20250514"];
	const wide = tableLayout(labels, 124);
	assert.equal(wide.labelW, visibleWidth(labels[0]), "a wide table seats the whole model ref rather than capping it");
	assert.ok(wide.stats, "and keeps the elapsed/turns columns");
	assert.ok(wide.actW > 20, "the widened stats block still leaves a usable activity column");

	const narrow = tableLayout(labels, 64);
	assert.ok(!narrow.stats, "elapsed/turns drop out before the agent name is squeezed to a stub");
	assert.ok(narrow.labelW < wide.labelW, "agent column shrinks before activity is starved");
	assert.ok(narrow.actW >= 10);

	const tiny = tableLayout(labels, 32);
	assert.equal(tiny.actW, 0, "the activity column drops out entirely when there is no room");
	assert.ok(tiny.labelW >= 1);
}

// ── elapsed freezes on settle, and minutes never roll into an hours field ─
{
	assert.equal(formatElapsed(0), "0:00");
	assert.equal(formatElapsed(9_000), "0:09");
	assert.equal(formatElapsed(61_500), "1:01");
	assert.equal(formatElapsed(3_723_000), "62:03");

	const { widget } = makeWidget();
	widget.startFanout(PROPOSERS);
	widget.update(0, "done");
	const before = widget.progressRows();
	await new Promise((resolve) => setTimeout(resolve, 25));
	const after = widget.progressRows();
	assert.equal(after[0].elapsedMs, before[0].elapsedMs, "a settled agent freezes its elapsed reading");
	assert.ok(after[1].elapsedMs > before[1].elapsedMs, "a working agent keeps ticking");
	widget.stopWidget();
}

// ── total elapsed survives remounts and excludes waits for user input ─────
{
	const { widget, current } = makeWidget();
	widget.startFanout(PROPOSERS);
	await new Promise((resolve) => setTimeout(resolve, 25));
	const beforeWait = widget.totalElapsedMs();
	widget.stopWidget();
	await new Promise((resolve) => setTimeout(resolve, 25));
	assert.equal(widget.totalElapsedMs(), beforeWait, "an unmounted prompt does not count as run time");

	widget.switchToSynthesizing(SYNTHESIZER, "synthesizing plan");
	await new Promise((resolve) => setTimeout(resolve, 25));
	const afterSynthesis = widget.totalElapsedMs();
	assert.ok(afterSynthesis > beforeWait, "a later phase resumes the same cumulative clock");
	widget.settleRoleRow("Synthesize", "done");
	widget.switchToImplementing(IMPLEMENTER, "implementing plan");
	widget.settleRoleRow("Implement", "done");
	widget.switchToVerifying(VERIFIER, "verifying implementation");
	widget.settleRoleRow("Verify", "done");
	widget.switchToImplementing(IMPLEMENTER, "addressing verifier findings");
	assert.ok(widget.totalElapsedMs() >= afterSynthesis, "Verify → Implement does not reset the total");

	const footer = current().render(100).map(strip).at(-2);
	assert.match(footer, /total cost \$[\d.]+\*? · total 0:00/, "the footer renders cumulative active time");
	widget.stopWidget();
}

// ── resumed implementation-only tables start a fresh run clock ───────────
{
	const { widget } = makeWidget();
	widget.switchToImplementing(IMPLEMENTER, "implementing saved plan");
	const started = widget.totalElapsedMs();
	await new Promise((resolve) => setTimeout(resolve, 25));
	assert.ok(widget.totalElapsedMs() > started, "a run reconstructed without fan-out still advances its total");
	widget.stopWidget();
}

// ── phase band: the active header is ink on accent; its model row keeps its colours ─
{
	const { ctx, current } = fakeCtx("tui", CODED_THEME);
	const widget = new MoaProgressWidget(ctx, () => CONTEXT_WINDOW);
	widget.setPhaseModels({ Plan: PROPOSERS, Synthesize: SYNTHESIZER, Implement: IMPLEMENTER, Verify: VERIFIER });
	widget.startFanout(PROPOSERS, ["high", "low"]);
	widget.queueRoleRow("Synthesize", SYNTHESIZER, "medium");
	widget.queueRoleRow("Implement", IMPLEMENTER, "xhigh");
	widget.queueRoleRow("Verify", VERIFIER);

	const lines = current().render(100);
	const names = strip(lines[FIRST_BODY_ROW]);
	const models = strip(lines[FIRST_BODY_ROW + 1]);
	assert.match(names, /Plan.*Synthesize.*Implement.*Verify/, "the band names every phase in order");
	assert.match(models, /2 proposers.*gemini-3-pro.*claude-opus-4.*gpt-5/, "under each phase its model without the provider; proposers that do not fit are counted");
	const rule = strip(lines[FIRST_BODY_ROW + 2]);
	assert.match(rule, /^▌ [─━]{96}\s*$/, "the band closes with a rule");
	// Plan is active and owns the first of four 23-column cards: the comet runs along that card's stretch of the rule only.
	assert.match(rule.slice(2, 25), /━/, "a comet runs along the active phase's part of the rule");
	assert.doesNotMatch(rule.slice(25), /━/, "the rest of the rule stays plain");
	assert.equal(visibleWidth(lines[FIRST_BODY_ROW]), 100, "the band fills the row exactly");

	// Fan-out makes Plan active: the first row stays a solid accent chip in ink. The model row
	// returns to the normal button background, with an accent left rail and thinking-level colours.
	const plan = runOf(lines[FIRST_BODY_ROW], "Plan");
	assert.ok(plan.reverse && plan.bold && plan.fg === CODE.accent, "the active phase is a solid accent chip in ink");
	assert.match(plan.text, /^ [◐◓◑◒] Plan/, "with its spinner while work is in flight");
	const planModel = runOf(lines[FIRST_BODY_ROW + 1], "2 proposers");
	assert.ok(!planModel.reverse && planModel.fg === CODE.dim && planModel.bg === CODE.selectedBg, "the model row uses dim text on the normal chip background");
	const initialSwatches = runs(lines[FIRST_BODY_ROW + 1]).filter((run) => run.text === "■");
	assert.deepEqual(initialSwatches.map((run) => run.fg), [THINKING_HUE.high, THINKING_HUE.low, THINKING_HUE.medium, THINKING_HUE.xhigh, CODE.accent], "active and inactive phase swatches retain their thinking-level colours");
	assert.ok(initialSwatches.every((run) => !run.reverse && run.bg === CODE.selectedBg), "swatches stay on the normal chip background");
	const initialRail = runs(lines[FIRST_BODY_ROW + 1]).find((run) => run.text === "▌" && run.fg === CODE.accent);
	assert.ok(initialRail && initialRail.bg === CODE.selectedBg, "the active model row has a left accent rail on the normal background");
	assert.ok(!lines[FIRST_BODY_ROW + 1].includes("▐"), "the active model row has no right rail");
	for (const phase of ["Synthesize", "Implement", "Verify"]) {
		const chip = runOf(lines[FIRST_BODY_ROW], phase);
		assert.ok(!chip.reverse && chip.bg === CODE.selectedBg, `${phase} sits on the inactive chip background`);
		assert.equal(chip.fg, CODE.dim, `${phase} is pending, so its name is dim`);
	}
	assert.match(names, /○ Synthesize.*○ Implement.*○ Verify/, "pending phases are marked ○");
	assert.ok(!lines.some((line) => line.includes("\x1b[38;2;")), "nothing shimmers: every colour is a theme token, none a per-character sweep");

	// Each row of a phase has a swatch in the colour its meter is drawn in, so the Plan chip
	// shows every proposer's thinking level; a role with no known level is accent.
	widget.setActivePhase("Implement");
	const moved = current().render(100);
	assert.ok(runOf(moved[FIRST_BODY_ROW], "Implement").reverse, "the chip follows the active phase");
	assert.ok(!runOf(moved[FIRST_BODY_ROW], "Plan").reverse, "and leaves the phase it was on");
	const swatches = runs(moved[FIRST_BODY_ROW + 1]).filter((run) => run.text === "■");
	assert.deepEqual(
		swatches.map((run) => run.fg),
		[THINKING_HUE.high, THINKING_HUE.low, THINKING_HUE.medium, THINKING_HUE.xhigh, CODE.accent],
		"one swatch per proposer in its own level's colour, then each role's; active phases preserve those colours and unknown levels use accent",
	);
	const activeModel = runOf(moved[FIRST_BODY_ROW + 1], "claude-opus-4");
	assert.ok(!activeModel.reverse && activeModel.fg === CODE.dim && activeModel.bg === CODE.selectedBg, "the active model name stays dim on the normal background");
	const activeRail = runs(moved[FIRST_BODY_ROW + 1]).find((run) => run.text === "▌" && run.fg === CODE.accent);
	assert.ok(activeRail && activeRail.bg === CODE.selectedBg, "the active phase rail moves with the highlight");
	assert.ok(!moved[FIRST_BODY_ROW + 1].includes("▐"), "no right rail is added");

	// Settled phases are marked by how their rows ended; with nothing in flight the active chip
	// keeps its place with a dot instead of the spinner.
	widget.update(0, "done");
	widget.update(1, "error", "spawn failed");
	widget.switchToSynthesizing(SYNTHESIZER, "synthesizing", "medium");
	widget.settleRoleRow("Synthesize", "done");
	widget.switchToImplementing(IMPLEMENTER, "implementing", "xhigh");
	assert.match(strip(current().render(100)[FIRST_BODY_ROW]), /✗ Plan.*✓ Synthesize.*[◐◓◑◒] Implement.*○ Verify/, "a phase with a failed row is ✗, a finished one ✓, later ones ○");
	widget.settleRoleRow("Implement", "done");
	assert.match(strip(current().render(100)[FIRST_BODY_ROW]), / ● Implement/, "nothing working: the active chip shows a dot");
	widget.stopWidget();
}

// ── phase band: a terminal that reports no colours still shows the active chip ─
{
	// pi's theme on such a terminal paints every token as the terminal default, so the chips have
	// no background. The active chip is drawn in ink, which is reverse video and needs no colour.
	const { ctx, current } = fakeCtx("tui", PLAIN_THEME);
	const widget = new MoaProgressWidget(ctx, () => CONTEXT_WINDOW);
	widget.setPhaseModels({ Plan: PROPOSERS, Synthesize: SYNTHESIZER, Implement: IMPLEMENTER, Verify: VERIFIER });
	widget.startFanout(PROPOSERS);
	widget.setActivePhase("Synthesize");

	const lines = current().render(100);
	const synthesize = runOf(lines[FIRST_BODY_ROW], "Synthesize");
	assert.ok(synthesize.reverse && synthesize.bold, "the active phase stands out in reverse video");
	assert.ok(!runOf(lines[FIRST_BODY_ROW], "Plan").reverse, "the others do not");
	widget.stopWidget();
}

// ── phase band: suppressed for narrow columns or unknown models ───────────
{
	const { ctx, current } = fakeCtx();
	const widget = new MoaProgressWidget(ctx, () => CONTEXT_WINDOW);
	widget.setPhaseModels({ Plan: PROPOSERS, Synthesize: SYNTHESIZER, Implement: IMPLEMENTER, Verify: VERIFIER });
	widget.startFanout(PROPOSERS);
	widget.queueRoleRow("Synthesize", SYNTHESIZER);
	widget.queueRoleRow("Implement", IMPLEMENTER);
	widget.queueRoleRow("Verify", VERIFIER);

	// A 40-column terminal gives each band column only 8 visible columns,
	// under the 12-column floor.
	const narrow = current().render(40).map(strip);
	assert.match(narrow[FIRST_BODY_ROW], /MODEL/, "below the width floor the band yields and the header moves up");
	assert.ok(!narrow.some((l) => l.includes("Synthesize") && l.includes("Verify")), "no band row is drawn");

	// No models seeded: the band has nothing to name, so it stays hidden.
	const bare = fakeCtx();
	const unnamed = new MoaProgressWidget(bare.ctx, () => CONTEXT_WINDOW);
	unnamed.startFanout(PROPOSERS);
	const bareLines = bare.current().render(100).map(strip);
	assert.match(bareLines[FIRST_BODY_ROW], /MODEL/, "with no phase models the band is suppressed");
	widget.stopWidget();
	unnamed.stopWidget();
}

// ── phase band: the Plan cell joins proposer names, falling back to a count ─
{
	const MANY = Array.from({ length: 5 }, () => ({ provider: "anthropic", id: "claude-opus-4" }));
	const { ctx, current } = fakeCtx();
	const widget = new MoaProgressWidget(ctx, () => CONTEXT_WINDOW);
	widget.setPhaseModels({ Plan: MANY, Synthesize: SYNTHESIZER, Implement: IMPLEMENTER, Verify: VERIFIER });
	widget.startFanout(PROPOSERS);
	widget.queueRoleRow("Synthesize", SYNTHESIZER);
	widget.queueRoleRow("Implement", IMPLEMENTER);
	widget.queueRoleRow("Verify", VERIFIER);

	const modelRow = strip(current().render(100)[FIRST_BODY_ROW + 1]);
	assert.match(modelRow, /5 proposers/, "over-crowded proposer names collapse to a count");

	// Names that fit the chip are listed instead.
	widget.setPhaseModels({ Plan: PROPOSERS, Synthesize: SYNTHESIZER, Implement: IMPLEMENTER, Verify: VERIFIER });
	assert.match(strip(current().render(140)[FIRST_BODY_ROW + 1]), /■■ claude-opus-4 · gpt-5 /, "proposers that fit are named, joined with ·");
	widget.stopWidget();
}

// ── concurrency-limited fan-out queues unassigned proposer slots ──────────
{
	const { widget, current } = makeWidget();
	widget.startFanout(PROPOSERS, [], 1);

	let lines = current().render(120).map(strip);
	const first = lines.find((line) => line.includes("anthropic/claude-opus-4"));
	const second = lines.find((line) => line.includes("openai/gpt-5"));
	assert.ok(first?.includes("exploring"), "the first slot starts working");
	assert.ok(!first?.includes("○"), "the working slot has a spinner");
	assert.ok(second?.includes("○"), "the unassigned slot has the queued icon");
	assert.ok(second?.includes("queued"), "the unassigned slot is queued");

	widget.update(1, "working");
	lines = current().render(120).map(strip);
	const promoted = lines.find((line) => line.includes("openai/gpt-5"));
	assert.ok(promoted?.includes("exploring"), "a pool-start transition promotes the queued slot");
	assert.ok(!promoted?.includes("○"), "a promoted slot no longer renders as queued");
	widget.stopWidget();
}

// ── phase grouping: queued rows render dim under their own headings ───────
{
	const { widget, current } = makeWidget();
	widget.setPhaseModels({ Plan: PROPOSERS, Synthesize: SYNTHESIZER, Implement: IMPLEMENTER, Verify: VERIFIER });
	widget.startFanout(PROPOSERS);
	widget.queueRoleRow("Synthesize", SYNTHESIZER);
	widget.queueRoleRow("Implement", IMPLEMENTER);
	widget.queueRoleRow("Verify", VERIFIER);

	const lines = current().render(100).map(strip);
	const heading = (name) => headingIndex(lines, name);
	assert.ok(heading("PLAN") !== -1 && heading("PLAN") < heading("SYNTHESIZE"), "headings render in phase order");
	assert.ok(heading("SYNTHESIZE") < heading("IMPLEMENT"), "headings render in phase order");
	assert.ok(heading("IMPLEMENT") < heading("VERIFY"), "headings render in phase order");
	assert.ok(blank(lines[heading("SYNTHESIZE") - 1]), "a blank row separates phase groups");

	const queuedSynth = lines.find((l) => l.includes("google/gemini-3-pro"));
	assert.ok(queuedSynth, "the queued synthesizer row renders before it starts");
	assert.match(queuedSynth, /○/);
	assert.match(queuedSynth, /queued/);
	assert.ok(!queuedSynth.includes("◐") && !queuedSynth.includes("◓"), "queued rows carry no spinner");
	widget.stopWidget();
}

// ── phase switching: each role row lands under the correct heading ────────
{
	const { widget, current } = makeWidget();
	widget.setPhaseModels({ Plan: PROPOSERS, Synthesize: SYNTHESIZER, Implement: IMPLEMENTER, Verify: VERIFIER });
	widget.startFanout(PROPOSERS);
	widget.queueRoleRow("Synthesize", SYNTHESIZER);
	widget.queueRoleRow("Implement", IMPLEMENTER);
	widget.queueRoleRow("Verify", VERIFIER);
	widget.update(0, "done");
	widget.update(1, "done");

	widget.switchToSynthesizing(SYNTHESIZER, "adjudicating proposed plans");
	widget.switchToImplementing(IMPLEMENTER, "implementing plan");
	widget.switchToVerifying(VERIFIER, "verifying implementation");

	// Wide enough that the status column shows each role's full status text.
	const lines = current().render(140).map(strip);
	const indexOf = (text) => {
		const index = lines.findIndex((l) => l.includes(text));
		assert.notEqual(index, -1, `expected a rendered line containing ${JSON.stringify(text)}`);
		return index;
	};
	const heading = (name) => {
		const index = headingIndex(lines, name);
		assert.notEqual(index, -1, `expected the ${name} heading`);
		return index;
	};
	assert.ok(heading("PLAN") < indexOf("✓ anthropic/claude-opus-4"), "the proposer sits under Plan");
	assert.ok(heading("SYNTHESIZE") < indexOf("adjudicating proposed plans"), "the synthesizer sits under Synthesize");
	assert.ok(heading("IMPLEMENT") < indexOf("implementing plan"), "the implementer sits under Implement");
	assert.ok(heading("VERIFY") < indexOf("verifying implementation"), "the verifier sits under Verify");
	assert.ok(
		indexOf("✓ anthropic/claude-opus-4") < heading("SYNTHESIZE") &&
		indexOf("adjudicating proposed plans") < heading("IMPLEMENT") &&
		indexOf("implementing plan") < heading("VERIFY"),
		"phase groups render in Plan → Synthesize → Implement → Verify order",
	);
	assert.equal(lines[indexOf("implementing plan")].includes("✓"), false, "the working implementer row spins rather than ticks");
	assert.ok(widget.progressRows().every((row) => !/[.…]$/.test(row.statusText)), "status labels do not end with ellipses");

	// Settling a role row freezes it with a tick under its own heading. The
	// verifier shares a model ref with a proposer, so look below the heading.
	widget.updateRoleOutput("Verify", 10_300, 0);
	widget.settleRoleRow("Verify", "done");
	const settled = current().render(140).map(strip);
	const verifyRow = settled[headingIndex(settled, "VERIFY") + 1];
	assert.match(verifyRow, /✓ openai\/gpt-5/, "the settled verifier row shows a tick");
	assert.match(verifyRow, /done \(10\.3k tokens\)/);
	widget.stopWidget();
}

// ── role rows: working keeps the clock, settled restarts and clears ───────
{
	const { widget } = makeWidget();
	widget.startFanout(PROPOSERS);
	widget.switchToSynthesizing(SYNTHESIZER, "first pass");
	widget.updateRoleUsage("Synthesize", 1_000, 3, 2, 0.1);
	const rowOf = () => widget.progressRows().find((r) => r.phase === "Synthesize");

	const first = rowOf();
	await new Promise((resolve) => setTimeout(resolve, 25));
	widget.switchToSynthesizing(SYNTHESIZER, "second pass");
	const second = rowOf();
	assert.equal(second.contextTokens, 1_000, "working → working keeps telemetry");
	assert.equal(second.turns, 3, "working → working keeps turn telemetry");
	assert.ok(second.elapsedMs > first.elapsedMs, "working → working keeps the clock running");

	widget.settleRoleRow("Synthesize", "done");
	await new Promise((resolve) => setTimeout(resolve, 25));
	widget.switchToSynthesizing(SYNTHESIZER, "third pass");
	const third = rowOf();
	assert.equal(third.contextTokens, undefined, "settled → working clears context telemetry");
	assert.equal(third.turns, 0, "settled → working clears turn telemetry");
	assert.ok(third.elapsedMs < 60, "settled → working restarts the clock");
	widget.stopWidget();
}

// ── MONITOR meter: each row is tinted by its thinking level's native hue ──
{
	const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
	const refs = LEVELS.map((lvl, i) => ({ provider: "p", id: `slot${i}-${lvl}` }));
	const { ctx, current } = fakeCtx("tui", CODED_THEME);
	const widget = new MoaProgressWidget(ctx, () => CONTEXT_WINDOW);
	widget.startFanout(refs, LEVELS);
	const component = current();
	driveMeters(widget, component, refs.length);

	const lines = component.render(120);
	for (let i = 0; i < LEVELS.length; i++) {
		const lvl = LEVELS[i];
		const line = lines.find((l) => strip(l).includes(`slot${i}-${lvl}`));
		assert.ok(line, `the ${lvl} row renders`);
		const codes = meterHueCodes(line);
		assert.ok(codes.includes(THINKING_HUE[lvl]), `the ${lvl} meter uses its native ${THINKING_HUE[lvl]} hue`);
		assert.ok(!codes.includes(31), `the ${lvl} meter never falls back to accent`);
	}
	widget.stopWidget();
}

// ── MONITOR meter: an unknown thinking level falls back to accent ─────────
{
	const { ctx, current } = fakeCtx("tui", CODED_THEME);
	const widget = new MoaProgressWidget(ctx, () => CONTEXT_WINDOW);
	widget.startFanout([{ provider: "p", id: "unknown-level" }]); // no thinking supplied
	const component = current();
	driveMeters(widget, component, 1);

	const line = component.render(120).find((l) => strip(l).includes("unknown-level"));
	const codes = meterHueCodes(line);
	assert.ok(codes.includes(31), "an unknown level paints the meter with accent (31)");
	assert.ok(!codes.some((code) => code >= 90 && code <= 96), "and never with a thinking hue");
	widget.stopWidget();
}

// ── MONITOR meter: the same model in two slots keeps distinct hues ────────
{
	const SAME = { provider: "anthropic", id: "claude-opus-4" };
	const { ctx, current } = fakeCtx("tui", CODED_THEME);
	const widget = new MoaProgressWidget(ctx, () => CONTEXT_WINDOW);
	widget.startFanout([SAME, SAME], ["low", "max"]);
	const component = current();
	driveMeters(widget, component, 2);

	const meterLines = component.render(120)
		.filter((l) => strip(l).includes("claude-opus-4") && [...strip(l)].some((ch) => BRAILLE_ANY.includes(ch)));
	assert.equal(meterLines.length, 2, "both same-model rows render a meter");
	assert.ok(meterHueCodes(meterLines[0]).includes(92), "the first slot keeps its low hue");
	assert.ok(meterHueCodes(meterLines[1]).includes(96), "the second slot keeps its max hue — proving the level is stored per row, not per model");
	widget.stopWidget();
}

// ── MONITOR meter: a settled row keeps its hue under trace dimming ────────
{
	const refs = [{ provider: "p", id: "settle-high" }, { provider: "p", id: "still-low" }];
	const { ctx, current } = fakeCtx("tui", CODED_THEME);
	const widget = new MoaProgressWidget(ctx, () => CONTEXT_WINDOW);
	widget.startFanout(refs, ["high", "low"]);
	const component = current();
	driveMeters(widget, component, 2);
	widget.update(0, "done");
	for (let sample = 0, now = 3_000; sample < 4; sample++) component.sampleMeters((now += 100));

	const line = component.render(120).find((l) => strip(l).includes("settle-high"));
	assert.ok(meterHueCodes(line).includes(94), "a settled row keeps its thinking hue on its frozen trace");
	// The settled trace is dimmed: its coloured cells carry SGR 2 as well as the hue, so the
	// dimming sits on top of the hue rather than replacing it.
	assert.ok(
		runs(line).some((run) => run.dim && run.fg === THINKING_HUE.high && /[\u2840-\u28ff]/.test(run.text)),
		"settled meter cells stay dimmed under their hue",
	);
	widget.stopWidget();
}

// ── MONITOR meter: idle cells stay dim even under a thinking hue ──────────
{
	const { ctx, current } = fakeCtx("tui", CODED_THEME);
	const widget = new MoaProgressWidget(ctx, () => CONTEXT_WINDOW);
	widget.startFanout([{ provider: "p", id: "high-row" }], ["high"]);
	const component = current();
	// One idle baseline sample then seven generating samples leaves the leading
	// meter cell idle while the rest take the hue.
	driveMeters(widget, component, 1);

	const line = component.render(120).find((l) => strip(l).includes("high-row"));
	const codes = meterHueCodes(line);
	assert.ok(codes.includes(94), "generating cells take the high hue");
	assert.ok(codes.includes(CODE.dim), "the leading idle cell is rendered dim, not tinted");
	// The idle glyph (⢀, U+2880) is painted in pi's dim; the hue never paints it.
	const idleRuns = runs(line).filter((run) => run.text.includes("\u2880"));
	assert.ok(idleRuns.length > 0 && idleRuns.every((run) => run.fg === CODE.dim), "an idle MONITOR cell stays dim under a hued row");
	assert.ok(!idleRuns.some((run) => run.fg === THINKING_HUE.high), "the thinking hue is never applied to an idle cell");
	widget.stopWidget();
}

// ── MONITOR meter: the thinking level is stored per row across the lifecycle ─
{
	const { widget } = makeWidget();
	widget.startFanout(PROPOSERS, ["low", "high"]);
	const planLevels = () => widget.progressRows().filter((r) => r.phase === "Plan").map((r) => r.thinking);
	assert.deepEqual(planLevels(), ["low", "high"], "proposer levels are stored per slot");

	const synthLevel = () => widget.progressRows().find((r) => r.phase === "Synthesize").thinking;
	widget.queueRoleRow("Synthesize", SYNTHESIZER, "medium");
	assert.equal(synthLevel(), "medium", "a queued row stores its level before activation");

	widget.switchToSynthesizing(SYNTHESIZER, "first", "max");
	assert.equal(synthLevel(), "max", "activation stores the supplied level");
	widget.settleRoleRow("Synthesize", "done");
	assert.equal(synthLevel(), "max", "settling preserves the hue metadata");

	widget.switchToSynthesizing(SYNTHESIZER, "second", "low");
	assert.equal(synthLevel(), "low", "a known → known re-activation swaps to the new level");
	widget.switchToSynthesizing(SYNTHESIZER, "third");
	assert.equal(synthLevel(), undefined, "a known → unknown re-activation clears the stale hue to the accent fallback");
	widget.stopWidget();
}

// ── replaceProposerModel: points a settled row at a new model, clears it ──
{
	const { ctx, state, current } = fakeCtx("tui", CODED_THEME);
	const seen = { closeStacked: 0 };
	const widget = new MoaProgressWidget(ctx, () => CONTEXT_WINDOW, {
		closeStacked: () => {
			seen.closeStacked++;
			state.order.push("closeStacked");
		},
	}, PLAN_NAME);
	widget.startFanout(PROPOSERS, ["high", "low"]);
	const component = current();

	// Give slot 1 real readings, then cancel it and stop the widget, the way the
	// replacement prompt does before it opens the select/picker.
	widget.updateUsage(1, 42_000, 5, 2, 0.456);
	widget.updateActivity(1, "read 1.ts");
	widget.updateTranscript(1, [assistantMessage("canceled attempt output")]);
	widget.update(1, "done");
	widget.update(1, "cancelled");
	widget.stopWidget();
	assert.equal(state.widget, undefined, "stopWidget removes the table before the prompt");

	const NEW = { provider: "google", id: "gemini-3-pro" };
	widget.replaceProposerModel(1, NEW, "high");

	// The status row is fully reset onto the replacement: new model/level,
	// freshly queued, every abandoned reading cleared, clock left unstamped.
	const raw = widget.getStatus(1);
	assert.equal(raw.ref, NEW, "the row points at the replacement model");
	assert.equal(raw.thinking, "high", "and its new thinking level");
	assert.equal(raw.state, "queued", "and reads freshly queued");
	assert.equal(raw.contextTokens, undefined, "context telemetry is cleared");
	assert.equal(raw.turns, undefined, "turn telemetry is cleared");
	assert.equal(raw.toolCalls, undefined, "tool-call telemetry is cleared");
	assert.equal(raw.costUsd, undefined, "cost telemetry is cleared");
	assert.equal(raw.outputTokens, undefined, "output telemetry is cleared");
	assert.equal(raw.activity, undefined, "activity is cleared");
	assert.deepEqual(raw.activityHistory, [], "activity history is cleared to an empty array");
	assert.equal(raw.transcript, undefined, "the aborted transcript is cleared");
	assert.equal(raw.startedAt, undefined, "the elapsed clock is left unstamped");
	assert.equal(state.mounts, 2, "replaceProposerModel remounts the table after stopWidget");

	const row = widget.progressRows()[1];
	assert.equal(row.label, "google/gemini-3-pro", "the rendered row names the replacement");
	assert.equal(row.state, "queued", "and is queued, not the settled trace");
	assert.equal(row.elapsedMs, 0, "elapsed reads 0 until the slot is promoted to working");
	assert.equal(row.thinking, "high", "the rendered row carries the new thinking level");

	// Promote it and confirm the MONITOR meter takes the new row's hue (94 =
	// high) rather than the old low's (92).
	widget.update(1, "working");
	driveMeters(widget, current(), 2);
	const line = current().render(120).find((l) => strip(l).includes("google/gemini-3-pro"));
	assert.ok(meterHueCodes(line).includes(94), "the replacement meter takes the new (high) hue");
	assert.ok(!meterHueCodes(line).includes(92), "and not the old (low) hue");
	widget.stopWidget();
}

// ── resumeTable: remounts after stopWidget, no-op while mounted ──────────
{
	const { widget, state, current } = makeWidget();
	widget.startFanout(PROPOSERS);
	assert.equal(state.mounts, 1, "mounted once");
	widget.resumeTable();
	assert.equal(state.mounts, 1, "resumeTable is a no-op when the table is already mounted");
	widget.stopWidget();
	assert.equal(state.widget, undefined, "stopWidget removes the table");
	widget.resumeTable();
	assert.equal(state.mounts, 2, "resumeTable remounts after stopWidget");
	assert.ok(current() instanceof MoaProgressTableComponent, "resumeTable mounts the agent table");
	widget.stopWidget();
}

// ── a failed row wraps its whole error, instead of cutting it at the cell ──
{
	const PROVIDER_ERROR = '400: {"message":"Provider returned error","code":400,"metadata":{"raw":"{\\"error\\":{\\"message\\":\\"Internal Server Error\\",\\"code\\":500}}","provider_name":"Minimax"}}';
	// The gutter marks the first wrapped line; the rest hang under it. Joining on
	// nothing and dropping spaces recovers the payload across a mid-token break.
	// The rail and the gap take two columns, the status gutter two more, and the `↳ ` two after that.
	const errorBlock = (lines) => {
		const start = lines.findIndex((l) => l.includes(`↳ ${PROVIDER_ERROR.slice(0, 12)}`));
		if (start === -1) return [];
		const block = [lines[start].replace(/^▌\s*↳ /, "").trim()];
		for (let i = start + 1; i < lines.length && /^▌ {5}\S/.test(lines[i]); i++) block.push(lines[i].slice(1).trim());
		return block;
	};

	const { widget, current } = makeWidget();
	widget.startFanout(PROPOSERS);
	widget.update(1, "error", PROVIDER_ERROR);
	const component = current();

	for (const width of [160, 100, 72]) {
		const lines = component.render(width).map(strip);
		const block = errorBlock(lines);
		assert.ok(block.length > 1, `the error wraps onto continuation lines at width ${width}`);
		assert.equal(
			block.join("").replace(/ /g, ""),
			PROVIDER_ERROR.replace(/ /g, ""),
			`every character of the error is readable at width ${width}, including inside the unbroken JSON payload`,
		);
		for (const line of lines) {
			assert.ok(visibleWidth(line) <= width, `wrapped error lines stay inside width ${width}`);
		}
	}

	// The row's own ACTIVITY cell still leads with the message, so a terminal too
	// short for the wrapped block degrades to exactly the old behaviour.
	const failed = component.render(160).map(strip).find((l) => l.includes("✗ openai/gpt-5"));
	assert.match(failed, /400: \{"message"/, "the failed row still leads with its error in the ACTIVITY cell");
	widget.stopWidget();
}

// ── an error that already fits its cell is left inline, unwrapped ─────────
{
	const { widget, current } = makeWidget();
	widget.startFanout(PROPOSERS);
	widget.update(1, "error", "spawn failed");
	const lines = current().render(160).map(strip);
	assert.match(lines.find((l) => l.includes("openai/gpt-5")), /spawn failed/, "a short error stays in the ACTIVITY cell");
	assert.ok(!lines.some((l) => l.includes("↳ spawn failed")), "and spends no sub-row repeating what the cell already shows");
	widget.stopWidget();
}

// ── wrapped error detail outranks activity, but still yields to the footer ─
{
	const { widget, current } = makeWidget();
	widget.startFanout(PROPOSERS);
	widget.updateActivity(0, "read  a.ts");
	widget.update(1, "error", "P".repeat(300));
	const component = current();

	const roomy = component.render(100).map(strip);
	// Rows are padded to the table body, so the trailing run of spaces is expected.
	const DETAIL_LINE = /^▌\s+(↳ )?P+…? *$/;
	const detailLines = (lines) => lines.filter((l) => DETAIL_LINE.test(l)).length;
	assert.ok(detailLines(roomy) > 1, "a roomy terminal shows the wrapped error");
	assert.ok(roomy.some((l) => l.includes("↳ read  a.ts")), "and still shows live tool activity");

	// 19 rows leave the table two rows past its panel, header, footer, agents and heading.
	component.tui.terminal.rows = 19;
	const tight = component.render(100).map(strip);
	assert.ok(detailLines(tight) >= 1, "error detail claims budget before live activity when space is tight");
	assert.ok(!tight.some((l) => l.includes("↳ read  a.ts")), "and live activity gives way to it");
	assert.ok(tight.some((l) => l.includes("esc cancel")), "the footer must survive");
	assert.ok(tight.some((l) => l.includes("openai/gpt-5")), "and so must every agent row");

	// A pathological message is capped so one failed row cannot eat the table,
	// and the cap marks its cut.
	component.tui.terminal.rows = 60;
	widget.update(1, "error", "P".repeat(500));
	const capped = component.render(46).map(strip);
	const block = capped.filter((l) => DETAIL_LINE.test(l));
	assert.equal(block.length, 8, "the wrapped block is capped at ERROR_DETAIL_LINES");
	assert.ok(block.at(-1).trimEnd().endsWith("…"), "and the capped block marks that it was cut");
	widget.stopWidget();
}

// ── minimal fan-out header: shared fixture ──────────────────────────────
/** A phase heading row, plain or drawn as the active chip. */
const headingLine = (lines, phase) => {
	const index = headingIndex(lines.map(strip), phase.toUpperCase());
	return index === -1 ? undefined : lines[index];
};
function makeHeaderWidget(theme = CODED_THEME, minimalFanoutHeader, extraCallbacks = {}) {
	const { ctx, state, current } = fakeCtx("tui", theme);
	const callbacks = minimalFanoutHeader === undefined
		? extraCallbacks
		: { ...extraCallbacks, minimalFanoutHeader };
	const widget = new MoaProgressWidget(ctx, () => CONTEXT_WINDOW, callbacks, PLAN_NAME);
	widget.setPhaseModels({ Plan: PROPOSERS, Synthesize: SYNTHESIZER, Implement: IMPLEMENTER, Verify: VERIFIER });
	widget.startFanout(PROPOSERS);
	widget.queueRoleRow("Synthesize", SYNTHESIZER);
	widget.queueRoleRow("Implement", IMPLEMENTER);
	widget.queueRoleRow("Verify", VERIFIER);
	return { widget, state, current };
}

// ── minimal fan-out header: default rendering stays unchanged ────────────
{
	const originalNow = Date.now;
	Date.now = () => 50_000;
	let implicit;
	let explicit;
	try {
		implicit = makeHeaderWidget(CODED_THEME);
		explicit = makeHeaderWidget(CODED_THEME, false);
		assert.equal(implicit.widget.minimalFanoutHeader, false, "the setting defaults to false");
		assert.equal(explicit.widget.minimalFanoutHeader, false);
		assert.deepEqual(
			explicit.current().render(100),
			implicit.current().render(100),
			"explicit false must render the same bytes as the missing setting",
		);

		const planHeading = headingLine(explicit.current().render(100), "Plan");
		assert.ok(planHeading, "the default Plan heading renders");
		assert.match(strip(planHeading), /^▌ PLAN\s*$/, "the default phase heading is plain: the band carries the active chip");
		assert.ok(!runOf(planHeading, "PLAN").reverse, "and is not drawn as a chip");
	} finally {
		implicit?.widget.stopWidget();
		explicit?.widget.stopWidget();
		Date.now = originalNow;
	}
}

// ── minimal fan-out header: remove the band and free exactly three rows ───
{
	const standard = makeHeaderWidget(CODED_THEME, false);
	const minimal = makeHeaderWidget(CODED_THEME, true);
	try {
		standard.current().tui.terminal.rows = 40;
		minimal.current().tui.terminal.rows = 40;
		const standardLines = standard.current().render(100).map(strip);
		const minimalLines = minimal.current().render(100).map(strip);
		assert.equal(minimalLines[TITLE_ROW], standardLines[TITLE_ROW], "the title stays in place");
		assert.match(minimalLines[FIRST_BODY_ROW], /MODEL/, "the column header moves to the first row below the title");
		assert.equal(headingIndex(minimalLines, "PLAN"), FIRST_BODY_ROW + 1, "the table heading moves up with the header");
		assert.ok(!minimalLines.some((line) => /Synthesize.*Implement.*Verify/.test(line)), "the phase band is hidden");
		assert.equal(standardLines.length - minimalLines.length, 3, "the hidden band and rule free three rows when there is no sub-row demand");
	} finally {
		standard.widget.stopWidget();
		minimal.widget.stopWidget();
	}
}

// ── minimal fan-out header: only the active heading is the chip ──────────
{
	const { widget, current } = makeHeaderWidget(CODED_THEME, true);
	try {
		const lines = current().render(100);
		const chip = runOf(headingLine(lines, "Plan"), "PLAN");
		assert.ok(chip.reverse && chip.bold && chip.fg === CODE.accent, "the active phase's heading is ink on a solid accent chip");
		assert.match(chip.text, /^ [◐◓◑◒] PLAN $/, "the chip carries the spinner and the name, and no rule");
		for (const phase of ["Synthesize", "Implement", "Verify"]) {
			assert.ok(!runOf(headingLine(lines, phase), phase.toUpperCase()).reverse, `${phase} stays a plain heading while Plan is active`);
		}

		widget.setActivePhase("Implement");
		const moved = current().render(100);
		assert.ok(runOf(headingLine(moved, "Implement"), "IMPLEMENT").reverse, "the chip moves to the active phase");
		assert.ok(!runOf(headingLine(moved, "Plan"), "PLAN").reverse, "the former active heading is plain again");

		widget.setActivePhase(undefined);
		const unlit = current().render(100);
		for (const phase of ["Plan", "Synthesize", "Implement", "Verify"]) {
			assert.ok(!runOf(headingLine(unlit, phase), phase.toUpperCase()).reverse, "no heading is a chip when there is no active phase");
		}
	} finally {
		widget.stopWidget();
	}
}

// ── minimal fan-out header: the chip's spinner turns while work is in flight ─
{
	const { widget, current } = makeHeaderWidget(CODED_THEME, true);
	try {
		const component = current();
		const first = strip(headingLine(component.render(100), "Plan"));
		component.spinFrame = 1; // one tick of the table's ticker
		const second = strip(headingLine(component.render(100), "Plan"));
		assert.notEqual(first, second, "the spinner advances with the ticker");
		assert.equal(first.replace(/[◐◓◑◒]/, ""), second.replace(/[◐◓◑◒]/, ""), "the heading text stays fixed");

		widget.update(0, "done");
		widget.update(1, "done");
		assert.match(strip(headingLine(component.render(100), "Plan")), /^▌ +● PLAN\s*$/, "with nothing working the chip shows a dot");
	} finally {
		widget.stopWidget();
	}
}

// ── minimal fan-out header: custom phase labels name the chip ────────────
{
	const { widget, current } = makeHeaderWidget(CODED_THEME, true, { phaseLabels: { Plan: "Opinion" } });
	try {
		const lines = current().render(100);
		const opinion = headingLine(lines, "Opinion");
		assert.ok(opinion, "the display label replaces the internal phase name");
		assert.ok(runOf(opinion, "OPINION").reverse, "and the chip carries it");
		assert.equal(headingLine(lines, "Plan"), undefined, "the internal name never shows");
	} finally {
		widget.stopWidget();
	}
}

// ── minimal fan-out header: freed rows go to activity and previews ───────
{
	const renderSubRows = (minimalFanoutHeader) => {
		const fixture = fakeCtx("tui", CODED_THEME);
		const widget = new MoaProgressWidget(fixture.ctx, () => CONTEXT_WINDOW, { minimalFanoutHeader }, PLAN_NAME);
		widget.setPhaseModels({ Plan: PROPOSERS });
		widget.startFanout(PROPOSERS);
		widget.updateActivity(0, "read first.ts");
		widget.updateActivity(1, "read second.ts");
		widget.updateTranscript(0, [assistantMessage("first line\nsecond line\nthird line\nfourth line")]);
		widget.updateTranscript(1, [assistantMessage("one\ntwo\nthree\nfour")]);
		// 24 rows: the table may take 15; with the band, its rule, the panel and the two agents
		// under their heading, two are left for sub-rows. Without the band, five.
		fixture.current().tui.terminal.rows = 24;
		return { widget, lines: fixture.current().render(100).map(strip) };
	};
	const standard = renderSubRows(false);
	const minimal = renderSubRows(true);
	try {
		const subRows = (lines) => lines.filter((line) => line.includes("↳ ") || line.includes("│ ")).length;
		const standardCount = subRows(standard.lines);
		const minimalCount = subRows(minimal.lines);
		assert.ok(minimalCount > standardCount, "minimal mode renders more activity or preview rows");
		assert.equal(minimalCount - standardCount, 3, "high sub-row demand uses all three freed rows");
	} finally {
		standard.widget.stopWidget();
		minimal.widget.stopWidget();
	}
}

// ── minimal fan-out header: narrow headings fit every terminal width ─────
{
	const { widget, current } = makeHeaderWidget(CODED_THEME, true);
	try {
		widget.updateActivity(0, "read src/a/very/long/path/to/file.ts");
		widget.updateTranscript(0, [assistantMessage(`preview ${"x".repeat(100)}`)]);
		const narrow = current().render(40);
		assert.match(strip(narrow[FIRST_BODY_ROW]), /MODEL/);
		assert.ok(runOf(headingLine(narrow, "Plan"), "PLAN").reverse, "a 40-column render still draws the Plan chip");
		for (let width = 20; width <= 140; width++) {
			const rendered = current().render(width);
			const widths = new Set(rendered.map(visibleWidth));
			assert.equal(widths.size, 1, `ragged right edge at width ${width}`);
			assert.ok([...widths][0] <= width, `line overflows at width ${width}`);
		}
	} finally {
		widget.stopWidget();
	}
}

// ── footer: partial cost, waiting time, and the rail while the user is asked ─
{
	const { widget, current } = makeWidget();
	widget.startFanout(PROPOSERS, [], 1);
	const footer = () => current().render(100).at(-2);
	/** The rail's colour: the first run of every row. */
	const rail = () => runs(current().render(100)[TITLE_ROW])[0];

	assert.match(strip(footer()), /total cost \$0\.000\* · total /, "a started row with no reported cost makes the total partial");
	widget.updateUsage(0, 10_000, 1, 0, 0.25);
	assert.match(strip(footer()), /total cost \$0\.250 · total /, "a queued row has spent nothing, so it does not");
	widget.update(1, "working");
	assert.match(strip(footer()), /total cost \$0\.250\* · total /, "until it starts");

	assert.equal(rail().fg, CODE.mdHeading, "the rail is lit while agents work");
	widget.pauseElapsed(Date.now() - 2_000);
	assert.equal(widget.isWaitingForUser(), true);
	assert.equal(rail().fg, CODE.borderMuted, "the rail dims while a prompt waits on the user");
	assert.match(strip(footer()), /total 0:00 \(\+0:02 waiting\)/, "the time spent waiting shows beside the run's total, which leaves it out");
	assert.equal(runOf(footer(), "waiting").fg, CODE.warning, "in the warning colour while the wait lasts");
	widget.resumeElapsed();
	assert.ok(widget.totalWaitingMs() >= 2_000, "the waited time is kept");
	assert.equal(rail().fg, CODE.mdHeading, "the rail lights again when the run resumes");
	assert.equal(runOf(footer(), "waiting").fg, CODE.dim, "and the waited time stays, dimmed");
	widget.stopWidget();
}

// ── agent text is drawn as text, and a cancelling agent still reads as running ─
{
	const { widget, current } = makeWidget();
	widget.startFanout(PROPOSERS);
	widget.updateActivity(0, "bash  echo \x1b[31mred\x1b[0m\tdone");
	widget.update(1, "error", "line one\nline two \x1b]8;;https://x.test\x07link\x1b]8;;\x07");
	const lines = current().render(140);
	assert.ok(!lines.some((line) => line.includes("\x1b[31m")), "an agent's colour codes never reach the terminal");
	assert.ok(!lines.some((line) => line.includes("\x1b]8;")), "nor do its hyperlinks");
	const text = lines.map(strip);
	assert.ok(text.some((line) => line.includes("↳ bash  echo red done")), "the activity keeps its words; a tab becomes a space");
	assert.ok(text.some((line) => line.includes("line one line two link")), "a multi-line error reads as one line");

	widget.update(0, "cancelling");
	const cancelling = current().render(140).map(strip);
	const row = cancelling.find((line) => line.includes("anthropic/claude-opus-4"));
	assert.match(row, /^▌ [◐◓◑◒] anthropic\/claude-opus-4/, "a cancelling agent keeps its spinner until it settles");
	assert.match(row, /cancelling/);
	assert.ok(cancelling.some((line) => line.includes("↳ bash")), "and its activity row");
	widget.stopWidget();
}

// ── a frame that cannot be drawn says so instead of throwing ─────────────
{
	// The table is redrawn every tick for the whole run; an exception out of render() would take
	// pi's render loop with it. A theme pi cannot resolve stands in for any drawing failure.
	const broken = { colors: {}, getColorMode: () => { throw new Error("no colour mode"); } };
	const { ctx, current } = fakeCtx("tui", broken);
	const widget = new MoaProgressWidget(ctx, () => CONTEXT_WINDOW, {}, PLAN_NAME);
	widget.startFanout(PROPOSERS);
	let lines;
	assert.doesNotThrow(() => { lines = current().render(80); }, "render() never throws");
	assert.equal(lines.length, 1, "one line takes the table's place");
	assert.match(strip(lines[0]), /^MoA Fusion: the progress table could not be drawn \(no colour mode\)/, "and names what went wrong");
	assert.ok(visibleWidth(lines[0]) <= 80, "inside the width pi gave it");
	widget.stopWidget();
}

console.log("MoA progress widget tests passed.");
