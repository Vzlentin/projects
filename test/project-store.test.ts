import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { ProjectStore } from "../src/projects/project-store.ts";
import { root, setUp, tearDown } from "./helpers.ts";

describe("project store", () => {
	let db: SqliteDatabase;
	let store: ProjectStore;

	beforeEach(async () => {
		await setUp();
		db = await openNodeSqliteDatabase(join(await mkdtemp(join(root, "project-store-")), "durable.sqlite"));
		store = await ProjectStore.open(db);
	});

	afterEach(async () => {
		await db.close();
		await tearDown();
	});

	it("commits a write once it settles, and rolls a failed one back", async () => {
		await store.write(async (tx) => {
			await tx.addPerson({ name: "Ann" });
			await Promise.resolve();
			await expect(store.write(async () => undefined)).rejects.toThrow("A write of the project store is in progress");
		});

		await expect(
			store.write(async (tx) => {
				await tx.addPerson({ name: "Bob" });
				await Promise.resolve();
				throw new Error("stop");
			}),
		).rejects.toThrow("stop");

		expect(await store.persons()).toEqual([{ id: 1, name: "Ann" }]);
	});

	it("fails a write inside a write at once", async () => {
		await expect(store.write(() => store.write(async () => undefined))).rejects.toThrow(
			"A write of the project store is in progress",
		);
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
	});

	it("writes the parleys, the items and the edges of an item", async () => {
		const parley = await store.write((tx) =>
			tx.addParley({ slug: "place", title: "T", goal: "G", evidence: ["e"], status: "open", at: 1, by: "a" }),
		);

		const item = await store.write((tx) => tx.addItem({ title: "Work", state: "open", at: 1, by: "a" }));
		const edge = { from: "parley:place", kind: "shapes", to: `item:${item.id}`, at: 2, by: "a" } as const;

		await store.write(async (tx) => {
			await tx.addEdge(edge);
			await tx.putParley({ ...parley, status: "contract", design_sense: "D", at: 3 });
		});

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
});
