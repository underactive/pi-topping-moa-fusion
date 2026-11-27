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

// pi sends a pointer event to the overlay under the pointer, whatever has the keyboard. F3 and F4
// can put the observer over the cancel list or the cancel list over the observer, and a click on
// a cell of the lower one that the upper one leaves uncovered must not act on it. So among MoA's
// dialogs in one pi UI only the top one hands the mouse to its mount (src/ui/moa-dialogs.ts).
// These tests drive the real hosts through `ui.custom` and look at what each one answers pi.

const { stripTerminalSequences, TuiAltScreen } = await import("@earendil-works/pi-tui");
const { showCancelOverlay } = await import("../src/ui/cancelOverlay.ts");
const { showObserveOverlay } = await import("../src/ui/observeOverlay.ts");
const { showWorkingOverlay } = await import("../src/ui/workingOverlay.ts");
const { openFindingsViewerDialog } = await import("../src/ui/moa-dialogs.ts");
const { dialogHarness, KEYS, PI_THEME, piKeybindings } = await import("./helpers/opentui-dialog.mjs");

const HANDLED = { handled: true };

const cancelSession = () => ({
	title: "MoA fan-out",
	run: { agents: [{ label: "test/model", state: "running" }, { label: "test/other", state: "running" }], cancel() {}, cancelAll() {} },
	overlayOpen: true,
});
const observeSession = () => ({
	title: "MoA fan-out",
	phase: "fanout",
	agents: [{ label: "Proposer 1", model: "test/model", task: "t", messages: [], state: "working" }],
	overlayOpen: true,
});

/** The dialogs a test opens, by name: each returns the promise that settles when the dialog closes. */
const OPEN = {
	cancel: (ctx) => showCancelOverlay(ctx, cancelSession()),
	observe: (ctx) => showObserveOverlay(ctx, observeSession()),
	// A dialog shown through the runtime's own host (`showDialog`), unlike the two above.
	findings: (ctx) => openFindingsViewerDialog(ctx, "# Findings\n\nNothing to report."),
};

/** Open `name` in the harness and return its mount, the last one `ui.custom` saw, with its closing promise. */
function open(h, name) {
	const before = h.mounts.length;
	const closed = OPEN[name](h.ctx);
	assert.equal(h.mounts.length, before + 1, `${name} mounts through ui.custom at once`);
	return pointer(h.mounts.at(-1), closed);
}

/** What pi would send a mount's component, and what the component answers. */
function pointer(mount, closed) {
	const given = mount.options.overlayOptions;
	const width = (typeof given === "function" ? given() : given).width;
	const draw = () => mount.component.render(width).map((line) => stripTerminalSequences(line)).join("\n");
	const event = (type, x, y, extra = {}) => ({
		type,
		button: type === "wheel" ? "none" : "left",
		x,
		y,
		screenX: x,
		screenY: y,
		width,
		height: draw().split("\n").length,
		shift: false,
		alt: false,
		ctrl: false,
		...extra,
	});
	return {
		closed,
		draw,
		component: mount.component,
		/** A left press. The default cell, the dialog's top left corner, has no handler in any of MoA's dialogs. */
		press: (x = 0, y = 0) => mount.component.handleMouse(event("press", x, y)),
		/** Any other part of a gesture on a cell. */
		send: (type, x, y) => mount.component.handleMouse(event(type, x, y)),
		wheel: (x = 2, y = 2) => mount.component.handleMouse(event("wheel", x, y, { wheelDelta: 1 })),
		rest: () => ["release", "click", "drag", "move"].map((type) => mount.component.handleMouse(event(type, 0, 0))),
		escape: () => mount.component.handleInput(KEYS.escape),
	};
}

/** Where `label` is drawn in the dialog's own frame: the last line that holds it, on its second character. */
function cellOf(dialog, label) {
	const lines = dialog.draw().split("\n");
	const y = lines.findLastIndex((line) => line.includes(label));
	assert.ok(y >= 0, `the dialog draws ${JSON.stringify(label)}:\n${lines.join("\n")}`);
	return { x: [...lines[y].slice(0, lines[y].lastIndexOf(label))].length + 1, y };
}

/** True when `closed` has not settled a turn of the event loop later. */
const stillOpen = (closed) => Promise.race([closed.then(() => false), new Promise((resolve) => setImmediate(() => resolve(true)))]);

