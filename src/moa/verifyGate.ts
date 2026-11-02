/**
 * Deterministic script gate + working-tree diff for the verification phase.
 *
 * The read-only verifier subprocess cannot run tests itself (it is spawned with
 * the same `--tools read,grep,find,ls` + read-only env handshake as every other
 * planning agent), so the orchestrator runs the project's own check/lint/test
 * scripts in the parent process and hands the results to the verifier as
 * evidence. `captureImplementationDiff` likewise runs in the parent — never in
 * the read-only subprocess — so a git diff of what the implementer changed can
 * be attached to the verifier task. It diffs from the approval-time baseline
 * commit (`resolveHeadCommit`, recorded on the handoff), so work the
 * implementer committed is still visible to the verifier.
 *
 * The gate (`discoverVerifyScripts`/`runVerifyScript`) is ported nearly verbatim
 * from the sibling pi-topping-persona-audit's `src/verify.ts`, with a local
 * `tail` and a local result type so it carries no persona-audit dependencies.
 * It runs AFTER the read-only verifier's mutation-tripwire check, because
 * `npm test` can legitimately write snapshots/coverage and must not trip a
 * false "verifier modified the working tree" alarm.
 */

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

/** Preferred script discovery order. */
const SCRIPT_ORDER = ["check", "lint", "test"] as const;

const SCRIPT_TIMEOUT_MS = 5 * 60_000;
const OUTPUT_TAIL_CHARS = 4_000;

/** Keep the trailing `maxChars` of long output, prefixing an ellipsis when cut. */
function tail(text: string, maxChars: number): string {
	const trimmed = text.trim();
	return trimmed.length > maxChars ? `…${trimmed.slice(-maxChars)}` : trimmed;
}

export interface VerifyResult {
	script: string;
	command: string;
	status: "pass" | "fail";
	exitCode: number;
	relevantOutput: string;
}

/** Discover which of check/lint/test exist in package.json#scripts, in that order. */
export async function discoverVerifyScripts(cwd: string): Promise<string[]> {
	let raw: string;
	try {
		raw = await readFile(`${cwd}/package.json`, "utf-8");
	} catch {
		return [];
	}

	let scripts: Record<string, unknown>;
	try {
		const pkg = JSON.parse(raw) as { scripts?: Record<string, unknown> };
		scripts = pkg.scripts && typeof pkg.scripts === "object" ? pkg.scripts : {};
	} catch {
		return [];
	}

	return SCRIPT_ORDER.filter((name) => typeof scripts[name] === "string");
}

/** Run one discovered verification script via `npm run <script>`. Never throws. */
export async function runVerifyScript(cwd: string, script: string, signal?: AbortSignal): Promise<VerifyResult> {
	const command = `npm run ${script}`;
	try {
		const { stdout, stderr } = await execFileAsync("npm", ["run", script], {
			cwd,
			encoding: "utf-8",
			timeout: SCRIPT_TIMEOUT_MS,
			maxBuffer: 16 * 1024 * 1024,
			signal,
		});
		return {
			script,
			command,
			status: "pass",
			exitCode: 0,
			relevantOutput: tail(`${stdout}\n${stderr}`, OUTPUT_TAIL_CHARS),
		};
	} catch (error) {
		const err = error as { code?: number; stdout?: string; stderr?: string; message?: string };
		return {
			script,
			command,
			status: "fail",
			exitCode: typeof err.code === "number" ? err.code : 1,
			relevantOutput: tail(`${err.stdout ?? ""}\n${err.stderr ?? ""}`, OUTPUT_TAIL_CHARS) || (err.message ?? "unknown error"),
		};
	}
}

const DIFF_MAX_BYTES = 64 * 1024;
/** Diff flags that keep user git config (color, external diff drivers) out of the evidence. */
const DIFF_FLAGS = ["--no-color", "--no-ext-diff"];

const FULL_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** True for a full SHA-1 or SHA-256 commit id, the only form a handoff stores. */
export function isFullCommitOid(value: unknown): value is string {
	return typeof value === "string" && FULL_OID_RE.test(value);
}

async function runGit(cwd: string, args: string[]): Promise<string | null> {
	try {
		const { stdout } = await execFileAsync("git", args, {
			cwd,
			encoding: "utf-8",
			maxBuffer: 16 * 1024 * 1024,
			// A background read: skip the optional index refresh so a concurrent git
			// command in the user's shell never trips over our index.lock.
			env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
		});
		return stdout;
	} catch {
		return null;
	}
}

