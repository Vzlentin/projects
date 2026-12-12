/**
 * The `memory` tool of a Pi session, in the `projects` namespace of `codemode`: the read-only search of the log of the
 * session's host.
 */
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type Static, type TSchema, Type } from "typebox";
import type { Projects } from "./index.ts";
import { PROJECTS_NAMESPACE } from "./project.ts";

/** A tool of Pi whose `execute` uses only the ID of the call, the arguments and the signal. */
export type LogToolDefinition<P extends TSchema> = Omit<ToolDefinition<P, undefined>, "execute"> & {
	execute(
		toolCallId: string,
		params: Static<P>,
		signal: AbortSignal | undefined,
	): ReturnType<ToolDefinition<P, undefined>["execute"]>;
};

/** What `registerLog` uses of the API of Pi: the tool, and no hook. */
export type LogApi = { registerTool<P extends TSchema>(tool: LogToolDefinition<P>): void };

/** Registers the `memory` tool, whose calls go to the host as `log` requests. */
export function registerLog(pi: LogApi, projects: Pick<Projects, "logTool" | "tool">): void {
	const { logTool, tool } = projects;

	logTool.logTool({ Type }, (log) =>
		pi.registerTool({
			name: log.name,
			label: log.label,
			description: log.description,
			parameters: log.parameters,
			exposure: "codemode",
			namespace: PROJECTS_NAMESPACE,
			// Each call has its own connection, so calls at the same time can reach the host out of order.
			executionMode: "sequential",
			async execute(_toolCallId, args, signal) {
				const text = await log.run(args, { send: tool.sendToHost, signal });

				return { content: [{ type: "text", text }], details: undefined };
			},
		}),
	);
}
