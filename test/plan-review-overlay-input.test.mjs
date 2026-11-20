import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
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

const { planReviewDialogLabels, showPlanReview } = await import("../src/ui/planReviewOverlay.ts");
const { dialogHarness, KEYS } = await import("./helpers/opentui-dialog.mjs");

const longPlan = `# Plan\n\n${Array.from({ length: 60 }, (_, i) => `${i + 1}. Step ${i + 1} of the plan.`).join("\n")}\n`;
const ref = { provider: "test", id: "model-x" };
const moaInfo = {
	proposers: [ref],
	synthesizer: ref,
	proposerPlans: [{ proposerIndex: 0, model: ref, markdown: "## Plan\n1. p1 only" }],
	verdictsMarkdown: "## Proposer Verdicts\n\n- **Proposer 1:** adopted — core of the plan.",
};

// Outside TUI mode there is no overlay surface: the plan is kept.
assert.equal(await showPlanReview({ mode: "rpc", ui: { custom: () => { throw new Error("no overlay expected"); } } }, "# Plan"), "keep");

// Paging: `d` and `u` move by a page, home and end jump.
{
	const h = dialogHarness({ rows: 30 });
	const pending = showPlanReview(h.ctx, longPlan);
	await h.mounted();
	assert.deepEqual({ ...h.options().blocked }, { kind: "question", message: "MoA Fusion is waiting for you" });
	const top = h.text();
	assert.match(top, /PROPOSED PLAN/);
	assert.match(top, /Review the plan before approving it\./, "a plan without a synthesizer says what to do");
	assert.match(top, /\btop\b/);
	h.send("d");
	const paged = h.text();
	assert.match(paged, /\d+ lines above/, "'d' pages down");
	h.send("u");
	assert.equal(h.text(), top, "'u' pages back up by the same amount");
	h.send(KEYS.ctrlF);
	assert.equal(h.text(), paged, "ctrl+f pages down like 'd'");
	h.send(KEYS.ctrlB);
	assert.equal(h.text(), top, "ctrl+b pages up like 'u'");
	h.send(KEYS.pageDown);
	assert.equal(h.text(), paged, "PageDown pages down like 'd'");
	h.send(KEYS.pageUp);
	assert.equal(h.text(), top, "PageUp pages up like 'u'");
	h.send(KEYS.end);
	assert.match(h.text(), /Step 60 of the plan/);
	h.send(KEYS.home);
	assert.equal(h.text(), top);
	h.send("q");
	assert.equal(await pending, "keep");
}

// `v` toggles the verdicts; a proposer key leaves them; `0` returns to the synthesized plan.
{
	const h = dialogHarness();
	const pending = showPlanReview(h.ctx, "# Plan\n\nSome content.", moaInfo);
	await h.mounted();
	assert.match(h.text(), /Synthesized by model-x/);
	assert.match(h.text(), /1 proposer plans/, "the legend lists the proposer plans on offer");
	h.send("v");
	assert.match(h.text(), /PROPOSER VERDICTS/, "'v' opens the verdicts view");
	assert.match(h.text(), /adopted — core of the plan/);
	h.send("v");
	assert.match(h.text(), /PROPOSED PLAN/, "'v' toggles back to the plan");
	h.send("v", "1");
	assert.match(h.text(), /PROPOSER 1 PLAN/, "picking a proposer leaves the verdicts view");
	assert.match(h.text(), /p1 only/);
	h.send("v");
	assert.match(h.text(), /PROPOSER VERDICTS/);
	h.send("0");
	assert.match(h.text(), /PROPOSED PLAN/, "'0' returns to the synthesized plan");
	h.send(KEYS.escape);
	assert.equal(await pending, "keep");
}

// Without verdicts and proposer plans, `v` and the number keys are inert.
{
	const h = dialogHarness();
	const pending = showPlanReview(h.ctx, "# Plan\n\nSome content.", { proposers: [ref], synthesizer: ref });
	await h.mounted();
	assert.doesNotMatch(h.text(), /verdicts/);
	h.send("v", "1");
	assert.match(h.text(), /PROPOSED PLAN/, "'v' and '1' are no-ops when there is nothing to show");
	h.send("e");
	assert.equal(await pending, "edit");
}