/**
 * Full commit id of HEAD, recorded on the implementation handoff at approval
 * so verification can diff everything that changed since — including commits.
 * Undefined outside a git repo, on an unborn branch, or when git is missing.
 */
export async function resolveHeadCommit(cwd: string): Promise<string | undefined> {
	const oid = (await runGit(cwd, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]))?.trim();
	return isFullCommitOid(oid) ? oid : undefined;
}

/**
 * Keep whole per-file patches, smallest first, until the byte budget is spent,
 * so one large generated file (a lockfile, a snapshot) cannot crowd every other
 * file's patch out of the verifier task. Returns the omitted paths.
 */
function packPatch(patch: string, maxBytes: number): { text: string; omitted: string[] } {
	const files = patch.split(/^(?=diff --git )/m).filter((chunk) => chunk.trim());
	const bySize = files
		.map((chunk, index) => ({ chunk, index, bytes: Buffer.byteLength(chunk, "utf-8") }))
		.sort((a, b) => a.bytes - b.bytes);
	const kept = new Set<number>();
	const omitted: string[] = [];
	let used = 0;
	for (const file of bySize) {
		if (used + file.bytes <= maxBytes) {
			kept.add(file.index);
			used += file.bytes;
		} else {
			omitted.push(file.chunk.match(/^diff --git "?a\/(.*?)"? "?b\//)?.[1] ?? "(unknown path)");
		}
	}
	// Restore git's path order for the kept patches.
	return { text: files.filter((_, index) => kept.has(index)).join("").trim(), omitted };
}

/**
 * Best-effort git evidence for the verifier task, diffed from the approval-time
 * `baselineCommit` to the working tree so committed and uncommitted work both
 * show. Without a usable baseline (an older handoff, or a commit that no longer
 * exists) it falls back to HEAD and says so, because committed work is then
 * invisible. Returns null outside a git repo. The diff includes any edits that
 * predate approval, so the verifier task caveats it as a pointer to what moved
 * rather than proof of what this implementation changed.
 */
export async function captureImplementationDiff(cwd: string, baselineCommit?: string): Promise<string | null> {
	const head = await resolveHeadCommit(cwd);
	if (!head) return null; // not a git repo, unborn branch, or git unavailable

	const baselineUsable = isFullCommitOid(baselineCommit)
		&& (await runGit(cwd, ["rev-parse", "--verify", "--quiet", `${baselineCommit}^{commit}`])) !== null;
	const base = baselineUsable ? baselineCommit! : "HEAD";

	const sections: string[] = [];
	if (baselineUsable) {
		sections.push(`Comparison base: approval-time baseline commit ${base} (HEAD is now ${head}). Everything below covers commits made since approval as well as uncommitted edits, so a tracked file missing from the changed-file list is unchanged since the baseline.`);
		const commits = await runGit(cwd, ["log", "--no-color", "--format=%H %s", `${base}..HEAD`]);
		if (commits?.trim()) sections.push(`Commits since the baseline (git log ${base}..HEAD):\n${commits.trim()}`);
	} else {
		const reason = baselineCommit
			? `the recorded baseline commit ${isFullCommitOid(baselineCommit) ? baselineCommit : "(malformed)"} is no longer in the repository`
			: "no approval-time baseline commit was recorded";
		sections.push(`Comparison base: HEAD (${head}) — ${reason}. Changes the implementer committed are NOT shown here, so an absent or clean diff does not mean nothing was implemented.`);
	}

	const nameStatus = await runGit(cwd, ["diff", ...DIFF_FLAGS, "--name-status", base]);
	if (nameStatus === null) return sections.join("\n\n");
	if (nameStatus.trim()) sections.push(`Changed tracked files (git diff ${base} --name-status):\n${nameStatus.trim()}`);

	const untracked = await runGit(cwd, ["ls-files", "--others", "--exclude-standard"]);
	if (untracked?.trim()) sections.push(`Untracked files:\n${untracked.trim()}`);

	const { text, omitted } = packPatch((await runGit(cwd, ["diff", ...DIFF_FLAGS, base])) ?? "", DIFF_MAX_BYTES);
	if (text || omitted.length > 0) {
		const omittedNote = omitted.length > 0
			? ` — patches omitted to stay under 64 KB (they are still listed above; read the live files): ${omitted.join(", ")}`
			: "";
		sections.push(`Diff (git diff ${base})${omittedNote}:\n${text || "(every patch omitted for size)"}`);
	}
	if (!nameStatus.trim() && !untracked?.trim()) sections.push(`(no changes detected against ${baselineUsable ? "the baseline" : "HEAD"})`);
	return sections.join("\n\n");
}
