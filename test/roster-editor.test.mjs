import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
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

const tempRoot = mkdtempSync(path.join(tmpdir(), "roster-editor-test-"));
const agentDir = path.join(tempRoot, "agent");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

try {
	process.env.PI_CODING_AGENT_DIR = agentDir;
	mkdirSync(agentDir, { recursive: true });
	const settingsPath = path.join(agentDir, "mf-plan", "settings.json");

	const { openRosterManagerDialog } = await import("../src/ui/moa-dialogs.ts");
	const { dialogHarness, KEYS } = await import("./helpers/opentui-dialog.mjs");

	const levels = ["off", "low", "medium", "high"];
	const models = [
		{ ref: { provider: "test", id: "opus" }, levels },
		{ ref: { provider: "test", id: "haiku" }, levels },
	];
	// The host's level for a model none was picked for: medium, as the session runs at.
	const defaultLevelFor = (_ref, offered) => (offered.includes("medium") ? "medium" : offered[0]);
	const open = async (rosters, onChange) => {
		const h = dialogHarness();
		const pending = openRosterManagerDialog(h.ctx, models, rosters, onChange, defaultLevelFor);
		await h.mounted();
		return { h, pending };
	};

	// Journey 1: create a roster, assign two proposers and all three roles, save —
	// the list shows the complete roster and publishes the change.
	{
		const published = [];
		const { h, pending } = await open([], (rosters) => published.push(structuredClone(rosters)));
		assert.match(h.text(), /MOA FUSION: AGENT ROSTERS/);
		assert.match(h.text(), /Create roster/);
		h.send(KEYS.enter); // Create roster → the name prompt
		assert.match(h.text(), /ROSTER NAME/);
		h.send("Core5", KEYS.enter);
		assert.match(h.text(), /AGENT ROSTER: CORE5/);
		for (const label of ["Proposer 1", "Proposer 2", "Proposer 3", "Proposer 4", "Proposer 5", "Synthesizer", "Implementer", "Verifier", "Save roster", "Rename", "Cancel"]) {
			assert.match(h.text(), new RegExp(label), `${label} must render in the slot editor`);
		}
		assert.doesNotMatch(h.text(), /Delete/, "a new roster has nothing to delete");
		assert.match(h.row("Proposer 1"), /\(none\)/);

		// Proposer 1 → opus (filtered), at the host's default level.
		h.send(KEYS.enter);
		assert.match(h.text(), /PROPOSER 1 — CHOOSE A MODEL AND THINKING LEVEL/);
		h.send("/", "op", KEYS.enter); // filter, then close the filter
		h.send(KEYS.enter, KEYS.enter); // Thinking pane, confirm
		assert.match(h.row("Proposer 1"), /test\/opus \(thinking: medium\)/);

		// Proposer 2 → haiku with thinking high.
		h.send(KEYS.down, KEYS.enter, "/", "ha", KEYS.enter, KEYS.tab, KEYS.down, KEYS.enter);
		assert.match(h.row("Proposer 2"), /test\/haiku \(thinking: high\)/);

		// Roles: synthesizer, implementer, verifier take the picker's first model.
		h.send(KEYS.down, KEYS.down, KEYS.down, KEYS.down, KEYS.enter, KEYS.enter, KEYS.enter); // Synthesizer: open, Thinking pane, confirm
		h.send(KEYS.down, KEYS.enter, KEYS.enter, KEYS.enter); // Implementer
		h.send(KEYS.down, KEYS.enter, KEYS.enter, KEYS.enter); // Verifier
		assert.match(h.row("Synthesizer"), /test\/opus \(thinking: medium\)/);
		assert.match(h.row("Verifier"), /test\/opus \(thinking: medium\)/);

		// Save: back at the list, the roster appears with its role count and summary.
		h.send(KEYS.tab, KEYS.enter);
		assert.match(h.text(), /Core5/);
		assert.match(h.row("Core5"), /5 roles assigned/);
		assert.match(h.text(), /P: opus, haiku · S: opus · I: opus · V: opus/);

		// Back leaves the manager with the saved roster.
		h.send(KEYS.escape);
		const expected = [{
			name: "Core5",
			proposers: [
				{ ref: { provider: "test", id: "opus" }, thinking: "medium" },
				{ ref: { provider: "test", id: "haiku" }, thinking: "high" },
			],
			synthesizer: { ref: { provider: "test", id: "opus" }, thinking: "medium" },
			implementer: { ref: { provider: "test", id: "opus" }, thinking: "medium" },
			verifier: { ref: { provider: "test", id: "opus" }, thinking: "medium" },
		}];
		assert.deepEqual(await pending, expected);
		assert.deepEqual(published, [expected], "Save roster must publish the completed roster immediately");
		assert.equal(existsSync(settingsPath), false, "persistence remains the caller's responsibility");
	}

	// Journey 2: saving an incomplete roster is refused with a readiness notice; cancelling discards the draft.
	{
		const { h, pending } = await open([]);
		h.send(KEYS.enter, "Draft1", KEYS.enter); // Create roster, name it
		h.send(KEYS.enter, KEYS.enter, KEYS.enter); // Proposer 1: the first model
		h.send(KEYS.tab, KEYS.enter); // try to save with one proposer and no roles
		assert.match(h.text(), /A roster needs 1 more proposer, a synthesizer, an implementer and a verifier\./);
		assert.match(h.text(), /AGENT ROSTER: DRAFT1/, "a refused save must stay in the editor");
		h.send(KEYS.escape); // cancel → draft discarded
		assert.match(h.text(), /Create roster/);
		h.send(KEYS.escape); // Back
		assert.deepEqual(await pending, []);
	}

	// Journey 3: Backspace clears a slot in the editor.
	{
		const { h, pending } = await open([]);
		h.send(KEYS.enter, "Bksp1", KEYS.enter);
		h.send(KEYS.enter, KEYS.enter, KEYS.enter);
		assert.match(h.row("Proposer 1"), /test\/opus/);
		h.send(KEYS.backspace);
		assert.match(h.row("Proposer 1"), /\(none\)/, "backspace must clear the selected slot");
		h.send(KEYS.escape, KEYS.escape);
		assert.deepEqual(await pending, []);
	}

	// Journey 4: rename is staged through the name prompt.
	{
		const { h, pending } = await open([]);
		h.send(KEYS.enter, "New1", KEYS.enter);
		h.send(KEYS.tab, KEYS.right, KEYS.enter); // buttons → Rename
		assert.match(h.text(), /ROSTER NAME/);
		h.send(KEYS.backspace, "2", KEYS.enter); // New1 → New2
		assert.match(h.text(), /AGENT ROSTER: NEW2/, "the editor title shows the renamed draft");
		h.send(KEYS.escape, KEYS.escape);
		assert.deepEqual(await pending, []);
	}

	// Journey 5: editing an existing roster; deletion is staged behind a confirm,
	// and a declined confirm returns to the editor.
	{
		const existing = [{
			name: "Core5",
			proposers: [
				{ ref: { provider: "test", id: "opus" }, thinking: "medium" },
				{ ref: { provider: "test", id: "haiku" }, thinking: "low" },
			],
			synthesizer: { ref: { provider: "test", id: "opus" }, thinking: "high" },
			implementer: { ref: { provider: "test", id: "haiku" }, thinking: "medium" },
			verifier: { ref: { provider: "test", id: "opus" }, thinking: "off" },
		}];
		const published = [];
		const { h, pending } = await open(existing, (rosters) => published.push(structuredClone(rosters)));
		assert.match(h.row("Core5"), /5 roles assigned/);
		h.send(KEYS.enter); // edit Core5
		// The editor restores the saved assignments, including per-slot thinking, and shows every slot.
		assert.match(h.row("Proposer 1"), /test\/opus \(thinking: medium\)/);
		assert.match(h.row("Proposer 2"), /test\/haiku \(thinking: low\)/);
		assert.match(h.row("Proposer 3"), /\(none\)/, "a saved roster's empty proposer slots are editable");
		assert.match(h.row("Synthesizer"), /thinking: high/);
		assert.match(h.row("Verifier"), /thinking: off/);
		assert.match(h.text(), /Delete/, "existing rosters can be deleted");

		h.send(KEYS.tab, KEYS.right, KEYS.right, KEYS.enter); // buttons → Delete
		assert.match(h.text(), /DELETE AGENT ROSTER\?/);
		h.send("n");
		assert.match(h.text(), /AGENT ROSTER: CORE5/, "a declined delete returns to the editor");
		h.send(KEYS.tab, KEYS.right, KEYS.right, KEYS.enter, "y");
		assert.match(h.text(), /Create roster/, "a confirmed delete returns to the list");
		assert.doesNotMatch(h.text(), /Core5/);
		h.send(KEYS.escape);
		assert.deepEqual(await pending, []);
		assert.deepEqual(published, [[]], "confirmed deletion must publish immediately");
		assert.equal(existsSync(settingsPath), false);
	}

	console.log("Roster editor tests passed.");
} finally {
	if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
	rmSync(tempRoot, { recursive: true, force: true });
}
