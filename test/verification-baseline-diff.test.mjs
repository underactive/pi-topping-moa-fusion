import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (!process.execArgv.includes("--experimental-transform-types")) {
	try {
		execFileSync(process.execPath, ["--experimental-transform-types", fileURLToPath(import.meta.url)], { stdio: "inherit" });
	} catch (err) {
		process.exit(err.status ?? 1);
	}
	process.exit(0);
}

const { captureImplementationDiff, resolveHeadCommit } = await import("../src/moa/verifyGate.ts");

// Keep the developer's git config (signing, colour, diff drivers) out of the
// scratch repos; captureImplementationDiff inherits process.env.
const tempRoot = mkdtempSync(path.join(tmpdir(), "moa-baseline-diff-test-"));
const emptyConfig = path.join(tempRoot, "gitconfig");
writeFileSync(emptyConfig, "");
process.env.GIT_CONFIG_GLOBAL = emptyConfig;
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CEILING_DIRECTORIES = tempRoot;

const git = (cwd, ...args) => execFileSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "-c", "commit.gpgsign=false", ...args], { cwd, encoding: "utf8" });
const lockfile = (version) => JSON.stringify({ packages: Object.fromEntries(Array.from({ length: 1500 }, (_, i) => [`node_modules/pkg-${i}`, { version, resolved: `https://registry.example/pkg-${i}-${version}.tgz` }])) }, null, 2);

try {
	let gitAvailable = true;
	try { execFileSync("git", ["--version"]); } catch { gitAvailable = false; }
	if (!gitAvailable) {
		console.log("skipping verification-baseline-diff: git is not installed");
	} else {
		const repo = path.join(tempRoot, "repo");
		execFileSync("git", ["init", "-q", "-b", "main", repo]);
		writeFileSync(path.join(repo, "package.json"), '{\n  "name": "demo",\n  "version": "1.4.0"\n}\n');
		writeFileSync(path.join(repo, "package-lock.json"), lockfile("1.4.0"));
		writeFileSync(path.join(repo, "README.md"), "# Demo\n");
		writeFileSync(path.join(repo, "CHANGELOG.md"), "# Changelog\n");
		git(repo, "add", ".");
		git(repo, "commit", "-q", "-m", "initial");

		// Approval: the handoff records HEAD as a full commit id.
		const baseline = await resolveHeadCommit(repo);
		assert.match(baseline, /^[0-9a-f]{40}$/);
		assert.equal(baseline, git(repo, "rev-parse", "HEAD").trim());

		// Implementation: a new branch, a commit, then uncommitted and untracked work.
		git(repo, "checkout", "-q", "-b", "pi-1.5.0");
		writeFileSync(path.join(repo, "package.json"), '{\n  "name": "demo",\n  "version": "1.5.0"\n}\n');
		writeFileSync(path.join(repo, "package-lock.json"), lockfile("1.5.0"));
		git(repo, "commit", "-q", "-am", "feat: Move to 1.5.0");
		writeFileSync(path.join(repo, "CHANGELOG.md"), "# Changelog\n\n- Moved to 1.5.0.\n");
		writeFileSync(path.join(repo, "HANDOFF.md"), "notes\n");

		// ── With the baseline, committed work is visible ─────────────────────
		const evidence = await captureImplementationDiff(repo, baseline);
		assert.match(evidence, new RegExp(`approval-time baseline commit ${baseline}`));
		assert.match(evidence, /Commits since the baseline[^\n]*:\n[0-9a-f]{40} feat: Move to 1\.5\.0/);
		const changed = evidence.match(/Changed tracked files[^\n]*:\n([\s\S]*?)\n\n/)[1].split("\n");
		assert.deepEqual(changed.sort(), ["M\tCHANGELOG.md", "M\tpackage-lock.json", "M\tpackage.json"]);
		assert.doesNotMatch(evidence, /README\.md/, "an untouched file stays out of the changed-file list");
		assert.match(evidence, /Untracked files:\nHANDOFF\.md/);
		// The committed package.json hunk survives; the >64 KB lockfile is named, not inlined.
		assert.match(evidence, /\+  "version": "1\.5\.0"/);
		assert.match(evidence, /\+- Moved to 1\.5\.0\./);
		assert.match(evidence, /patches omitted to stay under 64 KB[^\n]*: package-lock\.json/);
		assert.doesNotMatch(evidence, /pkg-1499-1\.5\.0\.tgz/);
		assert.ok(Buffer.byteLength(evidence) < 80 * 1024, "the evidence stays inside the verifier task budget");

		// ── Without a baseline it falls back to HEAD and says what is missing ─
		const legacy = await captureImplementationDiff(repo);
		assert.match(legacy, /Comparison base: HEAD \([0-9a-f]{40}\) — no approval-time baseline commit was recorded/);
		assert.match(legacy, /committed are NOT shown/);
		assert.match(legacy, /M\tCHANGELOG\.md/);
		assert.doesNotMatch(legacy, /M\tpackage\.json/, "HEAD-based evidence cannot see the commit");

		// A baseline that no longer exists, or a malformed one, falls back the same way.
		assert.match(await captureImplementationDiff(repo, "f".repeat(40)), new RegExp(`baseline commit ${"f".repeat(40)} is no longer in the repository`));
		// An option-shaped value is never handed to git as an argument.
		const injected = path.join(tempRoot, "injected");
		assert.match(await captureImplementationDiff(repo, `--output=${injected}`), /baseline commit \(malformed\) is no longer/);
		assert.equal(existsSync(injected), false);

		// A clean tree at the baseline reports that nothing changed.
		const clean = path.join(tempRoot, "clean");
		execFileSync("git", ["init", "-q", "-b", "main", clean]);
		writeFileSync(path.join(clean, "a.txt"), "a\n");
		git(clean, "add", ".");
		git(clean, "commit", "-q", "-m", "a");
		assert.match(await captureImplementationDiff(clean, await resolveHeadCommit(clean)), /\(no changes detected against the baseline\)$/);

		// ── Outside a repository there is no evidence and no baseline ────────
		const plain = path.join(tempRoot, "plain");
		mkdirSync(plain);
		assert.equal(await resolveHeadCommit(plain), undefined);
		assert.equal(await captureImplementationDiff(plain, baseline), null);
	}
} finally {
	rmSync(tempRoot, { recursive: true, force: true });
}
