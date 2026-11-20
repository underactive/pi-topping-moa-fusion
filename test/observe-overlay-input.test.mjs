import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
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

const { formatAgentMarkdown, observeDialogAgents, showObserveOverlay } = await import("../src/ui/observeOverlay.ts");
const { dialogHarness, KEYS } = await import("./helpers/opentui-dialog.mjs");
const root = path.resolve(import.meta.dirname, "..");
const indexSource = readFileSync(path.join(root, "src", "planning", "tools", "enterPlanMode.ts"), "utf8");
assert.match(
	indexSource,
	/if \(host\.getActiveObserveSession\(\)\?\.overlayOpen\) return undefined;\s*if \(session\.overlayOpen\) return undefined;/,
);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const text = (content) => ({ role: "assistant", content: [{ type: "text", text: content }] });

function makeSession(lines = 3) {
	return {
		title: "MoA fan-out",
		phase: "fanout",
		agents: [
			{
				label: "Proposer 1",
				model: "test/model",
				task: "test task",
				messages: Array.from({ length: lines }, (_unused, i) => text(`Line ${i + 1} of the transcript.`)),
				state: "working",
			},
			{ label: "Proposer 2", model: "test/other", task: "second task", messages: [text("Second agent text.")], state: "done" },
		],
		synthesizer: { label: "Synthesizer", model: "test/synth", task: "merge", messages: [text("Merging.")], state: "working" },
		overlayOpen: true,
	};
}

