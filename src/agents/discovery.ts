/**
 * Agent discovery and configuration.
 * The per-file and per-directory loading and the upward `.pi/agents` walk live in
 * `@underactive/pi-topping-primitives/process` (ported from pi's subagent example); this module
 * keeps moa-fusion's user-then-project layering and its thinking-level check.
 */

import * as path from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import {
	type AgentDefinition,
	type AgentFileOptions,
	findNearestProjectAgentsDir,
	loadAgentsFromDir,
	parseAgentFile as parsePackageAgentFile,
} from "@underactive/pi-topping-primitives/process";
import { isThinkingLevel, type ThinkingLevel } from "../shared/modelRefs.ts";

export type AgentScope = "user" | "project" | "both";

export type AgentConfig = AgentDefinition<"user" | "project", ThinkingLevel>;

export interface AgentDiscoveryResult {
	agents: AgentConfig[];
	projectAgentsDir: string | null;
}

/**
 * An unrecognized level is dropped rather than forwarded: `--thinking` on the child process
 * would reject it and fail the whole agent run.
 */
const AGENT_FILE_OPTIONS: AgentFileOptions<ThinkingLevel> = Object.freeze({
	parseThinking: (raw: string) => (isThinkingLevel(raw) ? raw : undefined),
});

/** Parse a single agent markdown file into an `AgentConfig`, or `undefined` if malformed/unreadable. */
export function parseAgentFile(filePath: string, source: "user" | "project"): AgentConfig | undefined {
	return parsePackageAgentFile(filePath, source, AGENT_FILE_OPTIONS);
}

export function discoverAgents(cwd: string, scope: AgentScope): AgentDiscoveryResult {
	const userDir = path.join(getAgentDir(), "agents");
	const projectAgentsDir = findNearestProjectAgentsDir(cwd);

	const userAgents = scope === "project" ? [] : loadAgentsFromDir(userDir, "user", AGENT_FILE_OPTIONS);
	const projectAgents =
		scope === "user" || !projectAgentsDir ? [] : loadAgentsFromDir(projectAgentsDir, "project", AGENT_FILE_OPTIONS);

	const agentMap = new Map<string, AgentConfig>();

	for (const agent of userAgents) agentMap.set(agent.name, agent);
	for (const agent of projectAgents) agentMap.set(agent.name, agent);

	return { agents: Array.from(agentMap.values()), projectAgentsDir };
}
