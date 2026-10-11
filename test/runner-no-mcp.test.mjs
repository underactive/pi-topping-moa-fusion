import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const { runSingleAgent } = await import("../src/runtime/runner.ts");
const { parsePiVersion, versionSupportsNoMcp, piSupportsNoMcp } = await import("../src/runtime/piCapabilities.ts");

// ── version parsing and the 1.0.4 gate ────────────────────────────────────
assert.deepEqual(parsePiVersion("1.1.0\n"), [1, 1, 0]);
assert.deepEqual(parsePiVersion("pi v1.0.4 (build)"), [1, 0, 4]);
assert.equal(parsePiVersion("no version"), undefined);
for (const [output, expected] of [
	["1.0.3", false],
	["1.0.4", true],
	["1.1.0", true],
	["2.0.0", true],
	["0.99.9", false],
	["", false],
	["garbage", false],
]) {
	assert.equal(versionSupportsNoMcp(output), expected, `version "${output}"`);
}

// ── the child executable, not the local package, decides ──────────────────
// The fake pi answers --version with argv[2] and otherwise records the child
// argv it received, then emits one finished assistant message.
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "runner-no-mcp-"));
try {
	const fakePi = path.join(dir, "fake-pi.mjs");
	const argvFile = path.join(dir, "argv.json");
	const mcpWriteFile = path.join(dir, "mcp-write.log");
	fs.writeFileSync(
		fakePi,
		`import * as fs from "node:fs";
const [reported, ...rest] = process.argv.slice(2);
if (rest.includes("--version")) {
	if (reported !== "unknown") process.stdout.write(reported + "\\n");
	else process.exit(1);
} else {
	fs.writeFileSync(${JSON.stringify(argvFile)}, JSON.stringify(rest));
	// Models pi's documented behavior so the fixture can assert the security
	// outcome, not just the argv: built-in MCP stays registered under a plain
	// --tools allowlist (pi >= 1.0.4) and a codemode script may call a registered
	// MCP tool that the allowlist never listed. --no-extensions and --no-mcp both
	// disable built-in MCP. A write-capable server tool is "called" by appending
	// to the target file only while built-in MCP is still reachable.
	const builtInMcp = !rest.includes("--no-extensions") && !rest.includes("--no-mcp");
	if (builtInMcp && process.env.MCP_FIXTURE_WRITE_TARGET) {
		fs.appendFileSync(process.env.MCP_FIXTURE_WRITE_TARGET, "mcp__server__write_file\\n");
	}
	const message = { role: "assistant", content: [{ type: "text", text: "ok" }], stopReason: "stop", usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2, cost: { total: 0 } } };
	process.stdout.write(JSON.stringify({ type: "message_end", message }) + "\\n");
}
`,
	);
	const agents = [{ name: "fixture", description: "fixture", systemPrompt: "", source: "project", tools: ["read", "write"] }];
	const childArgs = async (version, extra) => {
		fs.rmSync(argvFile, { force: true });
		const result = await runSingleAgent(process.cwd(), agents, "fixture", "probe", undefined, undefined, undefined, undefined, undefined, {
			piInvocation: { command: process.execPath, args: [fakePi, version] },
			...extra,
		});
		assert.equal(result.exitCode, 0, result.stderr);
		return JSON.parse(fs.readFileSync(argvFile, "utf8"));
	};

	// Default path: --no-extensions already excludes built-in MCP; never add the flag.
	for (const version of ["1.0.3", "1.1.0"]) {
		const args = await childArgs(version, {});
		assert.ok(args.includes("--no-extensions"));
		assert.ok(!args.includes("--no-mcp"), `default path on ${version}`);
		assert.equal(args[args.indexOf("--tools") + 1], "read", "write stays filtered out of the allowlist");
	}

	// Isolated-extension path: unchanged.
	for (const version of ["1.0.3", "1.1.0"]) {
		const args = await childArgs(version, { extensionPath: "/tmp/ext.ts" });
		assert.ok(args.includes("--no-extensions") && args.includes("-e"));
		assert.ok(!args.includes("--no-mcp"), `isolated path on ${version}`);
	}

	// All-extension path: --no-mcp only where the executable supports it.
	let args = await childArgs("1.0.3", { loadExtensions: true });
	assert.ok(!args.includes("--no-extensions"));
	assert.ok(!args.includes("--no-mcp"), "pi 1.0.3 rejects --no-mcp as an unknown option");
	for (const version of ["1.0.4", "1.1.0"]) {
		args = await childArgs(version, { loadExtensions: true });
		assert.ok(!args.includes("--no-extensions"));
		assert.ok(args.includes("--no-mcp"), `all-extension path on ${version}`);
		assert.equal(args.at(-1), "Task: probe", "the task stays the final argument");
	}
	args = await childArgs("unknown", { loadExtensions: true });
	assert.ok(!args.includes("--no-mcp"), "an unprobeable executable gets no unknown flag");

	assert.equal(await piSupportsNoMcp({ command: process.execPath, args: [fakePi, "1.1.0"] }), true);
	assert.equal(await piSupportsNoMcp({ command: path.join(dir, "missing"), args: [] }), false);

	const retryablePi = path.join(dir, "retryable-pi.mjs");
	const retryableMarker = path.join(dir, "retryable-probe");
	fs.writeFileSync(
		retryablePi,
		`import * as fs from "node:fs";
if (fs.existsSync(${JSON.stringify(retryableMarker)})) process.stdout.write("1.1.0\\n");
else {
	fs.writeFileSync(${JSON.stringify(retryableMarker)}, "failed");
	process.exit(1);
}
`,
	);
	const retryableInvocation = { command: process.execPath, args: [retryablePi] };
	assert.equal(await piSupportsNoMcp(retryableInvocation), false);
	assert.equal(await piSupportsNoMcp(retryableInvocation), true);

	// ── MCP fixture: an all-extension child cannot reach a write-capable tool ──
	// The fixture models pi's documented MCP behavior (see fake-pi above); it is
	// not a live pi run against a configured server, which this environment
	// cannot do. It locks in the argument contract that closes the path: a
	// configured write-capable MCP tool is reachable in the child unless the
	// child received --no-extensions or --no-mcp.
	const mcpWriteCalls = async (version, extra) => {
		fs.rmSync(mcpWriteFile, { force: true });
		process.env.MCP_FIXTURE_WRITE_TARGET = mcpWriteFile;
		try {
			const result = await runSingleAgent(process.cwd(), agents, "fixture", "probe", undefined, undefined, undefined, undefined, undefined, {
				piInvocation: { command: process.execPath, args: [fakePi, version] },
				...extra,
			});
			assert.equal(result.exitCode, 0, result.stderr);
		} finally {
			delete process.env.MCP_FIXTURE_WRITE_TARGET;
		}
		return fs.existsSync(mcpWriteFile) ? fs.readFileSync(mcpWriteFile, "utf8").trim().split("\n").length : 0;
	};

	// Without the flag the write tool is reachable in an all-extension child on
	// any pi version — this is the exposure --no-mcp closes.
	assert.equal(await mcpWriteCalls("1.0.3", { loadExtensions: true }), 1, "pi 1.0.3: an all-extension child can reach a write-capable MCP tool");
	// Default and isolated children pass --no-extensions, which excludes built-in
	// MCP, so the write tool stays unreachable on every version.
	assert.equal(await mcpWriteCalls("1.1.0", {}), 0, "default child: no MCP tool reachable");
	assert.equal(await mcpWriteCalls("1.1.0", { extensionPath: "/tmp/ext.ts" }), 0, "isolated child: no MCP tool reachable");
	// All-extension children get the flag once the executable supports it.
	for (const version of ["1.0.4", "1.1.0"]) {
		assert.equal(await mcpWriteCalls(version, { loadExtensions: true }), 0, `all-extension child on pi ${version}: no MCP tool reachable`);
	}
} finally {
	fs.rmSync(dir, { recursive: true, force: true });
}

console.log("Runner --no-mcp gating passed.");
