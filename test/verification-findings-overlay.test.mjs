import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// The generated dialogs import pi's extension API, so run under the TS transform.
if (!process.execArgv.includes("--experimental-transform-types")) {
	try {
		execFileSync(process.execPath, ["--experimental-transform-types", fileURLToPath(import.meta.url)], {
			stdio: "inherit",
		});
	} catch (err) {
		process.exit(err.status ?? 1);
	}
	process.exit(0);
}

const { visibleWidth } = await import("@earendil-works/pi-tui");
const { findingsForDisplay, showVerificationFindings } = await import("../src/ui/verificationFindingsOverlay.ts");
const { dialogHarness, KEYS } = await import("./helpers/opentui-dialog.mjs");

const LINE_COUNT = 60;
const FORBIDDEN_APPENDIX = ["Failing project checks", "Project checks", "APPENDIX"];
const longReport = [
	"# Verification findings",
	"",
	"```",
	...Array.from({ length: LINE_COUNT }, (_, i) => `LINE_${i}`),
	"END_OF_REPORT_SENTINEL",
	"```",
	"",
].join("\n");

// Mode guard: no overlay surface outside TUI mode, so nothing is mounted.
for (const mode of ["cli", "headless", undefined]) {
	let customCalls = 0;
	await showVerificationFindings({ mode, ui: { custom: async () => { customCalls++; } } }, longReport);
	assert.equal(customCalls, 0, `mode ${JSON.stringify(mode)} must not mount the overlay`);
}

// Terminal controls in verifier-authored Markdown must not reach the terminal.
{
	const shown = findingsForDisplay("clipboard: \u001b]52;c;YWJj\u0007 cursor: \u001b[2D");
	assert.doesNotMatch(shown, /[\u001b\u0007]/, "findings must not render terminal controls");
	assert.ok(shown.includes("clipboard:") && shown.includes("cursor:"), "safe findings text remains visible");
	const h = dialogHarness();
	const pending = showVerificationFindings(h.ctx, "clipboard: \u001b]52;c;YWJj\u0007 cursor: \u001b[2D");
	await h.mounted();
	// Markdown folds the space either side of the removed sequence into one.
	assert.match(h.text(), /clipboard: +cursor:/, "the viewer shows the stripped text");
	h.send(KEYS.escape);
	await pending;
}

// The viewer reports the user as blocked, and Esc, Ctrl+C (pi's default cancel pair) or Enter closes it.
for (const key of [KEYS.escape, KEYS.ctrlC, KEYS.enter]) {
	const h = dialogHarness();
	const pending = showVerificationFindings(h.ctx, longReport);
	await h.mounted();
	assert.deepEqual({ ...h.options().blocked }, { kind: "question", message: "MoA Fusion is waiting for you" });
	assert.match(h.text(), /VERIFICATION FINDINGS/);
	h.send(key);
	await pending;
}

// Every line of the report is reachable, both ends, and nothing beyond it is shown.
{
	const h = dialogHarness({ rows: 30 });
	const pending = showVerificationFindings(h.ctx, longReport);
	await h.mounted();
	const seen = [];
	h.send(KEYS.home);
	for (let i = 0; i < 200; i++) {
		seen.push(h.text());
		h.send(KEYS.down);
	}
	const joined = seen.join("\n");
	for (let i = 0; i < LINE_COUNT; i++) assert.ok(joined.includes(`LINE_${i}`), `LINE_${i} must be reachable by scrolling`);
	assert.ok(joined.includes("END_OF_REPORT_SENTINEL"), "the report's own last line is reachable");
	for (const marker of FORBIDDEN_APPENDIX) assert.ok(!joined.includes(marker), `the popup must not add an appendix (${marker})`);

	// Paging and the jumps.
	h.send(KEYS.home);
	const top = h.text();
	assert.match(top, /LINE_0\b/);
	h.send("d");
	assert.notEqual(h.text(), top, "'d' pages down");
	h.send("u");
	assert.equal(h.text(), top, "'u' pages back up");
	h.send(KEYS.ctrlF);
	const ctrlPaged = h.text();
	assert.notEqual(ctrlPaged, top, "ctrl+f pages down");
	h.send(KEYS.ctrlB);
	assert.equal(h.text(), top, "ctrl+b pages back up");
	h.send("d");
	assert.equal(h.text(), ctrlPaged, "ctrl+f pages as far as 'd'");
	h.send(KEYS.home);
	h.send(KEYS.end);
	assert.match(h.text(), /END_OF_REPORT_SENTINEL/, "end jumps to the bottom");
	h.send(KEYS.home);
	assert.equal(h.text(), top, "home jumps to the top");
	// Ctrl+Home/Ctrl+End (pi's tui.altScreen.top/bottom defaults since 1.0.3) jump too, alongside the plain keys.
	const bottom = (h.send(KEYS.end), h.text());
	h.send(KEYS.home, "\u001b[1;5F");
	assert.equal(h.text(), bottom, "ctrl+end jumps to the bottom");
	h.send("\u001b[1;5H");
	assert.equal(h.text(), top, "ctrl+home jumps to the top");
	h.send(KEYS.escape);
	await pending;
}

