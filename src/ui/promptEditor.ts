/**
 * Prompt editor — the generated `PromptEditor` dialog over a prefilled buffer:
 * Enter submits, shift+enter adds a line, esc cancels, and `@name` searches the
 * repo's file paths (Tab completes the first match). The paths come from pi's
 * bundled `fd` when there is one, else from a walk of the working directory.
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";

import { getAgentDir, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import { openPromptEditorDialog } from "./moa-dialogs.ts";

let fdPath: string | null | undefined;

/** Find pi's bundled fd binary, then a compatible binary available on PATH. */
export function resolveFdPath(): string | null {
	if (fdPath !== undefined) return fdPath;

	try {
		const bundledPath = join(getAgentDir(), "bin", process.platform === "win32" ? "fd.exe" : "fd");
		if (existsSync(bundledPath)) return fdPath = bundledPath;

		for (const command of ["fd", "fdfind"]) {
			if (spawnSync(command, ["--version"], { stdio: "ignore" }).status === 0) return fdPath = command;
		}
	} catch {
		// Path lookup is an optional enhancement; the directory walk still works.
	}

	return fdPath = null;
}

/** The most paths the `@name` search is given; a larger repo is cut, not stalled on. */
export const MAX_REPO_PATHS = 4000;
/** How long fd may take before the walk takes over. */
const FD_TIMEOUT_MS = 2000;
/** Directories neither lister enters, with or without a `.gitignore` saying so. */
const SKIPPED_DIRECTORIES = new Set([".git", "node_modules"]);

function runFd(fd: string, cwd: string): Promise<string[] | undefined> {
	return new Promise((resolve) => {
		let child: ReturnType<typeof spawn>;
		try {
			const excludes = [...SKIPPED_DIRECTORIES].flatMap((dir) => ["--exclude", dir]);
			child = spawn(fd, ["--type", "f", "--hidden", ...excludes, "--color", "never", "--max-results", String(MAX_REPO_PATHS)], {
				cwd,
				stdio: ["ignore", "pipe", "ignore"],
			});
		} catch {
			resolve(undefined);
			return;
		}
		let out = "";
		const timer = setTimeout(() => {
			child.kill();
			resolve(undefined);
		}, FD_TIMEOUT_MS);
		child.stdout?.on("data", (chunk: Buffer | string) => {
			out += chunk.toString();
		});
		child.on("error", () => {
			clearTimeout(timer);
			resolve(undefined);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve(code === 0 ? out.split("\n").filter(Boolean).map((p) => p.replace(/^\.\//, "")).sort() : undefined);
		});
	});
}

/** Files under `root` as paths relative to it, breadth first, skipping `.git` and `node_modules`. */
export function walkRepoPaths(root: string, limit = MAX_REPO_PATHS): string[] {
	const paths: string[] = [];
	const queue = [root];
	while (queue.length > 0 && paths.length < limit) {
		const dir = queue.shift()!;
		let entries: import("node:fs").Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
			const full = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (!SKIPPED_DIRECTORIES.has(entry.name)) queue.push(full);
			} else if (entry.isFile()) {
				paths.push(relative(root, full).split("\\").join("/"));
				if (paths.length >= limit) break;
			}
		}
	}
	return paths.sort();
}

/** The repo's file paths for the editor's `@name` search, relative to `cwd`. */
export async function listRepoPaths(cwd: string): Promise<string[]> {
	const fd = resolveFdPath();
	if (fd) {
		const found = await runFd(fd, cwd);
		if (found) return found;
	}
	return walkRepoPaths(cwd);
}

/** Open the prompt editor. In TUI mode it is the generated dialog; elsewhere pi's own editor. */
export async function showPromptEditor(ctx: ExtensionContext, title: string, prefill?: string): Promise<string | undefined> {
	if (ctx.mode !== "tui") return ctx.ui.editor(title, prefill);
	return openPromptEditorDialog(ctx, title, prefill, await listRepoPaths(ctx.cwd));
}
