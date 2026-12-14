/**
 * The `log` requests: a read-only search of the log of the host. `search` reads the index of `log-index.ts`, and `sql`
 * reads the `entries` of `durable.sqlite` on its own read-only connection. Neither writes to the store.
 */
import { join } from "node:path";
import { DatabaseSync, type SQLOutputValue, type StatementSync } from "node:sqlite";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { EntryHandles } from "@vzlentin/harness/entry-api";
import type { LogReply } from "../protocol/project.ts";
import type { ProjectRequest } from "../protocol/requests.ts";
import { type LogHit, searchLogIndex } from "./log-index.ts";
import { DURABLE_FILE } from "./project-store.ts";

/** The most hits of a `search` that gives no `limit`. */
const SEARCH_LIMIT = 20;

/** The most rows of a `sql` reply. */
const SQL_ROW_LIMIT = 100;

/** The error of a `sql` query that is not one `SELECT` statement. */
export const SQL_REFUSAL = "The sql action accepts only one SELECT statement";

/** A `log` request. */
type LogRequest = Extract<ProjectRequest, { type: "log" }>;

/** What a `log` request uses of the host: its state directory, its directory and Pi's settings for it. */
type LogHost = Pick<EntryHandles, "stateDir" | "cwd" | "settings">;

/** Answers `request` from the state directory of `host`. */
export async function answerLog(request: LogRequest, host: LogHost): Promise<LogReply> {
	if (request.action === "search") return { text: await search(host, request.query, request.limit) };

	const store = new DatabaseSync(join(host.stateDir, DURABLE_FILE), { readOnly: true });

	try {
		return { text: sql(store, request.query) };
	} finally {
		store.close();
	}
}

/**
 * The rows of `entries` and the lines of the Pi sessions of the host directory that match the FTS5 query `query`, best
 * first, one line each: `entries:<id> (conversation <id>): <snippet>` or `<session file>:<line>: <snippet>`.
 */
async function search(host: LogHost, query: string, limit = SEARCH_LIMIT): Promise<string> {
	const hits = await searchLogIndex({
		stateDir: host.stateDir,
		sessions: SessionManager.create(host.cwd, host.settings.getSessionDir()).getSessionDir(),
		cwd: host.cwd,
		query,
		limit,
	});

	if (hits.length === 0) return "No entries match";

	return hits.map((hit) => `${pointer(hit)}: ${flat(hit.text)}`).join("\n");
}

/** Where `hit` is: `entries:<id> (conversation <id>)` or `<session file>:<line>`. */
function pointer(hit: LogHit): string {
	return hit.source === "entries" ? `entries:${hit.id} (conversation ${hit.conversation})` : `${hit.file}:${hit.line}`;
}

/** `text` on one line. */
function flat(text: string): string {
	return text.replace(/\s*\n\s*/g, " ");
}

/**
 * The rows of `query`: the names of its columns, then each row as one JSON line, at most `SQL_ROW_LIMIT` rows. It fails
 * with `SQL_REFUSAL` unless `query` is one `SELECT` or `WITH` statement that gives columns.
 */
function sql(store: DatabaseSync, query: string): string {
	const statement = selectStatement(store, query);
	statement.setReturnArrays(true);
	const lines = [JSON.stringify(statement.columns().map((column) => column.name))];
	let rows = 0;

	for (const row of statement.iterate()) {
		if (rows === SQL_ROW_LIMIT) {
			lines.push(`(only the first ${SQL_ROW_LIMIT} rows)`);
			break;
		}

		// With `setReturnArrays(true)`, each row is the array of the values of its columns, in their order.
		lines.push(JSON.stringify(Object.values(row).map(cell)));
		rows++;
	}

	return lines.join("\n");
}

/** `query` as a statement, when it is one `SELECT` or `WITH` statement that gives columns. */
export function selectStatement(store: DatabaseSync, query: string): StatementSync {
	const statement = store.prepare(query);
	const { sourceSQL } = statement;
	const one = query.startsWith(sourceSQL) && query.slice(sourceSQL.length).trim() === "";

	if (!one || !/^\s*(?:SELECT|WITH)\b/i.test(sourceSQL) || statement.columns().length === 0) {
		throw new Error(SQL_REFUSAL);
	}

	return statement;
}

/** `value` as JSON: a blob gives its size only. */
function cell(value: SQLOutputValue): Exclude<SQLOutputValue, Uint8Array> {
	return value instanceof Uint8Array ? `<blob ${value.byteLength} bytes>` : value;
}
