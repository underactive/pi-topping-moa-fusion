import assert from "node:assert/strict";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

// The working card is the generated `WorkingOverlay` dialog, mounted through ui.custom like
// the cancel list and the observer. These tests drive withWorkingOverlay's timing and the
// adapter's key handling against that real mount.
const { requestWorkingOverlayClose, showWorkingOverlay, withWorkingOverlay, planNamingOverlay } = await import("../src/ui/workingOverlay.ts");
const { SPINNER_FRAMES } = await import("../src/ui/generated/topping/pi.ts");
const { PI_THEME, piKeybindings } = await import("./helpers/opentui-dialog.mjs");

const fakeTui = { requestRender() {}, terminal: { rows: 40, columns: 120 } };

const ESC = "\u001b";
const ENTER = "\r";
const ESC_RELEASES = ["\u001b[27;1:3u", "\u001b[27:3u"];
const ENTER_RELEASE = "\u001b[13;1:3u";

function sleep(ms) {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, { timeoutMs = 3000, intervalMs = 10 } = {}) {
	const start = Date.now();
	while (!predicate()) {
		if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
		await sleep(intervalMs);
	}
}

const frameOf = (component, width = 80) => component.render(width).map((line) => stripTerminalSequences(line)).join("\n");

/** ui.custom stub matching the real contract: resolves only once `done` is called. */
function makeCtx(onFactory, { tui = fakeTui, keybindings = {}, onOptions } = {}) {
	return {
		mode: "tui",
		ui: {
			notify: () => {},
			custom: (factory, options) =>
				new Promise((resolve) => {
					onOptions?.(options);
					// `done` can run inside the factory (work that settled before the mount).
					let component;
					component = factory(tui, PI_THEME, keybindings, (value) => {
						component?.dispose?.();
						resolve(value);
					});
					onFactory(component);
				}),
		},
	};
}

const naming = (skip = () => "skipped-value") => planNamingOverlay("plan", skip);

/** A card over work that never settles, for driving keys. */
function pendingCard(ctxOptions) {
	let component;
	let signal;
	const ctx = makeCtx((c) => { component = c; }, ctxOptions);
	const result = withWorkingOverlay(ctx, naming(), (s) => {
		signal = s;
		return new Promise(() => {});
	});
	let settled = false;
	result.then(() => { settled = true; });
	return { result, component: () => component, signal: () => signal, settled: () => settled };
}

// 1. Work resolving inside the grace window never mounts the overlay.
{
	let customCalls = 0;
	const ctx = { mode: "tui", ui: { custom: async () => { customCalls++; } } };
	const result = await withWorkingOverlay(ctx, naming(), async () => {
		await sleep(10);
		return "fast-value";
	});
	assert.equal(result, "fast-value", "fast work must resolve with its own value");
	assert.equal(customCalls, 0, "work settling inside the grace window must never mount the overlay");
}

// 2. Slow work mounts the generated card exactly once: title, spinner, detail, note, skip button and key row.
{
	let component;
	let mountCount = 0;
	let overlayOptions;
	const ctx = makeCtx((c) => {
		component = c;
		mountCount++;
	}, { onOptions: (options) => { overlayOptions = options; } });
	const resultPromise = withWorkingOverlay(ctx, naming(), async () => {
		await sleep(260);
		return "slow-value";
	});
	await waitFor(() => component !== undefined);
	assert.equal(mountCount, 1, "the overlay factory must run exactly once");
	assert.equal(overlayOptions.overlay, true, "the card is an overlay");
	const frame = frameOf(component);
	assert.match(frame, /^▌/m, "the card is drawn in the shared dialog style");
	assert.doesNotMatch(frame, /[╭╰]/, "not the old hand-drawn box");
	assert.match(frame, /NAMING THE PLAN/i, "render must include the title");
	assert.ok(frame.includes("summarizing your prompt into a short plan name"), "render must include the detail");
	assert.ok(frame.includes("Skipping uses a name made from your prompt."), "render must include what skipping does");
	assert.ok(frame.includes("Skip naming"), "render must include the skip button");
	assert.ok(frame.includes("enter/esc skip naming"), "render must include the key row");
	assert.match(frame, /\d:\d\d/, "render must include the elapsed clock");
	assert.ok(SPINNER_FRAMES.some((spin) => frame.includes(spin)), "render must include a spinner frame");

	const result = await resultPromise;
	assert.equal(result, "slow-value", "the helper must resolve with the task's value once the overlay closes");
}

// 3. Rejecting work closes the overlay and the helper's promise rejects with the same error.
{
	let component;
	const ctx = makeCtx((c) => { component = c; });
	const resultPromise = withWorkingOverlay(ctx, naming(), async () => {
		await sleep(260);
		throw new Error("boom");
	});
	await assert.rejects(resultPromise, /boom/, "a rejecting task must propagate its error through the helper");
	assert.ok(component, "the overlay must have mounted before the rejection");
}

