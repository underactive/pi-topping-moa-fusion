import assert from "node:assert/strict";
import { test } from "node:test";

// The TUI's select and confirm prompts are the generated ExtensionSelect dialog in the shared
// dialog style; outside the TUI, pi's own select and confirm ask. These tests drive the real
// dialog through the harness pi's mount would give it.
const { confirmPrompt, selectPrompt, selectPromptBodyWidth } = await import("../src/ui/selectPrompt.ts");
const { dialogHarness, KEYS } = await import("./helpers/opentui-dialog.mjs");

const COPY = { escNote: "Esc keeps the plan.", cancelHint: "Keep the plan; nothing changes." };

test("a select prompt is the shared dialog: heading, body, rows, the caller's footer copy", async () => {
	const h = dialogHarness();
	const pending = selectPrompt(h.ctx, "Discard this planning brief?\nThe brief has unsaved edits.", ["Back to the brief", "Discard — nothing is saved"], COPY);
	await h.mounted();
	const text = h.text();
	assert.match(text, /^▌/m, "drawn with the shared rail");
	assert.match(text, /DISCARD THIS PLANNING BRIEF\?/, "the first line is the heading");
	assert.ok(text.includes("The brief has unsaved edits."), "the rest is the body");
	assert.ok(h.row("Back to the brief"));
	assert.ok(h.row("Discard — nothing is saved"));
	assert.ok(h.flat().includes("Back to the brief. Esc keeps the plan."), "the footer names the highlighted option, then what Esc does");
	assert.ok(!text.includes("accepts the implementation"), "the verification wording is not shown on other prompts");
	assert.deepEqual(h.options().selectPrompt, { title: "Discard this planning brief?\nThe brief has unsaved edits.", options: ["Back to the brief", "Discard — nothing is saved"] }, "the mount names what it asks");
	h.send(KEYS.down, KEYS.enter);
	assert.equal(await pending, "Discard — nothing is saved");
});

test("Esc, and the Cancel button, close a select prompt with no choice", async () => {
	const esc = dialogHarness();
	const closed = selectPrompt(esc.ctx, "Pick", ["A", "B"], COPY);
	await esc.mounted();
	esc.send(KEYS.escape);
	assert.equal(await closed, undefined);

	const button = dialogHarness();
	const cancelled = selectPrompt(button.ctx, "Pick", ["A", "B"], COPY);
	await button.mounted();
	button.send(KEYS.tab, KEYS.right);
	assert.ok(button.flat().includes("Keep the plan; nothing changes."), "the Cancel button's hint is the caller's");
	button.send(KEYS.enter);
	assert.equal(await cancelled, undefined);
});

test("a select prompt follows the user's keys", async () => {
	const h = dialogHarness({ keybindings: { "tui.select.cancel": "ctrl+q" } });
	const pending = selectPrompt(h.ctx, "Pick", ["A", "B"], COPY);
	await h.mounted();
	assert.ok(h.flat().includes("ctrl+q cancel"), "the key row names the rebound key");
	h.send("\u0011");
	assert.equal(await pending, undefined);
});

test("a confirm prompt is two options with the message as its body; only the first confirms", async () => {
	const copy = { confirm: "Clear the plan", decline: "Keep it", ...COPY };
	const yes = dialogHarness();
	const confirmed = confirmPrompt(yes.ctx, "Clear completed plan?", "The approved plan stays saved.", copy);
	await yes.mounted();
	assert.ok(yes.text().includes("The approved plan stays saved."));
	assert.ok(yes.row("Clear the plan"));
	assert.ok(yes.row("Keep it"));
	yes.send(KEYS.enter);
	assert.equal(await confirmed, true);

	const no = dialogHarness();
	const declined = confirmPrompt(no.ctx, "Clear completed plan?", "m", copy);
	await no.mounted();
	no.send(KEYS.down, KEYS.enter);
	assert.equal(await declined, false);

	const esc = dialogHarness();
	const escaped = confirmPrompt(esc.ctx, "Clear completed plan?", "m", copy);
	await esc.mounted();
	esc.send(KEYS.escape);
	assert.equal(await escaped, false);
});

test("outside the TUI, pi's own select and confirm ask", async () => {
	const asked = [];
	const ctx = {
		mode: "rpc",
		ui: {
			select: async (title, options) => { asked.push(["select", title, options]); return options[1]; },
			confirm: async (title, message) => { asked.push(["confirm", title, message]); return true; },
			custom: async () => { throw new Error("no dialog outside the TUI"); },
		},
	};
	assert.equal(await selectPrompt(ctx, "Pick", ["A", "B"], COPY), "B");
	assert.equal(await confirmPrompt(ctx, "Sure?", "Really.", { confirm: "Yes", decline: "No", ...COPY }), true);
	assert.deepEqual(asked, [["select", "Pick", ["A", "B"]], ["confirm", "Sure?", "Really."]]);
});

test("a dialog that cannot be drawn is reported, and pi's select asks instead", async () => {
	const notices = [];
	const ctx = {
		mode: "tui",
		ui: {
			notify: (message, level) => notices.push({ message, level }),
			select: async (_title, options) => options[0],
			custom: async () => { throw new Error("mount failed"); },
		},
	};
	assert.equal(await selectPrompt(ctx, "Pick", ["A", "B"], COPY), "A");
	assert.deepEqual(notices, [{ message: "Prompt failed: mount failed", level: "error" }]);
});

test("the prompt body width is the dialog's, or the terminal's when that is narrower", () => {
	assert.equal(selectPromptBodyWidth(200), 80);
	assert.equal(selectPromptBodyWidth(70), 66);
});