// Observed transcript text never carries terminal controls, in either rendering.
const unsafe = {
	label: "Proposer 1",
	model: "test/model",
	task: "test task",
	messages: [{ role: "assistant", content: [{ type: "text", text: "clipboard: \u001b]52;c;YWJj\u0007 cursor: \u001b[2D" }] }],
	state: "done",
};
assert.doesNotMatch(formatAgentMarkdown(unsafe), /[\u001b\u0007]/, "observed transcript text must not contain terminal controls");
assert.match(formatAgentMarkdown(unsafe), /^## Proposer 1\n_test\/model · done_\n\n\*\*Task:\*\* test task\n/);
{
	const [agent] = observeDialogAgents({ ...makeSession(), agents: [unsafe] });
	assert.doesNotMatch(agent.body, /[\u001b\u0007]/, "the dialog's body is stripped too");
	assert.ok(agent.body.includes("clipboard:") && agent.body.includes("cursor:"), "safe text remains");
	assert.deepEqual(agent.lines, [], "the body stands in for the line list");
}

// While synthesizing, the synthesizer is the only agent on offer.
{
	const session = { ...makeSession(), phase: "synthesizing" };
	assert.deepEqual(observeDialogAgents(session).map((agent) => agent.label), ["Synthesizer"]);
	assert.deepEqual(observeDialogAgents({ ...session, synthesizer: undefined }), []);
}

// Esc, Ctrl+C, q and Q close the observer without touching the agents.
for (const key of [KEYS.escape, KEYS.ctrlC, "q", "Q"]) {
	const session = makeSession();
	const h = dialogHarness();
	const pending = showObserveOverlay(h.ctx, session);
	await h.mounted();
	assert.equal(h.options().blocked, undefined, "a read-only viewer does not report the user as blocked");
	assert.equal(typeof session.closeOverlay, "function", "the session can force-close the overlay while it is open");
	h.send(key);
	await pending;
	assert.equal(session.agents[0].state, "working", `${JSON.stringify(key)} must not cancel the agent`);
	assert.equal(session.closeOverlay, undefined, "the bridge is cleared once the overlay is gone");
}

// The viewer follows the newest output until unpinned; `d` is swallowed while pinned.
{
	const session = makeSession(60);
	const h = dialogHarness({ rows: 30 });
	const pending = showObserveOverlay(h.ctx, session);
	await h.mounted();
	const pinned = h.text();
	assert.match(pinned, /· pinned/, "the viewer starts pinned to the newest output");
	assert.match(pinned, /Line 60 of the transcript/, "the newest line is on screen");
	assert.match(pinned, /agent 1\/2/);
	h.send("d");
	assert.equal(h.text(), pinned, "'d' is swallowed while pinned to bottom");
	h.send(KEYS.pageDown);
	assert.equal(h.text(), pinned, "PageDown is swallowed while pinned to bottom");
	h.send("k");
	assert.doesNotMatch(h.text(), /· pinned/, "'k' unpins");
	assert.match(h.text(), /Line 59 of the transcript/, "'k' scrolls up from the bottom");
	assert.doesNotMatch(h.text(), /Line 1 of the transcript/, "unpinning must not jump to the top");
	h.send("u");
	const pagedUp = h.text();
	assert.doesNotMatch(pagedUp, /Line 60 of the transcript/, "'u' pages away from the bottom");
	h.send("d");
	const pagedDown = h.text();
	assert.notEqual(pagedDown, pagedUp, "'d' pages back down once unpinned");
	h.send(KEYS.pageUp);
	assert.equal(h.text(), pagedUp, "PageUp pages by the same amount as 'u'");
	h.send(KEYS.pageDown);
	assert.equal(h.text(), pagedDown, "PageDown pages by the same amount as 'd'");
	h.send(KEYS.ctrlB);
	assert.equal(h.text(), pagedUp, "ctrl+b pages up like 'u'");
	h.send(KEYS.ctrlF);
	assert.equal(h.text(), pagedDown, "ctrl+f pages down like 'd'");
	h.send("p");
	assert.match(h.text(), /· pinned/, "'p' pins to the newest output");
	h.send("p");
	assert.doesNotMatch(h.text(), /· pinned/);
	assert.match(h.text(), /Line 60 of the transcript/, "'p' unpins where the view is, at the bottom");
	h.send(KEYS.end);
	assert.match(h.text(), /· pinned/, "end pins to the newest output again");
	h.send("2");
	assert.match(h.text(), /Second agent text/, "the number keys switch agent during the fan-out");
	assert.match(h.text(), /agent 2\/2/);
	h.send(KEYS.escape);
	await pending;
}

// The transcript streams while the overlay is open: new text shows on the next tick.
{
	const session = makeSession(1);
	const h = dialogHarness();
	const pending = showObserveOverlay(h.ctx, session);
	await h.mounted();
	assert.doesNotMatch(h.text(), /Arrived later/);
	session.agents[0].messages.push(text("Arrived later."));
	await sleep(250);
	assert.match(h.text(), /Arrived later/, "the viewer is drawn from the live session every tick");
	session.closeOverlay?.();
	await pending;
}

// The observer follows a rebound close key, and its key row names it beside its own `q`.
{
	const session = makeSession();
	const h = dialogHarness({ keybindings: { "tui.select.cancel": "ctrl+q" } });
	const pending = showObserveOverlay(h.ctx, session);
	await h.mounted();
	assert.match(h.text(), /enter\/ctrl\+q\/q close/);
	h.send(KEYS.escape);
	assert.equal(typeof session.closeOverlay, "function", "Esc no longer closes it");
	h.send("\u0011"); // ctrl+q
	await pending;
	assert.equal(session.closeOverlay, undefined);
}

// At 80x24 the viewer keeps its footer on screen.
{
	const session = makeSession(60);
	const h = dialogHarness({ rows: 24, columns: 80 });
	const pending = showObserveOverlay(h.ctx, session);
	await h.mounted();
	const lines = h.lines(80);
	assert.ok(lines.length <= 24, `fits 24 rows, drew ${lines.length}`);
	assert.match(lines.join("\n"), /enter\/esc\/q close/);
	h.send(KEYS.escape);
	await pending;
}

// The observer takes 90% of the terminal it opens in, up to 140 columns: pi's overlay is as wide
// as the dialog, and still may take every row.
for (const [columns, width] of [[260, 140], [120, 108], [80, 80]]) {
	const h = dialogHarness({ rows: 40, columns });
	const pending = showObserveOverlay(h.ctx, makeSession(60));
	await h.mounted();
	assert.deepEqual(h.overlayOptions(), { width, maxHeight: "100%" }, `${columns} columns: the overlay is ${width} wide`);
	h.send(KEYS.escape);
	await pending;
}

// Outside TUI mode there is no overlay surface.
{
	let customCalls = 0;
	await showObserveOverlay({ mode: "rpc", ui: { custom: async () => { customCalls++; } } }, makeSession());
	assert.equal(customCalls, 0);
}

console.log("Observe overlay tests passed.");
