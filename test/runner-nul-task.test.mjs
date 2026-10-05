import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

if (process.argv.some((arg) => arg.startsWith("Task: "))) process.exit(0);

const { runSingleAgent } = await import("../src/runtime/runner.ts");
const { trackedProcesses } = await import("../src/runtime/processPool.ts");
const { isFailedResult, getResultOutput, getFinalOutput } = await import("../src/runtime/results.ts");
const { looksLikePlan } = await import("../src/moa/planlessRetry.ts");

const agents = [
	{
		name: "runner-nul-fixture",
		description: "fixture",
		systemPrompt: "You are a fixture.",
		source: "project",
		tools: ["read"],
	},
];

const nulTaskResult = await runSingleAgent(
	process.cwd(),
	agents,
	"runner-nul-fixture",
	"add a retry flag\u0000tail",
	undefined,
	undefined,
	undefined,
);
assert.equal(nulTaskResult.exitCode, 1);
assert.equal(nulTaskResult.stopReason, "error");
assert.ok(isFailedResult(nulTaskResult));
assert.match(nulTaskResult.errorMessage ?? "", /NUL/);
assert.match(nulTaskResult.stderr, /NUL/);
assert.match(getResultOutput(nulTaskResult), /NUL/);
assert.equal(nulTaskResult.messages.length, 0);
assert.equal(nulTaskResult.task, "add a retry flag\u0000tail");
assert.equal(trackedProcesses.size, 0);
assert.equal(
	!isFailedResult(nulTaskResult) &&
		!nulTaskResult.cancelled &&
		!looksLikePlan(getFinalOutput(nulTaskResult.messages)),
	false,
	"failed NUL task slot is not re-queued for planless retry",
);

const spawnThrowResult = await runSingleAgent(
	process.cwd(),
	agents,
	"runner-nul-fixture",
	"spawn guard probe",
	undefined,
	undefined,
	undefined,
	"test/model\u0000bad",
);
assert.ok(isFailedResult(spawnThrowResult));
assert.equal(spawnThrowResult.stopReason, "error");
assert.match(spawnThrowResult.errorMessage ?? "", /^Failed to spawn subprocess \(ERR_INVALID_ARG_VALUE\)/);
assert.ok(spawnThrowResult.stderr.includes(spawnThrowResult.errorMessage ?? ""));
assert.equal(trackedProcesses.size, 0);

const tmpRoot = os.tmpdir();
const leftoverPrompts = fs
	.readdirSync(tmpRoot)
	.filter((name) => name.startsWith("pi-topping-moa-fusion-"))
	.flatMap((dirName) => {
		const dirPath = path.join(tmpRoot, dirName);
		try {
			return fs
				.readdirSync(dirPath)
				.filter((file) => file === "prompt-runner-nul-fixture.md")
				.map((file) => path.join(dirPath, file));
		} catch {
			return [];
		}
	});
assert.equal(leftoverPrompts.length, 0, "temp prompt file cleaned up after synchronous spawn throw");

const runner = fs.readFileSync(path.resolve(import.meta.dirname, "../src/runtime/runner.ts"), "utf8");
const nulGuardAt = runner.indexOf('task.includes("\\0")');
const tempWriteAt = runner.indexOf("writePromptToTempFile(agent.name");
assert.ok(nulGuardAt > 0 && nulGuardAt < tempWriteAt, "NUL guard runs before temp prompt write");
assert.match(runner, /try \{\s*proc = spawn\(/);

console.log("runner-nul-task tests passed");
