import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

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

const root = fileURLToPath(new URL("..", import.meta.url));

test("the generated dialogs and the runtime resolve the same react copy", () => {
	const generatedReact = import.meta.resolve("react", pathToFileURL(join(root, "src/ui/generated/moa/settings.ts")).href);
	const runtimeReact = import.meta.resolve("react", pathToFileURL(join(root, "node_modules/@underactive/pi-topping-opentui/dist/index.js")).href);
	assert.equal(generatedReact, runtimeReact, "generated files must resolve the runtime's react, not a second copy");
});

test("@types/react is present for the generated files", () => {
	const pkg = JSON.parse(readFileSync(join(root, "node_modules/@types/react/package.json"), "utf8"));
	assert.ok(pkg.version.startsWith("19."), "generated files need @types/react 19 to typecheck");
});
