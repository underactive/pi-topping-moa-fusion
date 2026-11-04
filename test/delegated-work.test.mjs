import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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
	asyncLaunchIds,
	completedRunIds,
	DelegatedWorkTracker,
	SUBAGENT_NOTIFY_CUSTOM_TYPE,
} = await import("../src/planning/delegatedWork.ts");

assert.deepEqual(asyncLaunchIds("subagent", { details: { mode: "single", results: [], asyncId: "async-1" } }, false), ["async-1"]);
assert.deepEqual(asyncLaunchIds("subagent", { details: { mode: "workflow", results: [], runId: "run-2" } }, false), ["run-2"]);
assert.deepEqual(asyncLaunchIds("subagent", { details: { mode: "management", results: [], asyncId: "manage" } }, false), []);
assert.deepEqual(asyncLaunchIds("subagent", { details: { mode: "single", results: [{ id: 1 }], asyncId: "foreground" } }, false), []);
assert.deepEqual(asyncLaunchIds("subagent", { details: { mode: "single", results: [], asyncId: "error" } }, true), []);
assert.deepEqual(asyncLaunchIds("other", { details: { mode: "single", results: [], asyncId: "other" } }, false), []);

const notice = {
	role: "custom",
	customType: SUBAGENT_NOTIFY_CUSTOM_TYPE,
	details: { runs: [{ runId: "async-1", workflowRunId: "workflow-1" }, { runId: "run-2" }] },
};
assert.deepEqual(completedRunIds(notice), ["async-1", "workflow-1", "run-2"]);
assert.deepEqual(completedRunIds({ ...notice, role: "user" }), []);

const tracker = new DelegatedWorkTracker();
tracker.noteLaunch(["async-1", "run-2", "async-1"]);
assert.deepEqual(tracker.outstanding().sort(), ["async-1", "run-2"]);
tracker.noteMessage(notice);
assert.deepEqual(tracker.outstanding(), []);

tracker.noteLaunch(["workflow-1", "run-2"]);
tracker.reconcile([
	{ type: "message", customType: SUBAGENT_NOTIFY_CUSTOM_TYPE, details: { runs: [{ runId: "workflow-1" }] } },
	{ type: "custom_message", customType: SUBAGENT_NOTIFY_CUSTOM_TYPE, details: { runs: [{ runId: "workflow-1" }, { workflowRunId: "run-2" }] } },
]);
assert.deepEqual(tracker.outstanding(), [], "branch reconciliation handles notices without message_end");
tracker.noteLaunch(["left"]);
tracker.reset();
assert.deepEqual(tracker.outstanding(), []);
console.log("Delegated-work tracker tests passed.");
