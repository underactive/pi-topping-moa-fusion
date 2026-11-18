import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// The generated dialogs import pi's extension API, so run under the TS transform.
if (!process.execArgv.includes("--experimental-transform-types")) {
	try {
		execFileSync(process.execPath, ["--experimental-transform-types", fileURLToPath(import.meta.url)], { stdio: "inherit" });
	} catch (error) {
		process.exit(error.status ?? 1);
	}
	process.exit(0);
}

const { showCancelOverlay } = await import("../src/ui/cancelOverlay.ts");
const { cancelDialogAgents } = await import("../src/ui/moa-dialogs.ts");
const { LOOP_THRESHOLD } = await import("../src/ui/agentStatus.ts");
const { dialogHarness, KEYS } = await import("./helpers/opentui-dialog.mjs");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function makeSession() {
	const extras = {
		0: { activity: "read  src/app.ts", loopCount: 1, contextTokens: 50_000, contextWindow: 200_000 },
		1: { activity: 'grep  "handleRequest"', loopCount: LOOP_THRESHOLD + 1 },
	};
	const cancelled = [];
	let cancelledAll = 0;
	const run = {
		agents: [
			{ label: "anthropic/claude-opus-4", state: "running" },
			{ label: "openai/gpt-5", state: "cancelling" },
			{ label: "google/gemini", state: "done" },
		],
		cancelAll: () => { cancelledAll++; },
		cancel: (index) => { cancelled.push(index); run.agents[index].state = "cancelled"; },
	};
	return {
		session: {
			title: "MoA fan-out — running proposers",
			run,
			overlayOpen: false,
			getExtras: (index) => extras[index],
		},
		cancelled,
		cancelledAll: () => cancelledAll,
	};
}

// The dialog's rows carry the run's labels, states, activity, loop counts and context.
{
	const { session } = makeSession();
	assert.deepEqual(cancelDialogAgents(session), [
		{ label: "anthropic/claude-opus-4", state: "working", activity: "read  src/app.ts", loopCount: 1, ctx: 50_000, ctxWindow: 200_000 },
		{ label: "openai/gpt-5", state: "working", activity: 'grep  "handleRequest"', loopCount: LOOP_THRESHOLD + 1 },
		{ label: "google/gemini", state: "done", loopCount: 0 },
	]);
	assert.deepEqual(cancelDialogAgents({ ...session, run: undefined }), [], "no run, no rows");
}

// Activity rows show the tool and its argument; only an agent at the loop threshold carries the badge.
{
	const { session, cancelled, cancelledAll } = makeSession();
	const h = dialogHarness();
	const pending = showCancelOverlay(h.ctx, session);
	await h.mounted();
	assert.equal(h.options().blocked, undefined, "the cancel list does not report the user as blocked");
	assert.equal(typeof session.closeOverlay, "function", "orchestrators can force-close the list through the session");
	const frame = h.text();
	assert.match(frame, /CANCEL AGENTS\? · MOA FAN-OUT — RUNNING PROPOSERS/);
	assert.match(h.row("↳ read"), /read src\/app\.ts/, "the first agent's activity row renders");
	assert.doesNotMatch(h.row("↳ read"), /↻/, "an agent under the loop threshold carries no loop badge");
	assert.match(h.row("↳ grep"), new RegExp(`grep "handleRequest"\\s+\\(↻ ${LOOP_THRESHOLD + 1}×\\)`), "the looping agent keeps its badge");
	assert.match(h.row("claude-opus-4"), /25\.0% \[/, "the context bar shows once the tokens are known");
	assert.match(frame, /2 running/);

	// Enter cancels the highlighted agent and keeps the list open; the row flips on the next tick.
	h.send(KEYS.enter);
	assert.deepEqual(cancelled, [0]);
	await sleep(250);
	assert.match(h.row("claude-opus-4"), /✗/, "the cancelled row shows the live state");
	assert.match(h.text(), /CANCEL AGENTS\?/, "the list stays open after cancelling one agent");

	// Cancel ALL aborts the run and closes.
	h.send("A");
	await pending;
	assert.equal(cancelledAll(), 1);
	assert.equal(session.closeOverlay, undefined, "the bridge is cleared once the list is gone");
}

// Esc closes without cancelling anything.
{
	const { session, cancelled, cancelledAll } = makeSession();
	const h = dialogHarness();
	const pending = showCancelOverlay(h.ctx, session);
	await h.mounted();
	h.send(KEYS.escape);
	await pending;
	assert.deepEqual(cancelled, []);
	assert.equal(cancelledAll(), 0);
}

// At 80x24 the rows are cut to the dialog and the buttons stay.
{
	const { session } = makeSession();
	const h = dialogHarness({ rows: 24, columns: 80 });
	const pending = showCancelOverlay(h.ctx, session);
	await h.mounted();
	const lines = h.lines(80);
	assert.ok(lines.length <= 24, `fits 24 rows, drew ${lines.length}`);
	assert.match(lines.join("\n"), /Cancel agent\s+Cancel ALL\s+Close/);
	h.send(KEYS.escape);
	await pending;
}

// Outside TUI mode there is no overlay surface.
{
	let customCalls = 0;
	await showCancelOverlay({ mode: "rpc", ui: { custom: async () => { customCalls++; } } }, makeSession().session);
	assert.equal(customCalls, 0);
}

console.log("Cancel overlay tests passed.");