// 4. Closing before the factory runs still resolves once the component mounts.
{
	const session = {};
	requestWorkingOverlayClose(session);
	assert.equal(session.closeRequested, true, "requestWorkingOverlayClose must flag the request even with nothing mounted yet");

	let component;
	const ctx = makeCtx((c) => { component = c; });
	await showWorkingOverlay(ctx, { ...naming(), onSkip: () => {} }, session);
	assert.ok(component, "the component must still be constructed");
}

// 5. Esc resolves the helper with skip()'s value while the task is still pending, and aborts the signal.
{
	const card = pendingCard();
	await waitFor(() => card.component() !== undefined);
	assert.equal(card.signal().aborted, false, "the signal must start unaborted");
	card.component().handleInput(ESC);
	assert.equal(await card.result, "skipped-value", "esc must resolve the helper with the skip value");
	assert.equal(card.signal().aborted, true, "esc must abort the signal handed to the task");
}

// 5b. Enter skips too, as the card's key row says.
{
	const card = pendingCard();
	await waitFor(() => card.component() !== undefined);
	card.component().handleInput(ENTER);
	assert.equal(await card.result, "skipped-value", "enter must resolve the helper with the skip value");
	assert.equal(card.signal().aborted, true);
}

// 6. Key releases must not skip or abort — only a press may. Every other key is swallowed.
{
	const card = pendingCard();
	await waitFor(() => card.component() !== undefined);
	for (const data of [...ESC_RELEASES, ENTER_RELEASE, "\t", "x", " ", "\u001b[A"]) {
		card.component().handleInput(data);
		assert.equal(card.signal().aborted, false, `${JSON.stringify(data)} must not abort the signal`);
	}
	await sleep(20);
	assert.equal(card.settled(), false, "no swallowed key may skip");

	// A genuine press still works afterwards, resolving the outstanding promise.
	card.component().handleInput(ESC);
	assert.equal(await card.result, "skipped-value");
	assert.equal(card.signal().aborted, true);
}

// 6b. The card follows the user's keys: a rebound cancel key skips and the key row names it, Esc
// no longer skips; with cancel unbound, the confirm key still skips and the row names only it.
{
	const rebound = pendingCard({ keybindings: piKeybindings({ "tui.select.cancel": "ctrl+q" }) });
	await waitFor(() => rebound.component() !== undefined);
	assert.ok(frameOf(rebound.component()).includes("enter/ctrl+q skip naming"), "the key row names the rebound key");
	rebound.component().handleInput(ESC);
	await sleep(20);
	assert.equal(rebound.settled(), false, "Esc no longer skips");
	rebound.component().handleInput("\u0011"); // ctrl+q
	assert.equal(await rebound.result, "skipped-value", "ctrl+q skips");

	const unbound = pendingCard({ keybindings: piKeybindings({ "tui.select.cancel": [] }) });
	await waitFor(() => unbound.component() !== undefined);
	const frame = frameOf(unbound.component());
	assert.ok(frame.includes("enter skip naming"), "no cancel key: the row names only enter");
	assert.ok(!frame.includes("esc skip"), "no cancel key: the row does not name esc");
	unbound.component().handleInput(ESC);
	await sleep(20);
	assert.equal(unbound.settled(), false, "an unbound Esc does not skip");
	unbound.component().handleInput(ENTER);
	assert.equal(await unbound.result, "skipped-value", "enter still skips");
}

// 7. Outside TUI mode, the overlay never mounts and the task's own value is returned.
{
	let customCalls = 0;
	const ctx = { mode: "rpc", ui: { custom: async () => { customCalls++; } } };
	const result = await withWorkingOverlay(ctx, naming(), async () => {
		await sleep(260);
		return "rpc-value";
	});
	assert.equal(result, "rpc-value");
	assert.equal(customCalls, 0, "rpc mode must never mount the overlay");
}

// 8. The card redraws while mounted; dispose() stops it and is safe to call more than once.
{
	let renderCalls = 0;
	let component;
	const countingTui = { ...fakeTui, requestRender: () => { renderCalls++; } };
	const session = {};
	const ctx = makeCtx((c) => { component = c; }, { tui: countingTui });
	void showWorkingOverlay(ctx, { ...naming(), onSkip: () => {} }, session);
	await waitFor(() => component !== undefined);

	const before = renderCalls;
	await sleep(250);
	assert.ok(renderCalls > before, "the spinner must request renders while mounted");

	component.dispose();
	const afterDispose = renderCalls;
	await sleep(250);
	assert.equal(renderCalls, afterDispose, "no further renders must be requested after dispose");
	assert.equal(session.closeOverlay, undefined, "dispose clears the session bridge");

	assert.doesNotThrow(() => component.dispose(), "dispose() must be idempotent");
}

console.log("Working overlay tests passed.");