// Approving a named plan writes it to the repo's plan file; `c` chats only when allowed.
{
	const repo = mkdtempSync(path.join(tmpdir(), "plan-review-test-"));
	try {
		const h = dialogHarness({ cwd: repo });
		const pending = showPlanReview(h.ctx, "# Plan\n\nApproved content.", undefined, "status-plan", true);
		await h.mounted();
		assert.match(h.text(), /PROPOSED PLAN · STATUS-PLAN/);
		h.send("c");
		assert.equal(await pending, "chat");
		assert.equal(readdirSync(repo).length, 0, "chatting writes nothing");

		const again = dialogHarness({ cwd: repo });
		const approved = showPlanReview(again.ctx, "# Plan\n\nApproved content.", undefined, "status-plan");
		await again.mounted();
		again.send("c");
		assert.match(again.text(), /PROPOSED PLAN/, "'c' is inert when chat is not allowed");
		again.send("a");
		assert.equal(await approved, "approve");
		const saved = [];
		const walk = (dir) => {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				const full = path.join(dir, entry.name);
				if (entry.isDirectory()) walk(full);
				else saved.push(full);
			}
		};
		walk(repo);
		assert.ok(saved.some((file) => existsSync(file) && readFileSync(file, "utf8").includes("Approved content.")), "approving writes the plan to the repo");
	} finally {
		rmSync(repo, { recursive: true, force: true });
	}
}

// The review follows a rebound confirm key: it approves, plain Enter does not, and the key row
// names it beside the review's own `a`. The review's letter keys are its own and keep working.
{
	const h = dialogHarness({ keybindings: { "tui.select.confirm": "ctrl+s" } });
	const pending = showPlanReview(h.ctx, "# Plan\n\nSome content.");
	await h.mounted();
	assert.match(h.text(), /a\/ctrl\+s approve/);
	h.send(KEYS.enter);
	assert.match(h.text(), /PROPOSED PLAN/, "Enter no longer approves");
	h.send("\u0013"); // ctrl+s
	assert.equal(await pending, "approve");
}

// A planning brief uses its own wording: the title, the header, and the buttons.
{
	const labels = { title: "Planning Brief", header: "The drafted brief.", approveHint: "approve & save", keepHint: "close", chatHint: "revise" };
	assert.deepEqual(planReviewDialogLabels(labels), { title: "Planning Brief", header: "The drafted brief.", approve: "Approve & save", keep: "Close", chat: "Revise" });
	assert.equal(planReviewDialogLabels(undefined), undefined);
	const h = dialogHarness();
	const pending = showPlanReview(h.ctx, "# Brief\n\nThe brief.", undefined, undefined, true, labels);
	await h.mounted();
	const frame = h.text();
	assert.match(frame, /PLANNING BRIEF/);
	assert.match(frame, /The drafted brief\./);
	assert.match(frame, /Approve & save\s+Edit\s+Revise\s+Close/);
	assert.match(frame, /a\/enter approve & save/);
	h.send(KEYS.tab, KEYS.enter); // the Approve & save button
	assert.equal(await pending, "approve");
}

// At 80x24 the review keeps its buttons and legend on screen with fewer plan lines.
{
	const h = dialogHarness({ rows: 24, columns: 80 });
	const pending = showPlanReview(h.ctx, longPlan, moaInfo, "plan", true);
	await h.mounted();
	const lines = h.lines(80);
	assert.ok(lines.length <= 24, `fits 24 rows, drew ${lines.length}`);
	assert.match(lines.join("\n"), /Approve\s+Edit\s+Chat\s+Keep planning/);
	h.send("q");
	assert.equal(await pending, "keep");
}

// The review takes 90% of the terminal it opens in, up to 140x60 and never under 80x24: pi's
// overlay is as wide as the dialog, and the dialog as tall as its share of the rows.
for (const [columns, rows, width, height] of [[260, 86, 140, 60], [120, 40, 108, 36], [80, 24, 80, 24]]) {
	const h = dialogHarness({ rows, columns });
	const pending = showPlanReview(h.ctx, longPlan, moaInfo, "plan", true);
	await h.mounted();
	assert.equal(h.overlayOptions().width, width, `${columns}x${rows}: the overlay is ${width} columns wide`);
	assert.equal(h.overlayOptions().maxHeight, "100%", `${columns}x${rows}: the overlay may take every row`);
	const lines = h.lines(width);
	assert.equal(lines.length, height, `${columns}x${rows}: the review is ${height} rows tall`);
	// The footer's rule spans the body, so the dialog is drawn across the whole overlay.
	const rule = Math.max(...lines.map((line) => Math.max(0, ...(line.match(/─+/g) ?? []).map((run) => run.length))));
	assert.equal(rule, width - 4, `${columns}x${rows}: the body is ${width - 4} columns wide`);
	h.send("q");
	assert.equal(await pending, "keep");
}

console.log("Plan review tests passed.");
