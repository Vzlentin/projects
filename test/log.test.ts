import { existsSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { requestEntry } from "@vzlentin/harness/client";
import type { Host } from "@vzlentin/harness/host";
import { hostDir, MAIN_HOST } from "@vzlentin/harness/hosts";
import { statePaths } from "@vzlentin/harness/protocol";
import * as tool from "@vzlentin/harness/tool";
import type { TSchema } from "typebox";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { type LogApi, type LogToolDefinition, registerLog } from "../pi/log.ts";
import * as logTool from "../src/log-tool.ts";
import { LOG_INDEX_FILE } from "../src/projects/log-index.ts";
import { SQL_REFUSAL } from "../src/projects/log-search.ts";
import { LogReply } from "../src/protocol/project.ts";
import {
	agentTurn,
	answerOf,
	cellResults,
	requests,
	scripts,
	send,
	setUp,
	spawnAs,
	startHost,
	tearDown,
} from "./helpers.ts";

const WORD = "quokkazanzibar";

let host: Host | undefined;

beforeEach(async () => {
	await setUp();
	host = await startHost();
	await agentTurn(`Remember ${WORD}`);
});

afterEach(async () => {
	await host?.close();
	await tearDown();
});

/** The text of the reply to the `log` request `query` of `action`. */
async function logText(action: "search" | "sql", query: string): Promise<string> {
	return Value.Parse(LogReply, await send({ type: "log", action, query })).text;
}

/** The path of the index file of the log of the main host. */
function indexFile(): string {
	return join(statePaths(MAIN_HOST).dir, LOG_INDEX_FILE);
}

/** Adds to the index file a row of `entries` with the text `text`, which only a search with no rebuild can find. */
function plantRow(text: string): void {
	const index = new DatabaseSync(indexFile());

	try {
		index.prepare("INSERT INTO log (source, position, conversation, body) VALUES ('entries', 999999, 1, ?)").run(text);
	} finally {
		index.close();
	}
}

/** A user message of a Pi session with the text `text`. */
function userMessage(text: string) {
	return { role: "user" as const, content: text, timestamp: Date.now() };
}

/** The size and the modification time of the file `name` of the state directory, or undefined when it does not exist. */
function fileStat(dir: string, name: string) {
	const path = join(dir, name);

	if (!existsSync(path)) {
		return undefined;
	}

	const { size, mtimeMs } = statSync(path);

	return { size, mtimeMs };
}

/**
 * The files of the state directory, the size and modification time of the store files, and the schema version,
 * schema and `entries` rows of the store, read with a read-only connection.
 */
function storeSnapshot() {
	const { dir } = statePaths(MAIN_HOST);
	const db = new DatabaseSync(join(dir, "durable.sqlite"), { readOnly: true });

	try {
		const schema = db
			.prepare("SELECT type, name FROM sqlite_master ORDER BY name")
			.all()
			.map((row) => ({ ...row }));

		const version = db.prepare("SELECT version FROM durable_schema").get()?.version;
		const entries = { ...db.prepare("SELECT count(*) AS count, max(id) AS max FROM entries").get() };

		return {
			files: readdirSync(dir).sort(),
			schema,
			version,
			entries,
			db: fileStat(dir, "durable.sqlite"),
			wal: fileStat(dir, "durable.sqlite-wal"),
		};
	} finally {
		db.close();
	}
}

describe("log of the host", { timeout: 30_000 }, () => {
	it("finds an entry of a store of durable schema 3 by a word, sql reads its record, and the store stays as it was", async () => {
		await logText("search", WORD);
		const before = storeSnapshot();
		expect(before.version).toBe(3);

		const text = await logText("search", WORD);
		const id = /^entries:(\d+) \(conversation \d+\): .*quokkazanzibar/m.exec(text)?.[1];
		expect(id).toBeDefined();

		const rows = await logText("sql", `SELECT id, record FROM entries WHERE id = ${id}`);
		const [columns, row, ...rest] = rows.split("\n");
		expect(columns).toBe('["id","record"]');
		expect(row).toContain(WORD);
		expect(rest).toEqual([]);

		expect(storeSnapshot()).toEqual(before);
	});

	it("gives the hits of the memory tool to the host agent, and gives no memory tool to a child", async () => {
		const prompt = `Search ${WORD}`;
		scripts.set(prompt, [{ name: "memory", arguments: { action: "search", query: WORD, limit: 1 } }]);
		await agentTurn(prompt);

		expect(cellResults.get(prompt)).toEqual([expect.stringMatching(/^entries:\d+ \(conversation \d+\): /)]);
		expect(cellResults.get(prompt)?.[0]).not.toContain("\n");
		expect(requests.get(prompt)?.tools).toContain("memory");
		expect(requests.get(prompt)?.sections).not.toHaveProperty("memory");

		const child = await spawnAs("log-test", "Log child", { notify: false });
		await answerOf(child.handle);
		expect(requests.get("Log child")?.tools).toContain("bash");
		expect(requests.get("Log child")?.tools).not.toContain("memory");
	});

	it("refuses each sql query that is not one SELECT statement, and leaves the store as it was", async () => {
		await logText("search", WORD);
		const before = storeSnapshot();
		await logText("sql", "SELECT name FROM sqlite_master");
		await logText("sql", "SELECT * FROM pragma_table_info('entries')");

		const queries = [
			"INSERT INTO entries (id, conversation_id, commit_seq, record) VALUES (999999, 1, 1, '{}')",
			"UPDATE entries SET record = '{}'",
			"DELETE FROM entries",
			"CREATE TABLE x (a)",
			"DROP TABLE entries",
			"ATTACH ':memory:' AS other",
			"PRAGMA user_version = 1",
			"WITH doomed AS (SELECT id FROM entries) DELETE FROM entries WHERE id IN (SELECT id FROM doomed)",
			"SELECT 1; DROP TABLE x",
		];

		for (const query of queries) {
			await expect(logText("sql", query), query).rejects.toThrow(SQL_REFUSAL);
		}

		expect(storeSnapshot()).toEqual(before);
	});

	it("caps the rows of sql, and shows a blob by its size", async () => {
		const rows = await logText(
			"sql",
			"WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n LIMIT 150) SELECT i, zeroblob(3) AS b FROM n",
		);

		const lines = rows.split("\n");

		expect(lines).toHaveLength(102);
		expect(lines[1]).toBe('[1,"<blob 3 bytes>"]');
		expect(lines.at(-1)).toBe("(only the first 100 rows)");
	});

	it("keeps its index between searches, and adds the new entries and session lines", async () => {
		await logText("search", WORD);
		plantRow("plantedwombat");
		expect(await logText("search", "plantedwombat")).toMatch(/^entries:999999 \(conversation 1\): plantedwombat$/);

		await agentTurn("Remember newentryheron");
		expect(await logText("search", "newentryheron")).toMatch(/^entries:\d+ \(conversation \d+\): .*newentryheron/m);

		const session = SessionManager.create(hostDir(MAIN_HOST));
		session.appendMessage(userMessage("sessionlineotter"));
		const file = session.getSessionFile();
		expect(await logText("search", "sessionlineotter")).toMatch(new RegExp(`^${file}:2: .*sessionlineotter`));

		session.appendMessage(userMessage("sessionlinelynx"));
		expect(await logText("search", "sessionlinelynx")).toMatch(new RegExp(`^${file}:3: .*sessionlinelynx`));
		expect(await logText("search", "plantedwombat")).toMatch(/^entries:999999 /);
	});

	it("builds the index file again when it is deleted or bad", async () => {
		await logText("search", WORD);
		plantRow("plantedbadger");
		rmSync(indexFile());

		expect(await logText("search", "plantedbadger")).toBe("No entries match");
		expect(existsSync(indexFile())).toBe(true);
		expect(await logText("search", WORD)).toMatch(/^entries:\d+ /m);

		writeFileSync(indexFile(), "not a database");
		expect(await logText("search", WORD)).toMatch(/^entries:\d+ /m);
	});

	it("answers another request while a search builds its index", async () => {
		const session = SessionManager.create(hostDir(MAIN_HOST));
		session.appendMessage(userMessage("bulkstart"));

		const lines = Array.from({ length: 100_000 }, (_, line) =>
			JSON.stringify({ type: "message", message: userMessage(`bulk line ${line} ${"filler ".repeat(30)}`) }),
		);

		writeFileSync(session.getSessionFile() ?? "", `${lines.join("\n")}\n`, { flag: "a" });
		rmSync(indexFile(), { force: true });

		const done: string[] = [];
		const search = logText("search", "bulk").then(() => done.push("search"));
		await send({ type: "thread", action: "list" });
		done.push("thread");
		await search;

		expect(done).toEqual(["thread", "search"]);
	});

	it("serves no memory request", async () => {
		await expect(requestEntry({ type: "memory", action: "note", text: "x" }, { start: false })).rejects.toThrow(
			'no loaded entry serves request type "memory"',
		);
	});

	it("registers the memory tool in Pi with no hook, and its calls reach the host", async () => {
		/** Each registered tool: its name, and a call of its `execute` with arguments that its parameters check. */
		const tools: {
			name: string;
			call: (args: logTool.LogToolArgs) => ReturnType<LogToolDefinition<TSchema>["execute"]>;
		}[] = [];

		const hooks: string[] = [];

		const pi: LogApi & { on(event: string): void } = {
			registerTool: (definition) => {
				tools.push({
					name: definition.name,
					call: (args) => definition.execute("call-1", Value.Parse(definition.parameters, args), undefined),
				});
			},
			on: (event) => {
				hooks.push(event);
			},
		};

		registerLog(pi, { logTool, tool });
		expect(tools.map((definition) => definition.name)).toEqual(["memory"]);
		expect(hooks).toEqual([]);

		const result = await tools[0]?.call({ action: "search", query: WORD });
		const [content] = result?.content ?? [];
		expect(content?.type === "text" ? content.text : "").toMatch(/^entries:\d+ /);
	});
});
