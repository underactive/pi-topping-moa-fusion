import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

const { deriveMoaProgramStatus, ProgramStatusBridge } = await import("../src/ui/programStatus.ts");

const makeActivity = (overrides = {}) => ({
	piRunActive: false,
	inFlight: false,
	engaged: false,
	...overrides,
});
const moa = (status) => ({ owner: "moa", status });

assert.deepEqual(deriveMoaProgramStatus(makeActivity({ piRunActive: true, engaged: true })), { owner: "pi" });
assert.deepEqual(
	deriveMoaProgramStatus(makeActivity({ piRunActive: true, awaitingUser: false })),
	{ owner: "pi" },
	"pi retains status ownership when nothing waits for the user",
);
assert.deepEqual(
	deriveMoaProgramStatus(makeActivity({ piRunActive: true, inFlight: true, awaitingUser: true })),
	moa({ state: "blocked", kind: "question", message: "MoA Fusion is waiting for you" }),
	"a questionnaire or plan review waiting for the user takes precedence over an active pi turn",
);
assert.deepEqual(
	deriveMoaProgramStatus(makeActivity({ awaitingUser: true })),
	moa({ state: "blocked", kind: "question", message: "MoA Fusion is waiting for you" }),
	"a user wait reports Blocked even without other MoA activity",
);
assert.deepEqual(
	deriveMoaProgramStatus(makeActivity({
		inFlight: true,
		engaged: true,
		widget: { waiting: true, phase: "Verify" },
	})),
	moa({ state: "working", message: "MoA Fusion · Verify" }),
	"in-flight work stays Working even if a widget is paused",
);
assert.deepEqual(
	deriveMoaProgramStatus(makeActivity({ engaged: true, widget: { waiting: true } })),
	moa({ state: "blocked", kind: "question", message: "MoA Fusion is waiting for you" }),
);
assert.deepEqual(
	deriveMoaProgramStatus(makeActivity({ engaged: true, widget: { waiting: false, phase: "Verify" } })),
	moa({ state: "working", message: "MoA Fusion · Verify" }),
);
assert.deepEqual(deriveMoaProgramStatus(makeActivity({ engaged: true })), { owner: "yield" });
assert.deepEqual(deriveMoaProgramStatus(makeActivity()), { owner: "none" });
assert.deepEqual(
	deriveMoaProgramStatus(makeActivity({ inFlight: true, title: "Criteria generation" })),
	moa({ state: "working", message: "Criteria generation" }),
);
assert.deepEqual(
	deriveMoaProgramStatus(makeActivity({ inFlight: true })),
	moa({ state: "working", message: "MoA Fusion" }),
);

const desired = moa({ state: "working", message: "MoA Fusion · Plan" });
const reports = [];
const bridge = new ProgramStatusBridge({ refreshMs: 1_000, restingGraceMs: 1_000, piReportSettleMs: 500 });
bridge.sync(desired, undefined, 0);
assert.deepEqual(reports, [], "an unattached bridge is inert");
bridge.attach({ setProgramStatus: (status) => reports.push(status) });
bridge.sync(desired, undefined, 0);
assert.deepEqual(reports, [{ state: "working", message: "MoA Fusion · Plan", app: "pi" }]);
bridge.sync(desired, undefined, 100);
assert.equal(reports.length, 1, "same status is deduplicated inside the refresh interval");
bridge.sync(desired, undefined, 1_000);
assert.equal(reports.length, 2, "owned working status is refreshed after the interval");
bridge.sync(moa({ state: "working", message: "MoA Fusion · Synthesize" }), undefined, 1_100);
assert.equal(reports.length, 3, "a changed message is written immediately");

bridge.notePiReport(2_000);
bridge.sync(desired, undefined, 2_000);
bridge.sync(desired, undefined, 2_100);
assert.equal(reports.length, 5, "each sync reasserts MoA status during pi's settle window");
bridge.sync(desired, undefined, 2_500);
assert.equal(reports.length, 5, "normal dedup resumes at the settle-window boundary");

