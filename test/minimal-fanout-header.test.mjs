import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";

const root = path.resolve(import.meta.dirname, "..");
const source = (file) => readFileSync(path.join(root, file), "utf8");

assert.match(
	source("src/moa/orchestration.ts"),
	/minimalFanoutHeader:\s*loadMoaConfig\(\)\.minimalFanoutHeader/,
	"plan runs pass the saved minimal header setting to the widget",
);
assert.match(
	source("src/opinion/runOpinion.ts"),
	/minimalFanoutHeader:\s*settings\.minimalFanoutHeader/,
	"opinion runs pass the saved minimal header setting to the widget",
);
assert.match(
	source("src/debate/runDebate.ts"),
	/minimalFanoutHeader:\s*settings\.minimalFanoutHeader/,
	"debate runs pass the saved minimal header setting to the widget",
);

console.log("Minimal fan-out header wiring tests passed.");
