import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import * as client from "@vzlentin/harness/client";
import * as protocol from "@vzlentin/harness/protocol";
import * as tool from "@vzlentin/harness/tool";
import { describe, expect, it } from "vite-plus/test";
import { registerLog } from "../pi/log.ts";
import { registerProject } from "../pi/project.ts";
import * as logTool from "../src/log-tool.ts";
import * as projectTool from "../src/project-tool.ts";
import * as projectProtocol from "../src/protocol/project.ts";
import * as requests from "../src/protocol/requests.ts";

/** The fields of a registered Pi tool that the test reads. */
type Registered = Pick<ToolDefinition, "name" | "exposure" | "namespace">;

describe("the tools of the Pi extension", () => {
	it("registers parley, item, repository and memory in the codemode namespace projects", () => {
		const registered: { name: string; exposure: unknown; namespace: unknown }[] = [];

		const keep = (definition: Registered) => {
			registered.push({ name: definition.name, exposure: definition.exposure, namespace: definition.namespace });
		};

		registerProject(
			{ registerTool: keep, on: () => () => undefined },
			{ client, projectProtocol, projectTool, protocol, requests, tool },
		);
		registerLog({ registerTool: keep }, { logTool, tool });

		const namespace = {
			name: "projects",
			description: "Project parleys, work items, repositories, and host-log search",
		};

		expect(registered).toEqual(
			["parley", "item", "repository", "memory"].map((name) => ({ name, exposure: "codemode", namespace })),
		);
	});
});