/** The dialog is MoA's top one: its mount is asked, and the mount has no handler on the corner. */
function assertTop(dialog, what) {
	dialog.draw();
	assert.equal(dialog.press(), undefined, `${what}: a press on a cell without a handler goes to the mount, which leaves it to pi`);
	assert.deepEqual(dialog.wheel(), HANDLED, `${what}: the mount keeps the wheel from the transcript behind`);
}

/** The dialog lies under another of MoA's: it swallows press and wheel without asking its mount, and nothing moves. */
function assertUnder(dialog, what) {
	const before = dialog.draw();
	assert.deepEqual(dialog.press(), HANDLED, `${what}: a press ends at the lower dialog`);
	assert.deepEqual(dialog.wheel(), HANDLED, `${what}: a wheel notch ends at the lower dialog`);
	assert.deepEqual(dialog.rest(), [undefined, undefined, undefined, undefined], `${what}: release, click, drag and move are left to pi`);
	assert.equal(dialog.draw(), before, `${what}: the lower dialog did not change`);
}

// 1. Both orders the shortcuts allow, and two more with a dialog of the runtime's own host. The
// upper one closes first: the lower one takes the mouse again.
for (const [lowerName, upperName] of [["cancel", "observe"], ["observe", "cancel"], ["findings", "cancel"], ["cancel", "findings"]]) {
	const what = `${upperName} over ${lowerName}`;
	const h = dialogHarness();
	const lower = open(h, lowerName);
	assertTop(lower, `${lowerName} alone`);
	const upper = open(h, upperName);
	assertUnder(lower, what);
	assertTop(upper, what);
	// Once more: nothing above reclaimed the mouse by being asked.
	assertUnder(lower, `${what}, again`);
	upper.escape();
	await upper.closed;
	assertTop(lower, `${lowerName} after ${upperName} closed`);
	lower.escape();
	await lower.closed;
}

// 2. The lower one closes first, as when an orchestrator force-closes its overlay: the upper one
// stays on top, and no place is left behind for the next dialog to sit under.
{
	const h = dialogHarness();
	const lower = open(h, "cancel");
	const upper = open(h, "observe");
	lower.escape();
	await lower.closed;
	assertTop(upper, "observe after the cancel list under it closed");
	upper.escape();
	await upper.closed;
	const next = open(h, "cancel");
	assertTop(next, "a dialog opened after both closed");
	next.escape();
	await next.closed;
}

// 3. pi can take an overlay down without the dialog finishing (a session reset disposes it).
{
	const h = dialogHarness();
	const lower = open(h, "observe");
	const upper = open(h, "cancel");
	assertUnder(lower, "cancel over observe, before pi disposes it");
	upper.component.dispose();
	h.mounts.at(-1).disarm();
	assertTop(lower, "observe after pi disposed the cancel list over it");
	lower.escape();
	await lower.closed;
}

// 4. A dialog that is over before it is shown takes no place: pi drops such a component without
// disposing it, so a place taken then would stay on top for good.
{
	const h = dialogHarness();
	const lower = open(h, "cancel");
	await showWorkingOverlay(h.ctx, { title: "Naming the plan", detail: "summarizing", note: "n", skipLabel: "Skip naming", onSkip() {} }, { closeRequested: true });
	assertTop(lower, "the cancel list after a working card that closed as it mounted");
	lower.escape();
	await lower.closed;
}

// 5. Three deep: only the last one opened takes the mouse, and closing the middle one changes nothing for the others.
{
	const h = dialogHarness();
	const first = open(h, "findings");
	const second = open(h, "observe");
	const third = open(h, "cancel");
	assertUnder(first, "the first of three");
	assertUnder(second, "the second of three");
	assertTop(third, "the third of three");
	second.escape();
	await second.closed;
	assertUnder(first, "the first of three after the second closed");
	assertTop(third, "the third of three after the second closed");
	third.escape();
	await third.closed;
	assertTop(first, "the first of three, alone again");
	first.escape();
	await first.closed;
}

// 6. Each pi UI has its own dialogs: one open in another session does not put this one under it.
{
	const one = dialogHarness();
	const other = dialogHarness();
	const here = open(one, "cancel");
	const there = open(other, "observe");
	assertTop(here, "a dialog in one UI");
	assertTop(there, "a dialog in another UI");
	here.escape();
	there.escape();
	await Promise.all([here.closed, there.closed]);
}

