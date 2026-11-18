import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

if (!process.execArgv.includes("--experimental-transform-types")) {
	try {
		execFileSync(process.execPath, ["--experimental-transform-types", fileURLToPath(import.meta.url)], { stdio: "inherit" });
	} catch (err) {
		process.exit(err.status ?? 1);
	}
	process.exit(0);
}

const {
	dialogKeybindings,
	EDITOR_KEYS,
	followKeybindings,
	formatKeyText,
	keyLabels,
	SELECT_KEYS,
	translateKey,
	VIEWER_KEYS,
} = await import("../src/ui/dialogKeys.ts");
const { bindHints } = await import("../src/ui/generated/moa/keys.ts");
const { piKeybindings } = await import("./helpers/opentui-dialog.mjs");

const ESC = "\u001b";
const KEY = {
	esc: ESC,
	enter: "\r",
	linefeed: "\n",
	up: `${ESC}[A`,
	down: `${ESC}[B`,
	pageUp: `${ESC}[5~`,
	home: `${ESC}[H`,
	end: `${ESC}[F`,
	ctrlHome: `${ESC}[1;5H`,
	ctrlEnd: `${ESC}[1;5F`,
	ctrlC: "\u0003",
	ctrlG: "\u0007",
	ctrlN: "\u000e",
	ctrlP: "\u0010",
	ctrlQ: "\u0011",
	ctrlS: "\u0013",
	altK: `${ESC}k`,
	altJ: `${ESC}j`,
	shiftEnter: `${ESC}[13;2u`,
	escRelease: `${ESC}[27;1:3u`,
};

test("with pi's defaults every key reaches the dialog as it handles it", () => {
	const kb = piKeybindings();
	for (const key of [KEY.esc, KEY.enter, KEY.up, KEY.down, KEY.pageUp, "q", "j", "\t", " "]) {
		assert.equal(translateKey(kb, SELECT_KEYS, key), key, JSON.stringify(key));
	}
	assert.equal(translateKey(kb, SELECT_KEYS, KEY.ctrlC), ESC, "Ctrl+C is one of pi's default cancel keys");
	assert.equal(translateKey(kb, SELECT_KEYS, KEY.linefeed), "\r", "pi reads \\n as Enter in a list");
	// The viewers jump on Ctrl+Home/Ctrl+End (pi's defaults) and keep plain Home/End beside them.
	assert.equal(translateKey(kb, VIEWER_KEYS, KEY.ctrlHome), KEY.home);
	assert.equal(translateKey(kb, VIEWER_KEYS, KEY.ctrlEnd), KEY.end);
	assert.equal(translateKey(kb, VIEWER_KEYS, KEY.home), KEY.home);
	assert.equal(translateKey(kb, VIEWER_KEYS, KEY.end), KEY.end);
	// The editor: Ctrl+J is a newline key, so `\n` inserts a line there; Ctrl+G opens the external editor.
	assert.equal(translateKey(kb, EDITOR_KEYS, KEY.linefeed), KEY.shiftEnter);
	assert.equal(translateKey(kb, EDITOR_KEYS, KEY.shiftEnter), KEY.shiftEnter);
	assert.equal(translateKey(kb, EDITOR_KEYS, KEY.enter), "\r");
	assert.equal(translateKey(kb, EDITOR_KEYS, KEY.ctrlG), KEY.ctrlG);
	assert.equal(translateKey(kb, EDITOR_KEYS, KEY.up), KEY.up, "the editor's own movement keys are its own");
	assert.deepEqual(keyLabels(kb, VIEWER_KEYS), {}, "defaults leave the key rows' wording alone");
	assert.deepEqual(keyLabels(kb, EDITOR_KEYS), {});
});

test("a rebound action answers to the user's keys, and its old keys do nothing", () => {
	const kb = piKeybindings({ "tui.select.cancel": "ctrl+q", "tui.select.up": "ctrl+p", "tui.select.down": ["down", "ctrl+n"] });
	assert.equal(translateKey(kb, SELECT_KEYS, KEY.ctrlQ), ESC);
	assert.equal(translateKey(kb, SELECT_KEYS, KEY.esc), undefined, "Esc is no longer a cancel key");
	assert.equal(translateKey(kb, SELECT_KEYS, KEY.ctrlC), undefined, "nor is Ctrl+C");
	assert.equal(translateKey(kb, SELECT_KEYS, KEY.ctrlP), KEY.up);
	assert.equal(translateKey(kb, SELECT_KEYS, KEY.up), undefined);
	assert.equal(translateKey(kb, SELECT_KEYS, KEY.ctrlN), KEY.down);
	assert.equal(translateKey(kb, SELECT_KEYS, KEY.down), KEY.down, "a default the user kept still works");
	assert.equal(translateKey(kb, SELECT_KEYS, "q"), "q", "keys pi has no binding for are the dialog's own");
	assert.deepEqual(keyLabels(kb, SELECT_KEYS, "linux"), { cancel: "ctrl+q", up: "ctrl+p", down: "down/ctrl+n" });
});

test("an unbound action has no key, and the rows leave it out", () => {
	const kb = piKeybindings({ "tui.select.cancel": [] });
	assert.equal(translateKey(kb, SELECT_KEYS, KEY.esc), undefined);
	assert.equal(translateKey(kb, SELECT_KEYS, KEY.ctrlC), undefined);
	assert.deepEqual(keyLabels(kb, SELECT_KEYS), { cancel: "" });
});

