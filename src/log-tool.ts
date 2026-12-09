/**
 * The `memory` tool: a read-only search of the log of the host, with its description, its schema and its runner, which
 * the host and the Pi extension register. The runner sends the `log` request to the host.
 */
import type * as Durable from "@earendil-works/pi-durable";
import type { Extension } from "@earendil-works/pi-durable";
import { type DurableScope, NO_ABORT, type ToolScope } from "@vzlentin/harness/tool";
import type * as TypeBox from "typebox";
import type { Static, TSchema } from "typebox";
import { Value } from "typebox/value";
import { LOG_EXTENSION, LogReply } from "./protocol/project.ts";
import { type ProjectRequest, replyOf } from "./protocol/requests.ts";

export const LOG_TOOL_DESCRIPTION = `Search the log of this host: the entries of all its conversations, in \`durable.sqlite\`, and the Pi sessions of its directory. It changes nothing in them.
- search: the entries and the session lines that match the FTS5 query \`query\`, best first, at most \`limit\` (default 20). Each hit is \`entries:<id> (conversation <id>): <snippet>\` or \`<session file>:<line>: <snippet>\`.
- sql: the rows of \`query\`, one SELECT statement on \`durable.sqlite\`, at most 100 rows: the column names, then one JSON line for each row. The table \`entries\` has \`id\`, \`conversation_id\`, \`head\`, \`commit_seq\` and \`record\` (JSON).`;

/** The schemas of the `memory` tool, built with the caller's TypeBox. */
export function logToolSchemas(typebox: Pick<typeof TypeBox, "Type">) {
	const { Type: T } = typebox;

	return {
		parameters: T.Object({
			action: T.Union([T.Literal("search"), T.Literal("sql")], { description: "What to do" }),
			query: T.String({ description: "search: the FTS5 query; sql: one SELECT statement" }),
			limit: T.Optional(T.Integer({ minimum: 1, description: "search: the most hits, 20 by default" })),
		}),
	};
}

type LogSchemas = ReturnType<typeof logToolSchemas>;

export type LogToolArgs = Static<LogSchemas["parameters"]>;

/** What a call of the `memory` tool gets from its adapter: `send` sends the `log` request to the host. */
export type LogScope = Pick<DurableScope, "send"> & Pick<ToolScope, "signal">;

/** The `memory` tool, as the host and the Pi extension register it. */
export type LogTool<P extends TSchema> = {
	readonly name: string;
	readonly label: string;
	readonly description: string;
	readonly parameters: P;
	readonly run: (args: Static<P>, scope: LogScope) => Promise<string>;
};

/** The `memory` tool, given to `adapt`. */
export function logTool<R>(
	typebox: Pick<typeof TypeBox, "Type">,
	adapt: (tool: LogTool<LogSchemas["parameters"]>) => R,
): R {
	const { parameters } = logToolSchemas(typebox);

	return adapt({ name: "memory", label: "Memory", description: LOG_TOOL_DESCRIPTION, parameters, run: sendLogCall });
}

/** Runs one call of the `memory` tool: it sends the `log` request to the host, and gives the text of its reply. */
async function sendLogCall(args: LogToolArgs, scope: LogScope): Promise<string> {
	const reply = await scope.send(logRequest(args), scope.signal ?? NO_ABORT);

	return replyOf(LogReply, reply, "log text").text;
}

/** The request of the host for one call of the `memory` tool. */
function logRequest(args: LogToolArgs): Extract<ProjectRequest, { type: "log" }> {
	const { action, query } = args;

	switch (action) {
		case "search":
			return args.limit === undefined
				? { type: "log", action, query }
				: { type: "log", action, query, limit: args.limit };
		case "sql":
			return { type: "log", action, query };
		default:
			throw new Error(`Unknown action: ${String(action)}`);
	}
}

/**
 * The pi-durable extension with the `memory` tool. Its requests have no request ID, so a call that a restart
 * interrupts does not run again.
 */
export function logToolExtension(
	durable: typeof Durable,
	typebox: Pick<typeof TypeBox, "Type">,
	scope: Pick<DurableScope, "send">,
): Extension {
	const tool = logTool(typebox, (log) =>
		durable.defineTool({
			name: log.name,
			description: log.description,
			parameters: log.parameters,
			replay: "unsafe",
			async execute(args, _api, context) {
				// pi-durable has validated the arguments, but keeps the fields that the tool does not have, which the
				// requests of the host refuse, and its types do not narrow TypeBox schemas.
				const known = Value.Clean(log.parameters, structuredClone(args));

				if (!Value.Check(log.parameters, known)) throw new Error(`Invalid ${log.name} arguments`);
				const text = await log.run(known, { send: scope.send, signal: context.abortSignal });

				return { output: [{ type: "text", text }] };
			},
		}),
	);

	return durable.defineExtension({ name: LOG_EXTENSION, tools: [tool] });
}
