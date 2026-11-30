import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import {
	openProjectDatabase,
	PROJECT_STORE_FILE,
	ProjectStore,
	type StoreChange,
} from "../src/projects/project-store.ts";
import { root, setUp, tearDown } from "./helpers.ts";

describe("project store", () => {
	let db: SqliteDatabase;
	let store: ProjectStore;
	let writes: (readonly StoreChange[])[];

	beforeEach(async () => {
		await setUp();
		db = await openProjectDatabase(await mkdtemp(join(root, "project-store-")), 0);
		store = await ProjectStore.open(db);
		writes = [];
		store.subscribe((changes) => writes.push(changes));
	});

	afterEach(async () => {
		await db.close();
		await tearDown();
	});

	it("tells the table and the ID of each object of a write, in the order of their last change", async () => {
		await store.write(async (tx) => {
			const ann = await tx.addPerson({ name: "Ann" });
			const bob = await tx.addPerson({ name: "Bob" });
			const thread = await tx.addThread({ topic: "launch", persons: [ann.id, bob.id] });

			await tx.addMessage({
				thread: thread.id,
				from: "user",
				direction: "out",
				state: "draft",
				at: 1,
				text: "hello",
				by: "agent",
				changed: { at: 1, by: "agent" },
			});

			for (const out of await tx.outMessages(thread.id))
				await tx.putMessage({ ...out, state: "sent", changed: { at: 2, by: "a" } });
			await tx.setLast(thread.id, 1);
		});

		expect(writes).toHaveLength(1);
		expect(writes[0]).toEqual([
			{ table: "person", id: 1 },
			{ table: "person", id: 2 },
			{ table: "message", id: 1 },
			{ table: "thread", id: 1 },
		]);
	});

	it("tells the ID of a removed rule", async () => {
		const rule = await store.write((tx) =>
			tx.addRule({ name: "tone", kind: "conduct", value: "short", status: "decided", saidBy: "user", at: 1, by: "a" }),
		);

		await store.write((tx) => tx.removeRule(rule.id));

		expect(writes[1]).toEqual([{ table: "rule", id: rule.id }]);
	});

	it("opens a store whose rules have no words column, keeps its rules, and stores the words of a new rule", async () => {
		const dir = await mkdtemp(join(root, "rule-words-"));
		const raw = new DatabaseSync(join(dir, PROJECT_STORE_FILE));
		raw.exec(`CREATE TABLE rule (
			id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, kind TEXT NOT NULL, value TEXT NOT NULL,
			status TEXT NOT NULL, said_by INTEGER, source INTEGER, thread INTEGER, replaces INTEGER,
			at INTEGER NOT NULL, "by" TEXT NOT NULL
		)`);
		raw.exec(
			`INSERT INTO rule (name, kind, value, status, at, "by") VALUES ('old', 'domain', 'Old.', 'decided', 1, 'a')`,
		);
		raw.close();
		const oldDb = await openProjectDatabase(dir, 0);

		try {
			const old = await ProjectStore.open(oldDb);

			const said = await old.write((tx) =>
				tx.addRule({
					name: "new",
					kind: "domain",
					value: "New.",
					status: "decided",
					saidBy: "user",
					words: "MDM est feminin",
					at: 2,
					by: "a",
				}),
			);

			expect(await old.rules({})).toEqual([
				{ id: 1, name: "old", kind: "domain", value: "Old.", status: "decided", saidBy: "user", at: 1, by: "a" },
				said,
			]);
		} finally {
			await oldDb.close();
		}
	});

	it("opens a store whose parleys have no context column, keeps its parleys, and stores the context of a parley", async () => {
		const dir = await mkdtemp(join(root, "parley-context-"));
		const raw = new DatabaseSync(join(dir, PROJECT_STORE_FILE));
		raw.exec(`CREATE TABLE parley (
			id INTEGER PRIMARY KEY AUTOINCREMENT, slug TEXT NOT NULL UNIQUE, title TEXT NOT NULL, goal TEXT NOT NULL,
			evidence TEXT, design_sense TEXT, status TEXT NOT NULL, at INTEGER NOT NULL, "by" TEXT NOT NULL
		)`);
		raw.exec(
			`INSERT INTO parley (slug, title, goal, status, at, "by") VALUES ('old', 'Old', 'Keep it.', 'open', 1, 'a')`,
		);
		raw.close();
		const oldDb = await openProjectDatabase(dir, 0);

		try {
			const old = await ProjectStore.open(oldDb);
			const parley = { slug: "new", title: "New", goal: "Show it.", status: "open", at: 2, by: "a" } as const;
			const added = await old.write((tx) => tx.addParley({ ...parley, context: "A `fence`" }));

			expect(await old.parleys()).toEqual([
				{ id: 1, slug: "old", title: "Old", goal: "Keep it.", status: "open", at: 1, by: "a" },
				{ ...parley, id: 2, context: "A `fence`" },
			]);
			expect(added.context).toBe("A `fence`");
		} finally {
			await oldDb.close();
		}
	});

	it("rolls a failed write back and tells no listener", async () => {
		await expect(
			store.write(async (tx) => {
				await tx.addPerson({ name: "Ann" });
				throw new Error("stop");
			}),
		).rejects.toThrow("stop");

		expect(await store.persons()).toEqual([]);
		expect(writes).toEqual([]);
	});

	it("commits a transaction once it settles, rolls a failed one back, and tells no listener", async () => {
		await store.transaction(async (tx) => {
			await tx.addPerson({ name: "Ann" });
			await Promise.resolve();
			await expect(store.write(async () => undefined)).rejects.toThrow("A write of the project store is in progress");
		});

		await expect(
			store.transaction(async (tx) => {
				await tx.addPerson({ name: "Bob" });
				await Promise.resolve();
				throw new Error("stop");
			}),
		).rejects.toThrow("stop");

		expect(await store.persons()).toEqual([{ id: 1, name: "Ann" }]);
		expect(writes).toEqual([]);
	});

	it("fails a write inside a write at once", async () => {
		await expect(store.write(() => store.write(async () => undefined))).rejects.toThrow(
			"A write of the project store is in progress",
		);
		expect(writes).toEqual([]);
	});

	it("fails a read through the store inside a write at once", async () => {
		await expect(store.write(() => store.persons())).rejects.toThrow("A write of the project store is in progress");
	});

	it("runs two writes that start together one after the other", async () => {
		const [ann, bob] = await Promise.all([
			store.write((tx) => tx.addPerson({ name: "Ann" })),
			store.write((tx) => tx.addPerson({ name: "Bob" })),
		]);

		expect([ann.id, bob.id]).toEqual([1, 2]);
		expect(await store.persons()).toEqual([ann, bob]);
		expect(writes).toEqual([[{ table: "person", id: 1 }], [{ table: "person", id: 2 }]]);
	});

	it("tells the parleys and the items that a write changes, and an edge as a change of its item", async () => {
		const parley = await store.write((tx) =>
			tx.addParley({ slug: "place", title: "T", goal: "G", evidence: ["e"], status: "open", at: 1, by: "a" }),
		);

		const item = await store.write((tx) => tx.addItem({ title: "Work", state: "open", at: 1, by: "a" }));
		const edge = { from: "parley:place", kind: "shapes", to: `item:${item.id}`, at: 2, by: "a" } as const;

		await store.write(async (tx) => {
			await tx.addEdge(edge);
			await tx.putParley({ ...parley, status: "contract", design_sense: "D", at: 3 });
		});

		expect(writes).toEqual([
			[{ table: "parley", id: parley.id }],
			[{ table: "item", id: item.id }],
			[
				{ table: "item", id: item.id },
				{ table: "parley", id: parley.id },
			],
		]);
		expect((await store.item(item.id)).edges).toEqual([edge]);
		expect(await store.parleyBySlug("place")).toMatchObject({ id: parley.id, status: "contract" });
		await expect(store.parley(9)).rejects.toThrow("Unknown parley: 9");
		await expect(store.parleyBySlug("none")).rejects.toThrow("Unknown parley: none");
		await expect(store.item(9)).rejects.toThrow("Unknown item: 9");
	});

	it("gives the items of an end and the needs edges that go to an item in the ID order of the items", async () => {
		const run = "run:20260101T000000-abcdef01";

		await store.write(async (tx) => {
			for (const title of ["a", "b", "c"]) await tx.addItem({ title, state: "open", at: 1, by: "a" });
			await tx.addEdge({ from: "item:3", kind: "needs", to: "item:1", at: 1, by: "a" });
			await tx.addEdge({ from: "item:2", kind: "needs", to: "item:1", at: 2, by: "a" });
			await tx.addEdge({ from: run, kind: "serves", to: "item:3", at: 3, by: "a" });
			await tx.addEdge({ from: run, kind: "serves", to: "item:2", at: 4, by: "a" });
		});

		expect(await store.itemsFrom(run)).toEqual([2, 3]);
		expect((await store.incomingNeeds(1)).map((edge) => edge.from)).toEqual(["item:2", "item:3"]);
		expect((await store.item(1)).edges).toEqual([]);
		expect((await store.item(3)).edges.map((edge) => edge.kind)).toEqual(["needs", "serves"]);
	});

	it("has no counter of the IDs of items until a load of items writes it, also at 0", async () => {
		expect(await store.lastItem()).toBeUndefined();

		await store.write((tx) => tx.loadItems([], 0));
		expect(await store.lastItem()).toBe(0);

		await store.write((tx) => tx.loadItems([], 5));
		expect((await store.write((tx) => tx.addItem({ title: "Next", state: "open", at: 1, by: "a" }))).id).toBe(6);
	});

	it("tells the writes of a writeAcross only once it settles, also when it fails", async () => {
		const outer = Promise.withResolvers<void>();

		const across = store.writeAcross(async () => {
			await store.write((tx) => tx.addPerson({ name: "Ann" }));
			await outer.promise;
		});

		await expect.poll(() => store.persons()).toHaveLength(1);
		expect(writes).toEqual([]);
		outer.resolve();
		await across;
		expect(writes).toEqual([[{ table: "person", id: 1 }]]);

		await expect(
			store.writeAcross(async () => {
				await store.write((tx) => tx.addPerson({ name: "Bob" }));
				throw new Error("stop");
			}),
		).rejects.toThrow("stop");
		expect(writes.at(-1)).toEqual([{ table: "person", id: 2 }]);
	});
});