// The viewer follows the user's pi keybindings, and its key row names their keys: a rebound
// close key closes it, rebound top and bottom keys jump beside plain Home and End, and the
// defaults they replaced do nothing.
{
	const h = dialogHarness({
		rows: 30,
		keybindings: { "tui.select.cancel": "ctrl+q", "tui.altScreen.top": ["alt+k", "ctrl+home"], "tui.altScreen.bottom": "alt+j" },
	});
	const pending = showVerificationFindings(h.ctx, longReport);
	await h.mounted();
	// The longer row wraps onto a second line.
	const legend = h.flat();
	const option = process.platform === "darwin" ? "option" : "alt";
	assert.match(legend, /enter\/ctrl\+q close/, "the row shows the user's close key");
	assert.ok(legend.includes(`home/${option}+k/ctrl+home top`), "top shows Home and every key bound to it");
	assert.ok(legend.includes(`end/${option}+j bottom`));
	const top = h.text();
	h.send("\u001bj"); // alt+j
	assert.match(h.text(), /END_OF_REPORT_SENTINEL/, "the rebound bottom key jumps to the bottom");
	const bottom = h.text();
	h.send("\u001bk"); // alt+k
	assert.equal(h.text(), top, "the rebound top key jumps to the top");
	h.send("\u001b[1;5F");
	assert.equal(h.text(), top, "ctrl+end was moved off bottom, so it does nothing");
	h.send(KEYS.end);
	assert.equal(h.text(), bottom, "plain End still jumps");
	h.send(KEYS.escape, KEYS.ctrlC);
	assert.match(h.text(), /VERIFICATION FINDINGS/, "Esc and Ctrl+C no longer close it");
	h.send("\u0011"); // ctrl+q
	await pending;
}

// Every rendered row is exactly as wide as pi asked for, at any width down to 80.
{
	const h = dialogHarness({ rows: 24, columns: 80 });
	const pending = showVerificationFindings(h.ctx, longReport);
	await h.mounted();
	for (const width of [120, 96, 80]) {
		const lines = h.lines(width);
		assert.deepEqual([...new Set(lines.map(visibleWidth))], [width], `every row is ${width} columns`);
	}
	const lines = h.lines(80);
	assert.ok(lines.length <= 24, `fits 24 rows, drew ${lines.length}`);
	h.send(KEYS.end);
	assert.match(h.text(80), /END_OF_REPORT_SENTINEL/, "the last line stays reachable at 80 columns");
	h.send(KEYS.escape);
	await pending;
}

// The viewer takes 90% of the terminal it opens in, up to 140x60 and never under 80x24: pi's overlay
// is as wide as the dialog. It is content-fitted, so it may be one row shorter than the full share.
for (const [columns, rows, width, height, drawn] of [
	[260, 86, 140, 60, 59],
	[120, 40, 108, 36, 35],
	[80, 24, 80, 24, 23],
]) {
	const h = dialogHarness({ rows, columns });
	const pending = showVerificationFindings(h.ctx, longReport);
	await h.mounted();
	assert.equal(h.overlayOptions().width, width, `${columns}x${rows}: the overlay is ${width} columns wide`);
	assert.equal(h.overlayOptions().maxHeight, "100%", `${columns}x${rows}: the overlay may take every row`);
	const lines = h.lines(width);
	assert.equal(lines.length, drawn, `${columns}x${rows}: the viewer draws ${drawn} rows (up to ${height})`);
	assert.ok(lines.length <= height, `${columns}x${rows}: never taller than its share of the terminal`);
	const rule = Math.max(...lines.map((line) => Math.max(0, ...(line.match(/─+/g) ?? []).map((run) => run.length))));
	assert.equal(rule, width - 4, `${columns}x${rows}: the body is ${width - 4} columns wide`);
	h.send(KEYS.escape);
	await pending;
}

console.log("Verification findings overlay tests passed.");