// pi runs a dialog's factory first and shows the overlay afterwards, and it disposes only a
// component it has shown. The next two cases are the ways a dialog can take its place and never
// be shown; in both the host itself has to give the place back and stop the dialog's timers.

/**
 * Make the harness's next `ui.custom` call go wrong the way pi's does, with the factory given the
 * same UI as the dialogs already open. `how` gets the factory's component and the promise's two ends.
 */
function nextShow(h, how) {
	const real = h.ctx.ui.custom;
	let piArguments;
	// Learn what pi hands a factory from a mount that is already there.
	h.ctx.ui.custom = (factory, options) => real((tui, theme, keybindings, done) => {
		piArguments = [tui, theme, keybindings];
		return factory(tui, theme, keybindings, done);
	}, options);
	return {
		arm() {
			const remembering = h.ctx.ui.custom;
			h.ctx.ui.custom = (factory) => {
				h.ctx.ui.custom = remembering;
				return new Promise((resolve, reject) => how(factory, piArguments, resolve, reject));
			};
		},
	};
}

// 7. pi cannot show the overlay: its `showOverlay` throws after the factory returned. pi rejects
// and does not dispose the component. Through either host, the dialog under it takes the mouse again.
for (const upperName of ["observe", "findings"]) {
	const h = dialogHarness();
	const failing = nextShow(h, (factory, piArguments, _resolve, reject) => {
		factory(...piArguments, () => {});
		reject(new Error("injected: pi could not show the overlay"));
	});
	const lower = open(h, "cancel");
	assertTop(lower, "the cancel list alone");
	failing.arm();
	const session = observeSession();
	await (upperName === "observe" ? showObserveOverlay(h.ctx, session) : openFindingsViewerDialog(h.ctx, "# Findings"));
	assert.match(h.notifications.at(-1)?.message ?? "", /failed: injected: pi could not show the overlay/, `${upperName}: the failure is reported`);
	assertTop(lower, `the cancel list after pi failed to show ${upperName} over it`);
	if (upperName === "observe") assert.equal(session.closeOverlay, undefined, "the observer that was never shown is unmounted: its session bridge is gone");
	lower.escape();
	await lower.closed;
}

// 8. The dialog closes after its factory returned and before pi shows it: pi then neither shows
// nor disposes the component. The working card's owner can ask it to close at that moment.
{
	const h = dialogHarness();
	const early = nextShow(h, (factory, piArguments, resolve) => {
		let closed = false;
		const component = factory(...piArguments, (value) => {
			closed = true;
			resolve(value);
		});
		Promise.resolve(component).then(() => assert.equal(closed, true, "the card closed before pi came to show it"));
	});
	const lower = open(h, "cancel");
	early.arm();
	const session = {};
	queueMicrotask(() => session.closeOverlay?.());
	await showWorkingOverlay(h.ctx, { title: "Naming the plan", detail: "summarizing", note: "n", skipLabel: "Skip naming", onSkip() {} }, session);
	assert.equal(session.closeOverlay, undefined, "the card that was never shown is unmounted: its session bridge is gone");
	assertTop(lower, "the cancel list after a working card that closed before it was shown");
	lower.escape();
	await lower.closed;
}

// 9. Presses that act. The lower dialog's Close button does nothing while another dialog is over
// it, the upper one's closes it, and then the lower one's closes that.
for (const [lowerName, upperName] of [["observe", "cancel"], ["cancel", "observe"]]) {
	const h = dialogHarness();
	const lower = open(h, lowerName);
	const upper = open(h, upperName);
	const lowerClose = cellOf(lower, "Close");
	const before = lower.draw();
	assert.deepEqual(lower.press(lowerClose.x, lowerClose.y), HANDLED, `${lowerName} under ${upperName}: the press on its Close ends there`);
	assert.equal(await stillOpen(lower.closed), true, `${lowerName} under ${upperName}: its Close did not close it`);
	assert.equal(lower.draw(), before);
	const upperClose = cellOf(upper, "Close");
	assert.deepEqual(upper.press(upperClose.x, upperClose.y), HANDLED, `${upperName} on top: its Close takes the press`);
	await upper.closed;
	assert.equal(await stillOpen(lower.closed), true, `${lowerName}: closing ${upperName} over it did not close it`);
	assert.deepEqual(lower.press(lowerClose.x, lowerClose.y), HANDLED, `${lowerName} alone again: its Close takes the press`);
	await lower.closed;
}