test("the viewers follow rebound top and bottom keys beside Home and End", () => {
	const kb = piKeybindings({ "tui.altScreen.top": ["alt+k", "ctrl+home"], "tui.altScreen.bottom": "alt+j" });
	assert.equal(translateKey(kb, VIEWER_KEYS, KEY.altK), KEY.home);
	assert.equal(translateKey(kb, VIEWER_KEYS, KEY.ctrlHome), KEY.home);
	assert.equal(translateKey(kb, VIEWER_KEYS, KEY.altJ), KEY.end);
	assert.equal(translateKey(kb, VIEWER_KEYS, KEY.ctrlEnd), undefined, "Ctrl+End was moved off bottom");
	assert.equal(translateKey(kb, VIEWER_KEYS, KEY.home), KEY.home, "plain Home is not a pi default, so it keeps working");
	assert.equal(translateKey(kb, SELECT_KEYS, KEY.altK), KEY.altK, "lists have no top/bottom binding to follow");
	assert.deepEqual(keyLabels(kb, VIEWER_KEYS, "linux"), { top: "alt+k/ctrl+home", bottom: "alt+j" });
	assert.deepEqual(keyLabels(kb, VIEWER_KEYS, "darwin"), { top: "option+k/ctrl+home", bottom: "option+j" });
});

test("the prompt editor follows the editor's submit, newline and external-editor keys", () => {
	const kb = piKeybindings({ "tui.input.submit": "ctrl+s", "tui.input.newLine": ["enter", "shift+enter"], "app.editor.external": "ctrl+e" });
	assert.equal(translateKey(kb, EDITOR_KEYS, KEY.ctrlS), "\r");
	assert.equal(translateKey(kb, EDITOR_KEYS, KEY.enter), KEY.shiftEnter, "Enter is a newline key now");
	assert.equal(translateKey(kb, EDITOR_KEYS, KEY.ctrlG), undefined, "Ctrl+G was moved off the external editor");
	assert.equal(translateKey(kb, EDITOR_KEYS, "\u0005"), KEY.ctrlG);
	assert.deepEqual(keyLabels(kb, EDITOR_KEYS, "linux"), { newLine: "enter/shift+enter", confirm: "ctrl+s", external: "ctrl+e" });
});

test("key releases pass through untouched, and a stand-in without keybindings changes nothing", () => {
	const kb = piKeybindings({ "tui.select.cancel": "ctrl+q" });
	assert.equal(translateKey(kb, SELECT_KEYS, KEY.escRelease), KEY.escRelease);
	assert.equal(dialogKeybindings({ matches: () => false }), undefined);
	assert.equal(dialogKeybindings(undefined), undefined);
	const seen = [];
	const component = { handleInput: (data) => seen.push(data) };
	assert.equal(followKeybindings(component, undefined, SELECT_KEYS), component);
	component.handleInput(KEY.esc);
	assert.deepEqual(seen, [KEY.esc]);
	followKeybindings(component, kb, SELECT_KEYS);
	component.handleInput(KEY.ctrlQ);
	component.handleInput(KEY.esc);
	assert.deepEqual(seen, [KEY.esc, KEY.esc], "Ctrl+Q reaches the dialog as Esc, and Esc reaches it not at all");
});

test("formatKeyText joins keys and reads alt as option on macOS", () => {
	assert.equal(formatKeyText(["ctrl+home", "home"], "linux"), "ctrl+home/home");
	assert.equal(formatKeyText(["alt+k", "ctrl+alt+x"], "darwin"), "option+k/ctrl+option+x");
	assert.equal(formatKeyText([], "linux"), "");
});

test("bindHints names the user's keys in the rows' own tokens", () => {
	const rows = [["\u2191\u2193", "move"], ["\u2191\u2193/jk", "scroll"], ["enter", "open"], ["q/esc", "close"], ["enter/esc", "close"], ["tab", "buttons"], ["esc", "cancel"]];
	assert.equal(bindHints(rows, {}), rows, "no labels: the rows as they are");
	assert.deepEqual(bindHints(rows, { cancel: "ctrl+q", up: "ctrl+p", down: "ctrl+n" }), [
		["ctrl+p/ctrl+n", "move"], ["ctrl+p/ctrl+n/jk", "scroll"], ["enter", "open"], ["q/ctrl+q", "close"], ["enter/ctrl+q", "close"], ["tab", "buttons"], ["ctrl+q", "cancel"],
	]);
	assert.deepEqual(bindHints(rows, { cancel: "", down: "ctrl+n" }), [
		["\u2191/ctrl+n", "move"], ["\u2191/ctrl+n/jk", "scroll"], ["enter", "open"], ["q", "close"], ["enter", "close"], ["tab", "buttons"],
	], "an unbound key is dropped, and a row left with none is left out");
	assert.deepEqual(bindHints([["home/end", "top/bottom"]], { top: "alt+k" }), [["home/alt+k", "top"], ["end", "bottom"]]);
	assert.deepEqual(bindHints([["home/end", "top/bottom"]], { cancel: "ctrl+q" }), [["home/end", "top/bottom"]]);
	assert.deepEqual(bindHints([["enter", "submit"], ["shift+enter", "newline"], ["ctrl+g", "external editor"]], { confirm: "ctrl+s", newLine: "enter", external: "ctrl+e" }), [
		["ctrl+s", "submit"], ["enter", "newline"], ["ctrl+e", "external editor"],
	]);
});