const beforeDone = reports.length;
bridge.sync({ owner: "none" }, "Session complete", 3_000);
bridge.sync({ owner: "none" }, "Session complete", 3_999);
assert.equal(reports.length, beforeDone, "finished is delayed until the resting grace elapses");
bridge.sync({ owner: "none" }, "Session complete", 4_000);
assert.deepEqual(reports.at(-1), { state: "done", app: "pi", message: "Session complete" });
bridge.sync({ owner: "none" }, "Session complete", 5_000);
assert.equal(reports.length, beforeDone + 1, "finished is emitted only once");

const returning = [];
const returningBridge = new ProgramStatusBridge({ restingGraceMs: 1_000 });
returningBridge.attach({ setProgramStatus: (status) => returning.push(status) });
returningBridge.sync(desired, undefined, 0);
returningBridge.sync({ owner: "none" }, undefined, 100);
returningBridge.sync(desired, undefined, 900);
returningBridge.sync({ owner: "none" }, undefined, 1_000);
returningBridge.sync({ owner: "none" }, undefined, 1_999);
assert.equal(returning.some((status) => status.state === "done"), false, "new MoA work cancels the resting grace");
returningBridge.sync({ owner: "none" }, undefined, 2_000);
assert.equal(returning.at(-1).state, "done");

const neverOwned = [];
const neverOwnedBridge = new ProgramStatusBridge({ restingGraceMs: 0 });
neverOwnedBridge.attach({ setProgramStatus: (status) => neverOwned.push(status) });
neverOwnedBridge.sync({ owner: "none" }, undefined, 0);
assert.deepEqual(neverOwned, [], "a bridge that never owned status does not report done");

const resumedReports = [];
const resumedBridge = new ProgramStatusBridge();
resumedBridge.attach({ setProgramStatus: (status) => resumedReports.push(status) });
resumedBridge.sync(moa({ state: "blocked", kind: "question", message: "Waiting" }), undefined, 0);
resumedBridge.sync({ owner: "pi" }, undefined, 1);
assert.deepEqual(
	resumedReports.at(-1),
	{ state: "working", app: "pi" },
	"returning to an active pi turn clears the bridge's blocked status immediately",
);

const piTakesOver = [];
const takeoverBridge = new ProgramStatusBridge({ restingGraceMs: 0 });
takeoverBridge.attach({ setProgramStatus: (status) => piTakesOver.push(status) });
takeoverBridge.sync(desired, undefined, 0);
takeoverBridge.sync({ owner: "pi" }, undefined, 1);
takeoverBridge.sync({ owner: "none" }, undefined, 2);
assert.equal(piTakesOver.some((status) => status.state === "done"), false, "pi taking over releases MoA ownership");
assert.equal(piTakesOver.length, 1, "a normal Working handoff does not duplicate pi's status");

const yielded = [];
const yieldingBridge = new ProgramStatusBridge({ restingGraceMs: 0 });
yieldingBridge.attach({ setProgramStatus: (status) => yielded.push(status) });
yieldingBridge.sync(desired, undefined, 0);
yieldingBridge.sync({ owner: "yield" }, undefined, 1);
yieldingBridge.sync({ owner: "none" }, undefined, 2);
assert.equal(yielded.at(-1).state, "done", "yield preserves MoA ownership");

const resetReports = [];
const resetBridge = new ProgramStatusBridge({ restingGraceMs: 0 });
resetBridge.attach({ setProgramStatus: (status) => resetReports.push(status) });
resetBridge.sync(desired, undefined, 0);
resetBridge.reset();
resetBridge.sync({ owner: "none" }, undefined, 1);
assert.equal(resetReports.length, 1, "reset forgets ownership without writing");

const throwingBridge = new ProgramStatusBridge();
throwingBridge.attach({ setProgramStatus: () => { throw new Error("terminal gone"); } });
assert.doesNotThrow(() => throwingBridge.sync(desired, undefined, 0));

console.log("program status tests passed.");
