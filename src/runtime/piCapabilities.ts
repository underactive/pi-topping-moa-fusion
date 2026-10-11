/**
 * Capability probing for the pi executable a child process will actually run.
 * The local `@earendil-works/pi-coding-agent` VERSION export describes the
 * package this extension was built against, not the host (or `pi` on PATH)
 * that `getPiInvocation()` spawns, so flag support is probed on the executable.
 */

import { execFile } from "node:child_process";

export interface PiInvocation {
	command: string;
	args: string[];
}

/** `--no-mcp` first ships in pi 1.0.4; 1.0.3 rejects it as an unknown option. */
const NO_MCP_MIN_VERSION = [1, 0, 4] as const;
const VERSION_PROBE_TIMEOUT_MS = 10_000;

export function parsePiVersion(output: string): [number, number, number] | undefined {
	const match = /(\d+)\.(\d+)\.(\d+)/.exec(output);
	if (!match) return undefined;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function versionAtLeast(version: readonly number[], minimum: readonly number[]): boolean {
	for (let i = 0; i < minimum.length; i++) {
		const diff = (version[i] ?? 0) - minimum[i];
		if (diff !== 0) return diff > 0;
	}
	return true;
}

export function versionSupportsNoMcp(output: string): boolean {
	const version = parsePiVersion(output);
	return version !== undefined && versionAtLeast(version, NO_MCP_MIN_VERSION);
}

const noMcpSupport = new Map<string, Promise<boolean>>();

function probeVersion(invocation: PiInvocation): Promise<string> {
	return new Promise((resolve) => {
		try {
			execFile(
				invocation.command,
				[...invocation.args, "--version"],
				{ timeout: VERSION_PROBE_TIMEOUT_MS, windowsHide: true, encoding: "utf-8" },
				(error, stdout, stderr) => resolve(error ? "" : `${stdout}\n${stderr}`),
			);
		} catch {
			resolve("");
		}
	});
}

/**
 * Whether the executable behind `invocation` accepts `--no-mcp`. An executable
 * whose version cannot be determined is treated as unsupported, because an
 * unknown flag would make the child exit instead of run. Only determined
 * results are cached per executable for the life of the process.
 */
export function piSupportsNoMcp(invocation: PiInvocation): Promise<boolean> {
	const key = JSON.stringify([invocation.command, invocation.args]);
	let cached = noMcpSupport.get(key);
	if (!cached) {
		cached = probeVersion(invocation).then((output) => {
			if (parsePiVersion(output) === undefined) noMcpSupport.delete(key);
			return versionSupportsNoMcp(output);
		});
		noMcpSupport.set(key, cached);
	}
	return cached;
}
