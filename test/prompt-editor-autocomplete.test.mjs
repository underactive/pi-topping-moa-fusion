import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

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

const { listRepoPaths, resolveFdPath, showPromptEditor, walkRepoPaths } = await import("../src/ui/promptEditor.ts");
const { dialogHarness, KEYS } = await import("./helpers/opentui-dialog.mjs");
const fixture = mkdtempSync(path.join(tmpdir(), "moa-prompt-editor-"));

try {
	mkdirSync(path.join(fixture, "src"));
	mkdirSync(path.join(fixture, "node_modules", "dep"), { recursive: true });
	mkdirSync(path.join(fixture, ".git"));
	writeFileSync(path.join(fixture, "README.md"), "readme");
	writeFileSync(path.join(fixture, "alpha.ts"), "alpha");
	writeFileSync(path.join(fixture, "apple.ts"), "apple");
	writeFileSync(path.join(fixture, "src", "alpha.ts"), "nested alpha");
	writeFileSync(path.join(fixture, "node_modules", "dep", "index.js"), "dep");
	writeFileSync(path.join(fixture, ".git", "HEAD"), "ref");

	// The directory walk lists files relative to the root, skipping .git and node_modules, and respects the cap.
	assert.deepEqual(walkRepoPaths(fixture), ["README.md", "alpha.ts", "apple.ts", "src/alpha.ts"]);
	assert.equal(walkRepoPaths(fixture, 2).length, 2, "the walk stops at the cap");

	// Whichever lister answers (fd or the walk), the repo's files are what `@name` searches.
	const listed = await listRepoPaths(fixture);
	for (const expected of ["README.md", "alpha.ts", "apple.ts", "src/alpha.ts"]) assert.ok(listed.includes(expected), `${expected} is listed`);
	assert.ok(!listed.some((p) => p.startsWith("node_modules/")), "dependencies are not offered");

	const mount = async (prefill) => {
		const h = dialogHarness({ cwd: fixture });
		const pending = showPromptEditor(h.ctx, "Prompt", prefill);
		await h.mounted();
		return { h, pending };
	};

	// `@` opens the repo search; Tab completes the first match into the buffer.
	{
		const { h, pending } = await mount();
		assert.deepEqual({ ...h.options().blocked }, { kind: "question", message: "MoA Fusion is waiting for you" });
		h.send("@REA");
		assert.match(h.text(), /@REA — fd search · tab completes/);
		assert.match(h.text(), /▸ README\.md/, "the match is offered");
		h.send(KEYS.tab);
		assert.doesNotMatch(h.text(), /fd search/, "the search closes once completed");
		h.send(KEYS.enter);
		assert.equal(await pending, "README.md", "Tab completes the path into the buffer");
	}

	// A nested path completes from the working directory.
	{
		const { h, pending } = await mount();
		h.send("@src/a", KEYS.tab, KEYS.enter);
		assert.equal(await pending, "src/alpha.ts");
	}

	// Several matches are listed; Esc cancels the prompt.
	{
		const { h, pending } = await mount();
		h.send("@a");
		const frame = h.text();
		assert.match(frame, /alpha\.ts/);
		assert.match(frame, /apple\.ts/);
		h.send(KEYS.escape);
		assert.equal(await pending, undefined, "Esc cancels the prompt");
	}

	// Prefill appears in the editor and Enter submits what is typed.
	{
		const { h, pending } = await mount("prefilled text");
		assert.match(h.text(), /prefilled text/, "prefill must appear in the editor");
		h.send(KEYS.escape);
		await pending;
	}
	{
		const { h, pending } = await mount();
		h.send("submit this", KEYS.enter);
		assert.equal(await pending, "submit this", "Enter submits editor text");
	}

	// Shift+Enter and Ctrl+J (pi's default newline keys) add a line rather than submit.
	{
		const { h, pending } = await mount();
		h.send("one", "\u001b[13;2u", "two", "\n", "three", KEYS.enter);
		assert.equal(await pending, "one\ntwo\nthree");
	}

	// The editor follows rebound submit, newline and cancel keys, and its key row names them.
	{
		const h = dialogHarness({
			cwd: fixture,
			keybindings: { "tui.input.submit": "ctrl+s", "tui.input.newLine": ["enter", "shift+enter"], "tui.select.cancel": "ctrl+q" },
		});
		const pending = showPromptEditor(h.ctx, "Prompt");
		await h.mounted();
		const legend = h.flat();
		assert.match(legend, /ctrl\+s submit/);
		assert.match(legend, /enter\/shift\+enter newline/);
		assert.match(legend, /ctrl\+q cancel/);
		h.send("first", KEYS.enter, "second");
		h.send(KEYS.escape);
		assert.match(h.text(), /second/, "Esc no longer cancels");
		h.send("\u0013"); // ctrl+s
		assert.equal(await pending, "first\nsecond", "Enter added a line and ctrl+s submitted");

		const again = dialogHarness({ cwd: fixture, keybindings: { "tui.select.cancel": "ctrl+q" } });
		const cancelled = showPromptEditor(again.ctx, "Prompt");
		await again.mounted();
		again.send("draft", "\u0011"); // ctrl+q
		assert.equal(await cancelled, undefined, "ctrl+q cancels");
	}

	// At 80x24 the editor keeps its buttons and legend on screen.
	{
		const h = dialogHarness({ cwd: fixture, rows: 24, columns: 80 });
		const pending = showPromptEditor(h.ctx, "Prompt", "some text");
		await h.mounted();
		assert.ok(h.lines(80).length <= 24, "fits 24 rows");
		h.send("@a");
		assert.ok(h.lines(80).length <= 24, "fits 24 rows with the search open");
		assert.match(h.text(80), /Submit\s+Cancel/);
		h.send(KEYS.escape);
		await pending;
	}

	// A line wider than the box wraps at word boundaries instead of being cut at the right edge.
	{
		const h = dialogHarness({ cwd: fixture, rows: 24, columns: 80 });
		const words = Array.from({ length: 30 }, (_, i) => `word${i}`);
		const pending = showPromptEditor(h.ctx, "Prompt");
		await h.mounted();
		h.send(words.join(" "));
		const frame = h.text(80);
		for (const word of words) assert.match(frame, new RegExp(`\\b${word}\\b`), `${word} is drawn, not clipped`);
		assert.match(frame, /line 1 of 1/, "wrapping does not add buffer lines");
		h.send(KEYS.enter);
		assert.equal(await pending, words.join(" "), "the submitted text has no inserted line breaks");
	}

	// Outside TUI mode pi's own editor is used.
	{
		let customCalled = false;
		const value = await showPromptEditor({
			mode: "rpc",
			cwd: fixture,
			ui: {
				custom: () => { customCalled = true; },
				editor: async () => "fallback value",
			},
		}, "Prompt");
		assert.equal(value, "fallback value", "Non-TUI mode must retain ui.editor behavior");
		assert.equal(customCalled, false, "Non-TUI mode must not open a dialog");
	}

	const fdPath = resolveFdPath();
	assert.ok(typeof fdPath === "string" || fdPath === null, "fd lookup must never throw");
} finally {
	rmSync(fixture, { recursive: true, force: true });
}

console.log("Prompt editor tests passed.");
