import { readdirSync, readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { request, requestEntry } from "@vzlentin/harness/client";
import { entriesPath } from "@vzlentin/harness/entries";
import { MAIN_HOST } from "@vzlentin/harness/hosts";
import { onLines, statePaths } from "@vzlentin/harness/protocol";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { PROJECTS_PROTOCOL_VERSION } from "../src/projects/index.ts";
import { ParleyAsks, RuleList } from "../src/protocol/project.ts";
import { StoreFile } from "../src/protocol/store-file.ts";
import { createHost, newHost, send, setUp, startHost, tearDown } from "./helpers.ts";

/** The request lines of a client of an older protocol, with only the required keys of their snapshot branches. */
const OLDER_LINES = [
	{ type: "item", action: "add", caller: "cli", title: "Older client" },
	{ type: "item", action: "list" },
	{ type: "rule", action: "list" },
];

/** The replies of the main host to raw request lines, sent in order on one connection. */
function rawReplies(lines: readonly object[]): Promise<unknown[]> {
	const socket = createConnection(statePaths(MAIN_HOST).socket);
	const replies: unknown[] = [];

	return new Promise((resolveReplies, rejectReplies) => {
		socket.once("error", rejectReplies);
		onLines(socket, (reply) => {
			replies.push(JSON.parse(reply));

			if (replies.length === lines.length) {
				socket.destroy();
				resolveReplies(replies);
			}
		});
		socket.write(lines.map((line) => `${JSON.stringify(line)}\n`).join(""));
	});
}

beforeEach(setUp);

afterEach(tearDown);

describe("the projects entry", () => {
	it("gives its protocol version in hello and serves the rule requests when entries.json names it", async () => {
		const host = await startHost();

		try {
			const hello = await request({ type: "hello", version: 0, external: true }, { start: false });
			expect(hello?.entries.projects).toBe(PROJECTS_PROTOCOL_VERSION);

			const rules = await requestEntry({ type: "rule", action: "list" }, { start: false });
			expect(Value.Parse(RuleList, rules)).toEqual({ rules: [] });

			await expect(requestEntry({ type: "watch-project" }, { start: false })).rejects.toThrow(
				'no loaded entry serves request type "watch-project"',
			);
		} finally {
			await host.close();
		}
	});

	it("serves a client of an older protocol that sends only the required keys", async () => {
		const host = await startHost();

		try {
			const [hello, added, items, rules] = await rawReplies([{ type: "hello", version: 0 }, ...OLDER_LINES]);

			expect(hello).toMatchObject({ ok: true, value: { entries: { projects: 1 } } });
			expect(added).toMatchObject({ ok: true, value: { id: 1, title: "Older client", state: "open" } });
			expect(items).toMatchObject({ ok: true, value: { items: [{ id: 1, title: "Older client" }] } });
			expect(rules).toMatchObject({ ok: true, value: { rules: [] } });
		} finally {
			await host.close();
		}
	});

	it("is not loaded when entries.json does not name it", async () => {
		await writeFile(entriesPath(), "{}");
		const host = await startHost();

		try {
			const hello = await request({ type: "hello", version: 0, external: true }, { start: false });
			expect(hello?.entries.projects).toBeUndefined();

			await expect(requestEntry({ type: "rule", action: "list" }, { start: false })).rejects.toThrow(
				'no loaded entry serves request type "rule"',
			);

			for (const type of ["memory", "log"]) {
				await expect(requestEntry({ type, action: "search", query: "x" }, { start: false })).rejects.toThrow(
					`no loaded entry serves request type "${type}"`,
				);
			}
		} finally {
			await host.close();
		}
	});

	it("keeps the project store in the project_ tables of durable.sqlite, and leaves store.json as it is", async () => {
		const person = { id: 1, name: "Sam" };

		const files = [
			["store-valid", JSON.stringify({ ...Value.Create(StoreFile), persons: [person] })],
			["store-broken", "{"],
		] as const;

		for (const [name, text] of files) {
			await createHost(name);
			const { dir, store } = statePaths(name);
			await mkdir(dir, { recursive: true });
			await writeFile(store, text);
			const host = await startHost(name);

			try {
				expect(await send({ type: "person", action: "list" }, name)).toEqual({ persons: [] });
				expect(await send({ type: "person", action: "add", name: "Ann" }, name)).toEqual({ id: 1, name: "Ann" });
				expect(readdirSync(dir).filter((file) => file.startsWith("project"))).toEqual([]);
			} finally {
				await host.close();
			}

			expect(readFileSync(store, "utf8")).toBe(text);
			const db = new DatabaseSync(join(dir, "durable.sqlite"), { readOnly: true });

			try {
				const tables = db
					.prepare(
						"SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'project!_%' ESCAPE '!' ORDER BY name",
					)
					.all();

				expect(tables.map((table) => table.name)).toEqual([
					"project_edge",
					"project_item",
					"project_message",
					"project_parley",
					"project_person",
					"project_repository",
					"project_rule",
					"project_thread",
					"project_thread_person",
				]);
			} finally {
				db.close();
			}
		}
	});

	it("gives a new parley an ID that no ask names, also when the project store starts empty beside old asks", async () => {
		const name = "parley-ids";
		const old = { slug: "old-queue", title: "Old queue", goal: "Clear the queue." };
		let host = await newHost(name);

		try {
			await send({ type: "ask", action: "round", caller: "pi-1", parley: old, asks: [{ title: "Old" }] }, name);
		} finally {
			await host.close();
		}

		// The asks stay in the document of the host, and the project store starts with no parley.
		const db = new DatabaseSync(join(statePaths(name).dir, "durable.sqlite"));

		try {
			db.exec("DELETE FROM project_parley; DELETE FROM sqlite_sequence WHERE name = 'project_parley'");
		} finally {
			db.close();
		}

		host = await startHost(name);

		try {
			const parley = { slug: "new-queue", title: "New queue", goal: "Clear the queue." };
			await send({ type: "ask", action: "round", caller: "pi-1", parley, asks: [{ title: "New" }] }, name);
			const read = Value.Parse(ParleyAsks, await send({ type: "parley", action: "read", slug: "new-queue" }, name));

			expect(read.asks.map((ask) => [ask.title, ask.parley])).toEqual([["New", { id: 2, n: 1 }]]);
			expect(read.parley.id).toBe(2);
		} finally {
			await host.close();
		}
	});
});
