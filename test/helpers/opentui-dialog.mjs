// A pi extension context whose `ui.custom` mounts the generated dialog the way pi would and
// hands the test the component, so a test drives the real dialog: send keys, read the frame,
// await the result. The dialogs are React trees mounted by @underactive/pi-topping-opentui,
// which commits every key before `input()` returns, so a frame read after `send` is current.
import { KeybindingsManager, stripTerminalSequences, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";

/**
 * pi's keybindings with `userBindings` over the defaults, as pi hands them to an overlay: pi-tui's,
 * and the one app binding the dialogs follow (pi-coding-agent's manager adds the rest).
 */
export function piKeybindings(userBindings = {}) {
	return new KeybindingsManager(
		{ ...TUI_KEYBINDINGS, "app.editor.external": { defaultKeys: "ctrl+g", description: "Open external editor" } },
		userBindings,
	);
}

export const KEYS = {
	enter: "\r",
	escape: "\u001b",
	tab: "\t",
	up: "\u001b[A",
	down: "\u001b[B",
	right: "\u001b[C",
	left: "\u001b[D",
	backspace: "\u007f",
	delete: "\u001b[3~",
	home: "\u001b[H",
	end: "\u001b[F",
	pageUp: "\u001b[5~",
	pageDown: "\u001b[6~",
	space: " ",
	ctrlC: "\u0003",
	ctrlF: "\u0006",
	ctrlB: "\u0002",
};

/** The theme double `resolveTheme` accepts: no colours, so every token paints the terminal default. */
export const PI_THEME = {
	colors: {},
	getColorMode: () => "truecolor",
	fg: (_color, text) => text,
	bg: (_color, text) => text,
	bold: (text) => text,
};

/**
 * How long a dialog may stay open. A dialog left open keeps its tick interval alive, so a test
 * awaiting a result that never comes would hang its file forever instead of failing.
 */
const OPEN_DIALOG_LIMIT_MS = 30_000;

/** Fail the file, showing the frame, if the dialog is still open after the limit. Returns the disarm. */
function armWatchdog(frame) {
	const timer = setTimeout(() => {
		console.error(`A dialog stayed open for ${OPEN_DIALOG_LIMIT_MS / 1000}s without closing. On screen:\n${frame()}`);
		process.exit(1);
	}, OPEN_DIALOG_LIMIT_MS);
	// Unref'd: it never keeps a finished test alive, it only ends one that is stuck.
	timer.unref();
	return () => clearTimeout(timer);
}

/**
 * Build the harness. `ctx` is what a `show*` function takes; after calling one, `await mounted()`
 * (the dialog is on screen), then `send` keys and read `text()`. Each `ui.custom` call is one
 * dialog; `mounts` records them in order with the options pi was given. `keybindings` are the
 * user's bindings over pi's defaults, handed to every dialog the way pi does.
 */
export function dialogHarness({ rows = 40, columns = 120, mode = "tui", cwd = process.cwd(), keybindings = {}, ...ctxExtra } = {}) {
	const bindings = piKeybindings(keybindings);
	const tui = { requestRender() {}, terminal: { rows, columns } };
	const notifications = [];
	const mounts = [];
	let current;
	let waiters = [];
	const ui = {
		notify: (message, level) => notifications.push({ message, level }),
		custom: (factory, options) => new Promise((resolve) => {
			let closed = false;
			let disarm = () => {};
			let mine;
			const component = factory(tui, PI_THEME, bindings, (value) => {
				closed = true;
				disarm();
				// Like pi: a dialog that finished before the factory returned is dropped, not disposed.
				mine?.dispose?.();
				resolve(value);
			});
			mine = component;
			current = { component, options, disarm: () => disarm() };
			mounts.push(current);
			if (!closed) {
				disarm = armWatchdog(() => {
					try {
						return component.render(columns).map((line) => stripTerminalSequences(line)).join("\n");
					} catch (error) {
						return `(the frame could not be drawn: ${error})`;
					}
				});
			}
			const pending = waiters;
			waiters = [];
			for (const wake of pending) wake(current);
		}),
		editor: async () => { throw new Error("TUI dialogs must use ui.custom"); },
		select: async () => { throw new Error("TUI dialogs must use ui.custom"); },
		input: async () => { throw new Error("TUI dialogs must use ui.custom"); },
		confirm: async () => { throw new Error("TUI dialogs must use ui.custom"); },
	};
	const ctx = { mode, hasUI: true, cwd, ui, ...ctxExtra };
	const lines = (width = columns) => current.component.render(width).map((line) => stripTerminalSequences(line));
	return {
		ctx,
		notifications,
		mounts,
		/** Resolves once the next dialog is mounted (or at once when one already is and `next` is false). */
		mounted: ({ next = false } = {}) => (current && !next ? Promise.resolve(current) : new Promise((resolve) => waiters.push(resolve))),
		/** The dialog pi was told it is blocked on, from the options of the current mount. */
		options: () => current.options,
		/** The current mount's overlay options as pi resolves them once the dialog is mounted: a function is called. */
		overlayOptions: () => {
			const given = current.options?.overlayOptions;
			return typeof given === "function" ? given() : given;
		},
		lines,
		text: (width = columns) => lines(width).join("\n"),
		/** The frame as one line of prose: the dialog's left bar and hint bar dropped, whitespace collapsed, so wrapped text matches whole. */
		flat: (width = columns) => lines(width).map((line) => line.replace(/^▌ ?/, "").replace(/^┃ ?/, "")).join(" ").replace(/\s+/g, " "),
		/**
		 * The row `label` heads (after the left bar and the cursor), else the first row containing it,
		 * with the colours stripped. Heading first, so a note that names a row is not taken for it.
		 */
		row: (label, width = columns) => {
			const all = lines(width);
			const found = all.find((line) => line.replace(/^▌\s*(?:▸\s*)?/, "").startsWith(label)) ?? all.find((line) => line.includes(label));
			if (!found) throw new Error(`no rendered row containing ${JSON.stringify(label)}:\n${lines(width).join("\n")}`);
			return found;
		},
		/** Deliver keys. A string of more than one character that is not a known sequence is typed one character at a time. */
		send: (...keys) => {
			for (const key of keys) {
				const sequences = key.length > 1 && !key.startsWith("\u001b") ? [...key] : [key];
				for (const sequence of sequences) current.component.handleInput(sequence);
			}
		},
		/** Tear the current dialog down (its timers and its watchdog with it); its result never comes. */
		dispose: () => {
			current?.disarm();
			current?.component.dispose?.();
		},
	};
}