// 10. The working card's button (G11). The card has no keys of its own: the host turns the
// confirm and cancel keys into the skip, and a press on the button has to do the same, once.
const workingCard = (h, session = {}) => {
	const seen = { skipped: 0 };
	const closed = showWorkingOverlay(h.ctx, {
		title: "Naming the plan",
		detail: "summarizing",
		note: "Skipping uses a name made from your prompt.",
		skipLabel: "Skip naming",
		onSkip: () => { seen.skipped += 1; },
	}, session);
	return { seen, card: pointer(h.mounts.at(-1), closed) };
};
{
	const h = dialogHarness();
	const { seen, card } = workingCard(h);
	const button = cellOf(card, "Skip naming");
	const title = cellOf(card, "NAMING THE PLAN");
	assert.equal(card.press(title.x, title.y), undefined, "the card's title takes no press");
	for (const type of ["release", "click", "drag", "move"]) assert.equal(card.send(type, button.x, button.y), undefined, `a ${type} on the button is not a press`);
	assert.equal(seen.skipped, 0);
	assert.equal(await stillOpen(card.closed), true);
	assert.deepEqual(card.press(button.x, button.y), HANDLED, "the button takes the press");
	assert.equal(seen.skipped, 1, "the press skips");
	await card.closed;
	card.press(button.x, button.y);
	assert.equal(seen.skipped, 1, "a press on the closed card skips nothing more");
}
{
	// The same press does what Enter does: one skip, and the card closes.
	const h = dialogHarness();
	const { seen, card } = workingCard(h);
	card.component.handleInput(KEYS.enter);
	await card.closed;
	assert.equal(seen.skipped, 1);
}
{
	// Under another dialog the button is not pressed; once that dialog closes, it is.
	const h = dialogHarness();
	const { seen, card } = workingCard(h);
	const button = cellOf(card, "Skip naming");
	const upper = open(h, "cancel");
	assert.deepEqual(card.press(button.x, button.y), HANDLED);
	assert.equal(seen.skipped, 0, "the card under the cancel list is not skipped");
	assert.equal(await stillOpen(card.closed), true);
	upper.escape();
	await upper.closed;
	assert.deepEqual(card.press(button.x, button.y), HANDLED);
	assert.equal(seen.skipped, 1);
	await card.closed;
}

// 11. pi's own routing. A real fullscreen pi-tui screen over a terminal kept in memory, and a
// `ui.custom` that shows an overlay as pi's does: the factory first, the overlay a microtask
// later, hidden and disposed when the dialog is done. The mouse arrives as the bytes a terminal
// sends. pi hit-tests rectangles, so a cell of the lower dialog that the upper one leaves
// uncovered is reached; and a click on pi's editor takes the keyboard away from the top dialog,
// which must go on answering the mouse.
class MemoryTerminal {
	columns = 120;
	rows = 40;
	kittyProtocolActive = false;
	onInput = () => {};
	start(onInput) { this.onInput = onInput; }
	stop() {}
	async drainInput() {}
	write() {}
	moveBy() {}
	hideCursor() {}
	showCursor() {}
	clearLine() {}
	clearFromCursor() {}
	clearScreen() {}
	setTitle() {}
	setProgress() {}
	setProgramStatus() {}
}

function piScreen() {
	const terminal = new MemoryTerminal();
	const tui = new TuiAltScreen(terminal, false, undefined, { mouse: true, copyOnSelect: false });
	// As pi's editor: a click gives it the keyboard.
	const editor = {
		render: (width) => ["editor".padEnd(width)],
		invalidate() {},
		handleMouse: (event) => (event.type === "click" ? { handled: true, focus: true } : undefined),
	};
	tui.addChild(editor);
	tui.setFocus(editor);
	tui.start();
	const shown = [];
	const bindings = piKeybindings();
	const ctx = {
		mode: "tui",
		hasUI: true,
		cwd: process.cwd(),
		ui: {
			notify: (message) => { throw new Error(message); },
			custom: (factory, options) => new Promise((resolve, reject) => {
				let entry;
				let closed = false;
				const close = (value) => {
					if (closed) return;
					closed = true;
					if (entry) {
						entry.handle.hide();
						entry.component.dispose?.();
					}
					resolve(value);
				};
				Promise.resolve(factory(tui, PI_THEME, bindings, close)).then((component) => {
					if (closed) return;
					const given = options.overlayOptions;
					entry = { component, handle: tui.showOverlay(component, typeof given === "function" ? given() : given) };
					shown.push(entry);
				}).catch(reject);
			}),
		},
	};
	const send = (x, y, bits, end = "M") => {
		terminal.onInput(`\u001b[<${bits};${x + 1};${y + 1}${end}`);
		tui.renderNow();
	};
	return {
		tui,
		ctx,
		shown,
		editor,
		/** Let the overlays just opened be shown, and draw. */
		settle: async () => {
			await new Promise((resolve) => setImmediate(resolve));
			tui.renderNow();
		},
		click: (x, y) => {
			send(x, y, 0);
			send(x, y, 0, "m");
		},
		wheel: (x, y) => send(x, y, 65),
		stop: () => tui.stop(),
	};
}

/** A shown overlay's rectangle on the screen, its own frame, and where `label` is on the screen. */
function onScreen(entry) {
	const bounds = entry.handle.getBounds();
	assert.ok(bounds, "the overlay is on screen");
	const frame = () => entry.component.render(bounds.width).map((line) => stripTerminalSequences(line));
	return {
		bounds,
		text: () => frame().join("\n"),
		at: (label) => {
			const lines = frame();
			const y = lines.findLastIndex((line) => line.includes(label));
			assert.ok(y >= 0, `the overlay draws ${JSON.stringify(label)}`);
			return { x: bounds.col + [...lines[y].slice(0, lines[y].lastIndexOf(label))].length + 1, y: bounds.row + y };
		},
		covers: (cell) => cell.x >= bounds.col && cell.x < bounds.col + bounds.width && cell.y >= bounds.row && cell.y < bounds.row + bounds.height,
	};
}

for (const [lowerName, upperName] of [["observe", "cancel"], ["cancel", "observe"]]) {
	const what = `pi's routing, ${upperName} over ${lowerName}`;
	const screen = piScreen();
	try {
		const lowerClosed = OPEN[lowerName](screen.ctx);
		const upperClosed = OPEN[upperName](screen.ctx);
		await screen.settle();
		assert.equal(screen.shown.length, 2, `${what}: both are shown`);
		const lower = onScreen(screen.shown[0]);
		const upper = onScreen(screen.shown[1]);
		const lowerClose = lower.at("Close");
		const before = lower.text();
		// The lower dialog's Close button, where a click would close it if it were alone.
		screen.click(lowerClose.x, lowerClose.y);
		assert.equal(await stillOpen(lowerClosed), true, `${what}: a click on the lower dialog's Close does not close it`);
		assert.equal(await stillOpen(upperClosed), true, `${what}: nor the upper one`);
		if (upper.covers(lowerClose)) {
			// The upper dialog hides that cell, so pi sent the click to the upper one. Nothing of the lower is reachable there.
			assert.ok(lowerName === "cancel", `${what}: only the smaller cancel list lies wholly under the observer`);
		} else {
			// pi sent it to the lower dialog, which swallowed it; the wheel over it must not scroll it either.
			screen.wheel(lowerClose.x, lowerClose.y);
			assert.equal(lower.text(), before, `${what}: the uncovered part of the lower dialog did not change`);
		}
		// A click on pi's editor: the top dialog loses the keyboard and keeps the mouse.
		screen.click(0, 0);
		assert.equal(screen.tui.getFocusedComponent(), screen.editor, `${what}: the editor has the keyboard`);
		const upperClose = upper.at("Close");
		screen.click(upperClose.x, upperClose.y);
		await upperClosed;
		assert.equal(await stillOpen(lowerClosed), true, `${what}: closing the upper dialog leaves the lower one open`);
		await screen.settle();
		const alone = onScreen(screen.shown[0]).at("Close");
		screen.click(alone.x, alone.y);
		await lowerClosed;
	} finally {
		for (const entry of screen.shown) entry.component.dispose?.();
		screen.stop();
	}
}

console.log("Overlay mouse-stack tests passed.");
