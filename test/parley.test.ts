import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createRegistry, Harness } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { request } from "@vzlentin/harness/client";
import { setEntry } from "@vzlentin/harness/entries";
import type { Host } from "@vzlentin/harness/host";
import { MAIN_HOST } from "@vzlentin/harness/hosts";
import {
	Ask,
	type AskEvent,
	type AskState,
	AskList,
	type AskRound,
	askTransition,
	AskWrite,
	type EntryRequestLine,
	Parley,
	type Request,
	statePaths,
} from "@vzlentin/harness/protocol";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { endParley, writeRound } from "../src/projects/parleys.ts";
import { ProjectStore } from "../src/projects/project-store.ts";
import { ItemList } from "../src/protocol/item.ts";
import { ParleyAsks, ParleyList } from "../src/protocol/project.ts";
import type { ProjectRequest } from "../src/protocol/requests.ts";
import { fixtureHandles } from "./fixtures/projects.ts";
import {
	answer,
	framed,
	models,
	OPTIONS,
	PROJECTS_FIXTURE,
	pageStatus,
	readStores,
	round,
	send,
	sendLine,
	servePage,
	setUp,
	spawnWithId,
	startHost,
	tearDown,
	unlinkContract,
	untilContract,
	untilState,
	VIEW,
} from "./helpers.ts";

let host: Host | undefined;

/** A request of asks of the host, or a request of parleys of the projects entry. */
type AskOrParley = Extract<Request, { type: "ask" }> | Extract<ProjectRequest, { type: "parley" }>;

/**
 * Sends the JSON `text` of a request line, which no schema checks before it goes, to the main host as the CLI sends a
 * line that it read, and gives the reply as JSON.
 */
async function sendRaw(text: string): Promise<string> {
	const line: EntryRequestLine = JSON.parse(text);

	if (line.type !== "ask") return JSON.stringify(await sendLine(line));

	// A malformed ask line fails the check of `RequestLine`, so `sendLine` would send it to an entry. It goes to the
	// host, which checks it: the tests send lines that break its checks on purpose.
	const ask: Extract<Request, { type: "ask" }> = JSON.parse(text);
	const reply = await request(ask, { start: false });

	if (reply === undefined) throw new Error("no host");

	return JSON.stringify(reply);
}

async function readParley(slug: string): Promise<ParleyAsks> {
	return Value.Parse(ParleyAsks, await send({ type: "parley", action: "read", slug }));
}

/** Everything that the store has of the asks and the parleys. */
async function stored(): Promise<{ parleys: ParleyList; open: AskList }> {
	return {
		parleys: Value.Parse(ParleyList, await send({ type: "parley", action: "list" })),
		open: Value.Parse(AskList, await send({ type: "ask", action: "list" })),
	};
}

beforeEach(async () => {
	await setUp();
	// The tests of a failed end drop the asks through the handles of the fixture entry.
	setEntry("projects", PROJECTS_FIXTURE);
	host = await startHost();
});

afterEach(async () => {
	await host?.close();
	await tearDown();
});

describe("asks and parleys", { timeout: 30_000 }, () => {
	it("keeps the asks and the parleys of the rounds, numbered in their parley, also after a host restart", async () => {
		const first = await round(
			"pi-1",
			{ slug: "store-place", title: "Where asks live", goal: "Pick the place.", evidence: ["The skill today"] },
			[
				{ title: "Where", kind: "your call", tension: "One writer or many", options: OPTIONS, plan: "a", view: VIEW },
				{ title: "Which view", view: "A `table` with **bold**" },
			],
		);

		expect(first).toMatchObject({
			parleys: [
				{
					parley: { id: 1, slug: "store-place", status: "open", evidence: ["The skill today"], by: "pi-1" },
					asks: [
						{ id: 1, state: "open", parley: { id: 1, n: 1 }, asker: "pi-1", options: OPTIONS, plan: "a" },
						{ id: 2, state: "open", parley: { id: 1, n: 2 }, asker: "pi-1", view: "A `table` with **bold**" },
					],
				},
			],
			asks: [],
		});

		const alone = await round("khan", undefined, [{ title: "Push now?" }]);
		expect(alone).toMatchObject({ parleys: [], asks: [{ id: 3, state: "open", asker: "khan" }] });
		expect(alone.asks[0]?.parley).toBeUndefined();

		const second = await round("pi-2", { slug: "store-place", goal: "Pick the one place." }, [{ title: "Who asks" }]);
		expect(second.parleys).toMatchObject([
			{
				parley: { id: 1, title: "Where asks live", goal: "Pick the one place." },
				asks: [{ id: 1 }, { id: 2 }, { id: 4, parley: { id: 1, n: 3 }, asker: "pi-2" }],
			},
		]);
		expect(second.asks).toEqual([]);

		// An answer names its ask by ID, or by its number in its parley.
		const answered = await answer([
			{ slug: "store-place", n: 1, answer: "own", label: "In the store, with a view", words: ["keep `view` too"] },
			{ id: 3, answer: "own", label: "Not yet" },
		]);

		expect(answered).toMatchObject({
			parleys: [
				{
					parley: { slug: "store-place", status: "open" },
					asks: [
						{
							id: 1,
							state: "answered",
							answer: "own",
							label: "In the store, with a view",
							by: "user",
							author: { kind: "user" },
						},
						{},
						{},
					],
				},
			],
			asks: [{ id: 3, state: "answered", answer: "own", label: "Not yet", author: { kind: "user" } }],
		});

		// A new answer replaces the answer, the label and the words as one unit.
		const replaced = (await answer([{ id: 1, answer: "b" }])).parleys[0]?.asks[0];
		expect(replaced).toEqual({
			...first.parleys[0]?.asks[0],
			state: "answered",
			answer: "b",
			at: replaced?.at,
			by: "user",
			author: { kind: "user" },
		});

		const taken = Value.Parse(
			ParleyAsks,
			await send({ type: "parley", action: "take", caller: "pi-3", slug: "store-place" }),
		);

		expect(taken.asks.map((ask) => [ask.parley?.n, ask.state, ask.asker])).toEqual([
			[1, "answered", "pi-1"],
			[2, "open", "pi-3"],
			[3, "open", "pi-3"],
		]);

		const before = { ...(await stored()), read: await readParley("store-place") };
		expect(before.open.asks.map((ask) => ask.id)).toEqual([2, 4]);
		expect(before.read).toEqual(taken);

		await host?.close();
		host = await startHost();

		expect({ ...(await stored()), read: await readParley("store-place") }).toEqual(before);
	});

	it("makes a contract with the answer ok to the read-back, and not with a correction", async () => {
		const { call, readBack } = await framed("read-back");
		await answer([{ id: call, answer: "a" }]);

		const corrected = await answer([{ id: readBack, answer: "own", label: "Not yet", words: ["Add the gate."] }]);
		expect(corrected.parleys.map(({ parley }) => parley.status)).toEqual(["open"]);
		expect((await readParley("read-back")).parley.status).toBe("open");

		const agreed = await answer([{ id: readBack, answer: "ok" }]);
		expect(agreed.parleys).toMatchObject([
			{
				parley: { slug: "read-back", status: "open", design_sense: "One writer." },
				asks: [{ id: call }, { id: readBack, state: "answered", answer: "ok" }],
			},
		]);
		expect(agreed).not.toHaveProperty("items");
		expect(agreed.parleys[0]?.asks[1]).not.toHaveProperty("words");

		const contract = await untilContract("read-back");
		expect(contract.parley).toMatchObject({ status: "contract", design_sense: "One writer.", by: "user" });
		expect(contract.asks).toEqual(agreed.parleys[0]?.asks);
		const { items } = Value.Parse(ItemList, await send({ type: "item", action: "list" }));

		expect(items.filter((item) => item.edges.some((edge) => edge.from === "parley:read-back"))).toMatchObject([
			{ title: "Where asks live", edges: [{ from: "parley:read-back", kind: "shapes" }] },
		]);
	});

	it("reads one ask in any state, by its ID or by its number in its parley", async () => {
		const lone = (await round("khan", undefined, [{ title: "Tag it?", view: "The tag `v1`" }])).asks[0]?.id ?? 0;
		await answer([{ id: lone, answer: "own", label: "Yes" }]);
		const { call } = await framed("read-one");
		await answer([{ id: call, answer: "b" }]);

		const byId = Value.Parse(Ask, await send({ type: "ask", action: "read", id: lone }));
		expect(byId).toMatchObject({ id: lone, state: "answered", label: "Yes", view: "The tag `v1`" });
		const byNumber = Value.Parse(Ask, await send({ type: "ask", action: "read", slug: "read-one", n: 1 }));
		expect(byNumber).toMatchObject({ id: call, state: "answered", answer: "b" });
	});

	it("records the author of each answer: the user with the mark, else the agent of the caller", async () => {
		const lone = (await round("khan", undefined, [{ title: "Who answers?" }])).asks[0]?.id ?? 0;
		const byUser = (await answer([{ id: lone, answer: "own", label: "Me" }])).asks[0];
		expect(byUser).toMatchObject({ by: "user", author: { kind: "user" } });

		// A note keeps the author of the answer, and changes only `by`.
		const noted = await send({ type: "ask", action: "note", caller: "khan", id: lone, note: "who" });
		expect(noted).toMatchObject({ by: "khan", author: { kind: "user" } });

		// A new answer with no mark writes its own author.
		const byAgent = Value.Parse(
			AskWrite,
			await send({
				type: "ask",
				action: "answer",
				caller: "pi-1",
				answers: [{ id: lone, answer: "own", label: "It" }],
			}),
		).asks[0];

		expect(byAgent).toMatchObject({ by: "pi-1", author: { kind: "agent", caller: "pi-1" }, note: "who" });
		expect(await send({ type: "ask", action: "read", id: lone })).toEqual(byAgent);
	});

	it("records the vault note of an ask in any state, by its ID or by its number in its parley", async () => {
		const lone = (await round("khan", undefined, [{ title: "Note it?" }])).asks[0]?.id ?? 0;
		const answered = (await answer([{ id: lone, answer: "own", label: "Yes" }])).asks[0];
		const { call, readBack } = await framed("noted");

		const noted = await send({ type: "ask", action: "note", caller: "khan", id: lone, note: "20261115-ask" });
		expect(noted).toEqual({ ...answered, note: "20261115-ask", at: Value.Parse(Ask, noted).at, by: "khan" });
		expect(await send({ type: "ask", action: "read", id: lone })).toEqual(noted);

		// A second note replaces the first, and the note of an open ask of a parley stays after its answer.
		await send({ type: "ask", action: "note", caller: "pi-1", slug: "noted", n: 1, note: "first" });

		const second = Value.Parse(
			Ask,
			await send({ type: "ask", action: "note", caller: "pi-1", slug: "noted", n: 1, note: "second note" }),
		);

		expect(second).toMatchObject({ id: call, state: "open", note: "second note", asker: "pi-1", by: "pi-1" });
		const read = await readParley("noted");
		expect(read.asks[0]).toEqual(second);
		expect(read.asks[1]).not.toHaveProperty("note");

		await answer([{ id: call, answer: "a" }]);
		const kept = Value.Parse(Ask, await send({ type: "ask", action: "read", slug: "noted", n: 1 }));
		expect(kept).toMatchObject({ state: "answered", answer: "a", note: "second note" });
		expect(Value.Parse(Ask, await send({ type: "ask", action: "read", id: readBack }))).not.toHaveProperty("note");
	});

	it("records the vault note of an ask only for its asker", async () => {
		const lone = (await round("khan", undefined, [{ title: "Whose note?" }])).asks[0]?.id ?? 0;

		await expect(send({ type: "ask", action: "note", caller: "pi-2", id: lone, note: "theirs" })).rejects.toThrow(
			`Ask ${lone} was asked by another caller: only its asker records its note`,
		);

		const read = Value.Parse(Ask, await send({ type: "ask", action: "read", id: lone }));
		expect(read).toMatchObject({ id: lone, state: "open", asker: "khan", by: "khan" });
		expect(read).not.toHaveProperty("note");
	});

	it("keeps only the known fields of an option and of an answer", async () => {
		const roundLine = {
			type: "ask",
			action: "round",
			caller: "pi-1",
			parley: { slug: "known-fields", title: "Known fields", goal: "Keep the shape." },
			asks: [{ title: "Which", options: [{ key: "a", label: "A", gains: ["G"], extra: "x" }], view: VIEW }],
		};

		const written = await sendRaw(JSON.stringify(roundLine));
		const id = Value.Parse(AskWrite, JSON.parse(written)).parleys[0]?.asks[0]?.id;

		const answerLine = {
			type: "ask",
			action: "answer",
			caller: "user",
			answers: [{ id, answer: "a", words: ["Yes"], leaked: { big: true } }],
		};

		const answered = await sendRaw(JSON.stringify(answerLine));
		const read = JSON.stringify(await send({ type: "parley", action: "read", slug: "known-fields" }));

		for (const reply of [written, answered, read]) {
			expect(reply).toContain('"gains":["G"]');
			expect(reply).not.toContain("extra");
		}

		for (const reply of [answered, read]) {
			expect(reply).toContain('"words":["Yes"]');
			expect(reply).not.toContain("leaked");
		}
	});

	it("makes a contract in the write that answers the last call and the read-back together", async () => {
		const { call, readBack } = await framed("one-write");

		const written = await answer([
			{ id: readBack, answer: "ok" },
			{ id: call, answer: "b" },
		]);

		expect(written.parleys).toMatchObject([{ parley: { slug: "one-write", status: "open" } }]);
		await untilContract("one-write");
	});

	it("ends a contract that shapes no item as done or dropped, and an open parley not as done", async () => {
		for (const status of ["done", "dropped"] as const) {
			const slug = `ends-${status}`;
			const { call, readBack } = await framed(slug);
			const end = { type: "parley", action: "end", caller: "pi-1", slug, status } as const;

			await expect(send({ ...end, status: "done" })).rejects.toThrow(`Parley ${slug} is open: it ends only as dropped`);
			await answer([
				{ id: call, answer: "a" },
				{ id: readBack, answer: "ok" },
			]);
			await untilContract(slug);
			await unlinkContract(slug);

			const ended = Value.Parse(Parley, await send(end));
			expect(ended).toMatchObject({ slug, status, by: "pi-1" });
			expect((await readParley(slug)).parley).toEqual(ended);
			await expect(send(end)).rejects.toThrow(`Parley ${slug} is ${status}: only an open parley or a contract ends`);
		}
	});

	it("ends an open parley as dropped: it drops its open asks, and stops its workers", async () => {
		const written = await round("pi-1", { slug: "dropped-open", title: "Where asks live", goal: "Pick the place." }, [
			{ title: "Where", kind: "your call", options: OPTIONS, plan: "a", view: VIEW },
			{ title: "Who reads" },
			{ title: "Which writer" },
		]);

		const [where, reads, writer] = written.parleys[0]?.asks ?? [];
		await answer([{ id: where?.id ?? 0, answer: "b" }]);
		const child = await spawnWithId("dropping-session", { serves: { parley: "dropped-open" } });
		const end = { type: "parley", action: "end", caller: "pi-1", slug: "dropped-open", status: "dropped" } as const;

		try {
			const ended = Value.Parse(Parley, await send(end));
			expect(ended).toMatchObject({
				slug: "dropped-open",
				status: "dropped",
				design_sense: "None: the parley was dropped while open.",
				by: "pi-1",
			});

			const read = await readParley("dropped-open");
			expect(read.parley).toEqual(ended);
			expect(read.asks.map((ask) => [ask.id, ask.state])).toEqual([
				[where?.id, "answered"],
				[reads?.id, "dropped"],
				[writer?.id, "dropped"],
			]);
			await untilState(child.handle, "ended");
			await expect(send(end)).rejects.toThrow("Parley dropped-open is dropped: only an open parley or a contract ends");
		} finally {
			await send({ type: "stop", caller: "dropping-session", handle: child.handle });
		}

		await framed("dropped-sense");
		const sensed = Value.Parse(Parley, await send({ ...end, slug: "dropped-sense" }));
		expect(sensed).toMatchObject({ status: "dropped", design_sense: "One writer." });
		expect((await readParley("dropped-sense")).asks.map((ask) => ask.state)).toEqual(["dropped", "dropped"]);
	});

	it("drops the asks of an open parley before the parley: a failed write keeps it open, and a second end drops it", async () => {
		const { call, readBack } = await framed("failed-end");
		await host?.close();
		const db = await openNodeSqliteDatabase(join(statePaths(MAIN_HOST).dir, "durable.sqlite"));
		const storage = await SqliteStorage.open(db);
		const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
		let stores;

		try {
			const store = await ProjectStore.open(db);

			const failing = {
				parleyBySlug: (slug: string) => store.parleyBySlug(slug),
				write: async () => {
					throw new Error("Write failed");
				},
			};

			const end = { slug: "failed-end", status: "dropped", by: "pi-1" } as const;
			await expect(endParley(harness, failing, fixtureHandles().asks, end, BACKGROUND_CONTEXT)).rejects.toThrow(
				"Write failed",
			);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
			stores = await readStores(MAIN_HOST);
			host = await startHost();
		}

		const parley = stores.parleys.find((found) => found.slug === "failed-end");
		expect(parley?.status).toBe("open");
		const asks = stores.asks.filter((ask) => ask.parley?.id === parley?.id);
		expect(asks.map((ask) => [ask.id, ask.state])).toEqual([
			[call, "dropped"],
			[readBack, "dropped"],
		]);
		const ended = new Set(stores.parleys.filter((found) => found.status !== "open").map((found) => found.id));
		expect(stores.asks.filter((ask) => ask.state === "open" && ended.has(ask.parley?.id ?? 0))).toEqual([]);

		const end = { type: "parley", action: "end", caller: "pi-1", slug: "failed-end", status: "dropped" } as const;
		expect(Value.Parse(Parley, await send(end))).toMatchObject({ status: "dropped", design_sense: "One writer." });
	});

	it("refuses the end of an open parley when a round adds an open ask after its asks drop", async () => {
		await framed("late-round");
		await host?.close();
		const db = await openNodeSqliteDatabase(join(statePaths(MAIN_HOST).dir, "durable.sqlite"));
		const storage = await SqliteStorage.open(db);
		const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);

		try {
			const store = await ProjectStore.open(db);
			const { asks } = fixtureHandles();

			const late: AskRound = {
				parley: { slug: "late-round" },
				asks: [{ title: "Late", kind: "your call", options: OPTIONS, plan: "a", view: VIEW }],
			};

			let commits = 0;

			const racing: Pick<Harness, "commit"> = {
				commit: async (fn, context) => {
					commits += 1;

					if (commits === 2) await writeRound(harness, store, asks, late, "pi-1", BACKGROUND_CONTEXT);

					return harness.commit(fn, context);
				},
			};

			const end = { slug: "late-round", status: "dropped", by: "pi-1" } as const;
			await expect(endParley(racing, store, asks, end, BACKGROUND_CONTEXT)).rejects.toThrow(
				"Parley late-round has open ask 3: end it again",
			);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
			host = await startHost();
		}

		const read = await readParley("late-round");
		expect(read.parley.status).toBe("open");
		expect(read.asks.map((ask) => ask.state)).toEqual(["dropped", "dropped", "open"]);

		const end = { type: "parley", action: "end", caller: "pi-1", slug: "late-round", status: "dropped" } as const;
		expect(Value.Parse(Parley, await send(end))).toMatchObject({ status: "dropped" });
		expect((await readParley("late-round")).asks.map((ask) => ask.state)).toEqual(["dropped", "dropped", "dropped"]);
	});

	it("refuses the second of two ends of the same contract when the first ends it after its read", async () => {
		const { call, readBack } = await framed("twice-ended");
		await answer([
			{ id: call, answer: "a" },
			{ id: readBack, answer: "ok" },
		]);
		await untilContract("twice-ended");
		await unlinkContract("twice-ended");
		await host?.close();
		const db = await openNodeSqliteDatabase(join(statePaths(MAIN_HOST).dir, "durable.sqlite"));
		const storage = await SqliteStorage.open(db);
		const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);

		try {
			const store = await ProjectStore.open(db);
			const { asks } = fixtureHandles();
			const first = { slug: "twice-ended", status: "done", by: "pi-1" } as const;

			const racing: Pick<Harness, "commit"> = {
				commit: async (fn, context) => {
					await endParley(harness, store, asks, first, BACKGROUND_CONTEXT);

					return harness.commit(fn, context);
				},
			};

			const second = { slug: "twice-ended", status: "dropped", by: "pi-2" } as const;
			await expect(endParley(racing, store, asks, second, BACKGROUND_CONTEXT)).rejects.toThrow(
				"Parley twice-ended is done: it is no longer contract",
			);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
			host = await startHost();
		}

		expect((await readParley("twice-ended")).parley).toMatchObject({ status: "done", by: "pi-1" });
	});

	it("drops at the start the open asks of a dropped parley, and only those", async () => {
		await framed("orphan-asks");
		const { call: kept } = await framed("orphan-kept");
		await host?.close();
		const db = new DatabaseSync(join(statePaths(MAIN_HOST).dir, "durable.sqlite"));

		try {
			db.exec("UPDATE project_parley SET status = 'dropped', design_sense = 'x' WHERE slug = 'orphan-asks'");
		} finally {
			db.close();
			host = await startHost();
		}

		const orphans = await readParley("orphan-asks");
		expect(orphans.parley.status).toBe("dropped");
		expect(orphans.asks.map((ask) => [ask.state, ask.by])).toEqual([
			["dropped", "host"],
			["dropped", "host"],
		]);
		const open = (await readParley("orphan-kept")).asks;
		expect(open.map((ask) => ask.state)).toEqual(["open", "open"]);

		await host?.close();
		host = await startHost();
		expect((await readParley("orphan-asks")).asks).toEqual(orphans.asks);
		expect((await readParley("orphan-kept")).asks.find((ask) => ask.id === kept)).toEqual(open[0]);
	});

	it("signs the read-back ok of a parley with no design sense with the default design sense", async () => {
		const written = await round("pi-1", { slug: "no-sense", title: "T", goal: "G." }, [{ title: "Terms" }]);
		await answer([{ id: written.parleys[0]?.asks[0]?.id ?? 0, answer: "ok" }]);

		const contract = await untilContract("no-sense");
		expect(contract.parley.design_sense).toBe("See AGENTS.md Design sense.");
	});

	it("unserves only the page of the parley that ends, and refuses a new serve of it", async () => {
		for (const slug of ["page-dropped", "page-kept"]) {
			await round("pi-1", { slug, title: "Which page", goal: "Show the page." }, [{ title: "Which page" }]);
		}

		const child = await spawnWithId("pi-pages");
		const dropped = await servePage(child.id, "dropped", "page-dropped");
		const kept = await servePage(child.id, "kept", "page-kept");
		expect([await pageStatus(dropped), await pageStatus(kept)]).toEqual([200, 200]);

		await send({ type: "parley", action: "end", caller: "pi-1", slug: "page-dropped", status: "dropped" });
		expect([await pageStatus(dropped), await pageStatus(kept)]).toEqual([404, 200]);
		await expect(servePage(child.id, "again", "page-dropped")).rejects.toThrow(
			"Parley page-dropped is dropped: an agent cannot serve it",
		);
	});

	it("replaces the question of an open ask with a round that names it, and keeps its number", async () => {
		const { call, readBack } = await framed("replaced");

		const replaced = await round("pi-1", { slug: "replaced" }, [
			{ title: "Where", tension: "One writer", view: "Old" },
		]);

		const extra = replaced.parleys[0]?.asks[2];
		await send({ type: "ask", action: "note", caller: "pi-1", slug: "replaced", n: 1, note: "where-note" });
		const before = await readParley("replaced");

		const line = {
			type: "ask",
			action: "round",
			caller: "pi-2",
			parley: { slug: "replaced" },
			asks: [
				{ ask: 1, title: "Where now", kind: "my call", options: [OPTIONS[1]], plan: "b", view: "New" },
				{ title: "Who reads" },
				{ ask: 3, title: "Which writer" },
			],
		};

		const written = Value.Parse(AskWrite, JSON.parse(await sendRaw(JSON.stringify(line))));
		const asks = written.parleys[0]?.asks ?? [];
		const [first, , third] = before.asks;

		expect(asks.map((ask) => [ask.id, ask.parley?.n])).toEqual([
			[call, 1],
			[readBack, 2],
			[extra?.id, 3],
			[(extra?.id ?? 0) + 1, 4],
		]);
		expect(asks[0]).toEqual({
			id: call,
			title: "Where now",
			kind: "my call",
			options: [OPTIONS[1]],
			plan: "b",
			view: "New",
			parley: first?.parley,
			note: "where-note",
			state: "open",
			asker: "pi-1",
			at: expect.any(Number),
			by: "pi-2",
		});
		expect(asks[1]).toEqual(before.asks[1]);
		expect(asks[2]).toEqual({
			id: extra?.id,
			title: "Which writer",
			parley: third?.parley,
			state: "open",
			asker: "pi-1",
			at: expect.any(Number),
			by: "pi-2",
		});
		expect(asks[3]).toMatchObject({ title: "Who reads", state: "open", asker: "pi-2" });
		expect(await readParley("replaced")).toEqual(written.parleys[0]);
	});

	it("changes the frame of an open parley with a round that has no asks", async () => {
		await framed("reframed");
		const before = await readParley("reframed");
		const evidence = ["The store has one writer."];
		const written = await round("pi-2", { slug: "reframed", evidence }, []);

		expect(written.asks).toEqual([]);
		expect(written.parleys).toEqual([
			{ parley: { ...before.parley, evidence, at: expect.any(Number), by: "pi-2" }, asks: before.asks },
		]);
		expect(await readParley("reframed")).toEqual(written.parleys[0]);
	});

	it("keeps the context of a parley, which a round replaces, also with no asks", async () => {
		const frame = { slug: "in-context", title: "In context", goal: "Show it.", context: "Before" };
		await round("pi-1", frame, [{ title: "Who reads" }]);
		const before = await readParley("in-context");
		expect(before.parley.context).toBe("Before");

		const context = "```mermaid\ngraph LR\n  a --> b\n```";
		const reframe = { slug: "in-context", context };
		await round("pi-2", reframe, []);
		const after = await readParley("in-context");

		expect(after).toEqual({ ...before, parley: { ...before.parley, context, at: expect.any(Number), by: "pi-2" } });
		await expect(round("pi-2", reframe, [])).rejects.toThrow(
			"A round with no asks must change the title, goal, context, evidence or design sense of the open parley in-context",
		);
		await round("pi-2", { slug: "in-context", goal: "Show it again." }, [{ title: "Who writes" }]);
		expect((await readParley("in-context")).parley.context).toBe(context);
	});

	it("refuses a write that breaks a check with a clear error, and changes nothing", async () => {
		const { call, readBack } = await framed("checked");
		const lone = (await round("khan", undefined, [{ title: "Merge?", options: OPTIONS, view: VIEW }])).asks[0]?.id ?? 0;
		const plain = (await round("khan", undefined, [{ title: "Why?" }])).asks[0]?.id ?? 0;
		const dropped = Value.Parse(AskWrite, await send({ type: "ask", action: "drop", caller: "khan", id: plain }));
		expect(dropped).toMatchObject({ parleys: [], asks: [{ id: plain, state: "dropped", by: "khan" }] });
		const contract = await framed("signed");
		await answer([
			{ id: contract.call, answer: "a" },
			{ id: contract.readBack, answer: "ok" },
		]);
		await untilContract("signed");
		await round("pi-1", { slug: "fixed", title: "T", goal: "G." }, [
			{ title: "A", options: OPTIONS, view: VIEW },
			{ title: "B" },
			{ title: "C" },
		]);
		await answer([{ slug: "fixed", n: 1, answer: "a" }]);
		await send({ type: "ask", action: "drop", caller: "pi-1", slug: "fixed", n: 2 });

		const before = { ...(await stored()), asks: await everyAsk() };
		const viewless = { ask: 1, title: "Where now", options: OPTIONS };
		const blank = { slug: "checked", context: " " };

		const refused: [AskOrParley, string][] = [
			[
				{ type: "ask", action: "round", caller: "pi-1", parley: { slug: "fresh", goal: "G." }, asks: [{ title: "T" }] },
				"Parley fresh is new: title is required",
			],
			[
				{ type: "ask", action: "round", caller: "pi-1", parley: { slug: "fresh", title: "T" }, asks: [{ title: "T" }] },
				"Parley fresh is new: goal is required",
			],
			[
				{ type: "ask", action: "round", caller: "pi-1", parley: { slug: "signed" }, asks: [{ title: "More" }] },
				"Parley signed is contract: its asks do not change",
			],
			[{ type: "ask", action: "answer", caller: "user", answers: [{ id: 999, answer: "a" }] }, "Unknown ask: 999"],
			[
				{ type: "ask", action: "answer", caller: "user", answers: [{ slug: "checked", n: 9, answer: "a" }] },
				"Parley checked has no ask 9",
			],
			[
				{ type: "ask", action: "answer", caller: "user", answers: [{ slug: "ghost", n: 1, answer: "a" }] },
				"Unknown parley: ghost",
			],
			[
				{
					type: "ask",
					action: "answer",
					caller: "user",
					answers: [
						{ id: call, answer: "a" },
						{ slug: "checked", n: 1, answer: "b" },
					],
				},
				`Ask ${call} has two answers in one write`,
			],
			[
				{ type: "ask", action: "answer", caller: "user", answers: [{ id: call, answer: "c" }] },
				`Ask ${call} takes a, b or own`,
			],
			[
				{ type: "ask", action: "answer", caller: "user", answers: [{ id: readBack, answer: "a" }] },
				`Ask ${readBack} takes ok or own`,
			],
			[
				{ type: "ask", action: "answer", caller: "user", answers: [{ id: lone, answer: "ok" }] },
				`Ask ${lone} takes a, b or own`,
			],
			[
				{ type: "ask", action: "answer", caller: "user", answers: [{ id: plain, answer: "own", label: "L" }] },
				`Ask ${plain} is dropped: it takes no answer`,
			],
			// The first answer is valid; the write fails as a whole.
			[
				{
					type: "ask",
					action: "answer",
					caller: "user",
					answers: [
						{ id: lone, answer: "a" },
						{ id: readBack, answer: "ok" },
					],
				},
				`Parley checked cannot be a contract: ask 1 is open`,
			],
			[
				{ type: "ask", action: "answer", caller: "user", answers: [{ id: contract.call, answer: "b" }] },
				"Parley signed is contract: its asks do not change",
			],
			[
				{ type: "ask", action: "drop", caller: "pi-1", slug: "signed", n: 1 },
				"Parley signed is contract: its asks do not change",
			],
			[{ type: "ask", action: "drop", caller: "khan", id: plain }, `Ask ${plain} is dropped: only an open ask drops`],
			[{ type: "ask", action: "drop", caller: "khan", id: 999 }, "Unknown ask: 999"],
			[{ type: "parley", action: "take", caller: "pi-2", slug: "ghost" }, "Unknown parley: ghost"],
			[{ type: "parley", action: "read", slug: "ghost" }, "Unknown parley: ghost"],
			[{ type: "parley", action: "show", slug: "ghost" }, "Unknown parley: ghost"],
			[{ type: "ask", action: "read", id: 999 }, "Unknown ask: 999"],
			[{ type: "ask", action: "note", caller: "pi-1", id: 999, note: "n" }, "Unknown ask: 999"],
			[
				{ type: "ask", action: "note", caller: "pi-1", slug: "checked", n: 9, note: "n" },
				"Parley checked has no ask 9",
			],
			[{ type: "ask", action: "read", slug: "checked", n: 9 }, "Parley checked has no ask 9"],
			[
				{ type: "parley", action: "end", caller: "pi-1", slug: "checked", status: "done" },
				"Parley checked is open: it ends only as dropped",
			],
			[
				{
					type: "ask",
					action: "round",
					caller: "pi-1",
					parley: { slug: "checked", title: "Where asks live", design_sense: "One writer." },
					asks: [],
				},
				"A round with no asks must change the title, goal, context, evidence or design sense of the open parley checked",
			],
			[
				{ type: "ask", action: "round", caller: "khan", asks: [{ title: "T" }, { title: "U", options: OPTIONS }] },
				"Invalid ask request: asks/1/view: required",
			],
			[
				{
					type: "ask",
					action: "round",
					caller: "pi-1",
					parley: { slug: "checked" },
					asks: [viewless],
				},
				"Invalid ask request: asks/0/view: required",
			],
			[
				{ type: "ask", action: "round", caller: "pi-1", parley: blank, asks: [] },
				"Invalid round: context must be a text with a character that is not white space",
			],
			[
				{
					type: "ask",
					action: "round",
					caller: "pi-1",
					parley: { slug: "fresh", title: "Fresh" },
					asks: [],
				},
				"Parley fresh is new: goal is required",
			],
			[
				{ type: "ask", action: "round", caller: "pi-1", parley: { slug: "checked" }, item: 1, asks: [] },
				"A round with no asks must change the title, goal, context, evidence or design sense of the open parley checked",
			],
		];

		for (const [line, error] of refused) await expect(sendLine(line)).rejects.toThrow(error);

		// The checks inside one request run at the boundary.
		const badLines: [unknown, string][] = [
			[
				{ type: "ask", action: "round", caller: "pi-1", asks: [] },
				"Invalid ask request: asks: must not have fewer than 1 items",
			],
			[
				{ type: "ask", action: "round", caller: "pi-1", asks: [{ title: "Use `git`" }] },
				"Invalid ask request: asks/0/title: plain text, no backticks or **",
			],
			[
				{
					type: "ask",
					action: "round",
					caller: "pi-1",
					asks: [
						{
							title: "T",
							options: [
								{ key: "a", label: "x" },
								{ key: "b", label: "Use `git`" },
							],
						},
					],
				},
				"Invalid ask request: asks/0/options/1/label: plain text, no backticks or **",
			],
			[
				{ type: "ask", action: "round", caller: "pi-1", asks: [{ title: "T", options: OPTIONS, plan: "c" }] },
				"Invalid ask request: asks/0: must have unique option keys and a plan that is one of them",
			],
			[
				{ type: "ask", action: "round", caller: "pi-1", asks: [{ title: "T", options: [OPTIONS[1], OPTIONS[1]] }] },
				"Invalid ask request: asks/0: must have unique option keys and a plan that is one of them",
			],
			[
				{
					type: "ask",
					action: "round",
					caller: "pi-1",
					parley: { slug: "Bad Slug", title: "T", goal: "G." },
					asks: [{ title: "T" }],
				},
				'Invalid ask request: parley/slug: must match pattern "^[a-z0-9]+(-[a-z0-9]+)*$"',
			],
			[{ type: "ask", action: "round", asks: [{ title: "T" }] }, "Invalid ask request: caller: required"],
			[
				{ type: "ask", action: "drop", caller: "pi-1", id: call, slug: "checked", n: 1 },
				"Invalid ask request: id: not allowed",
			],
			[{ type: "ask", action: "read", slug: "checked" }, "Invalid ask request: n: required"],
			[{ type: "ask", action: "note", caller: "pi-1", id: call }, "Invalid ask request: note: required"],
			[
				{ type: "ask", action: "note", caller: "pi-1", id: call, note: "" },
				'Invalid ask request: note: must match pattern "\\S"',
			],
			[
				{ type: "ask", action: "note", caller: "pi-1", id: call, note: "  " },
				'Invalid ask request: note: must match pattern "\\S"',
			],
			[
				{ type: "ask", action: "note", caller: "pi-1", id: call, slug: "checked", n: 1, note: "n" },
				"Invalid ask request: id: not allowed",
			],
			[
				{ type: "ask", action: "answer", caller: "user", answers: [{ id: call, answer: "own" }] },
				"Invalid ask request: answers/0/label: required",
			],
			[
				{
					type: "ask",
					action: "answer",
					caller: "user",
					answers: [
						{ id: call, answer: "a" },
						{ id: call, answer: "b" },
					],
				},
				"Invalid ask request: answers: must answer each ask once",
			],
			[
				{ type: "parley", action: "end", caller: "pi-1", slug: "signed", status: "open" },
				"Invalid parley request: status: must be equal to constant",
			],
			// A round that replaces an ask checks each replace before it writes the frame or a new ask.
			[
				{ type: "ask", action: "round", caller: "pi-1", asks: [{ ask: 1, title: "X" }] },
				"A round that replaces an ask needs a parley",
			],
			[
				{ type: "ask", action: "round", caller: "pi-1", parley: { slug: "fixed" }, asks: [{ ask: 0, title: "X" }] },
				"Invalid round: ask must be the number of an ask of the parley",
			],
			[
				{ type: "ask", action: "round", caller: "pi-1", parley: { slug: "fixed" }, asks: [{ ask: "3", title: "X" }] },
				"Invalid round: ask must be the number of an ask of the parley",
			],
			[
				{
					type: "ask",
					action: "round",
					caller: "pi-1",
					parley: { slug: "fresh", title: "T", goal: "G." },
					asks: [{ ask: 1, title: "X" }],
				},
				"Unknown parley: fresh",
			],
			[
				{ type: "ask", action: "round", caller: "pi-1", parley: { slug: "signed" }, asks: [{ ask: 1, title: "X" }] },
				"Parley signed is contract: its asks do not change",
			],
			[
				{
					type: "ask",
					action: "round",
					caller: "pi-1",
					parley: { slug: "fixed", title: "Changed" },
					asks: [{ title: "New" }, { ask: 9, title: "X" }],
				},
				"Parley fixed has no ask 9",
			],
			[
				{ type: "ask", action: "round", caller: "pi-1", parley: { slug: "fixed" }, asks: [{ ask: 1, title: "X" }] },
				"fixed ask 1 is answered: only an open ask is replaced",
			],
			[
				{ type: "ask", action: "round", caller: "pi-1", parley: { slug: "fixed" }, asks: [{ ask: 2, title: "X" }] },
				"fixed ask 2 is dropped: only an open ask is replaced",
			],
			[
				{
					type: "ask",
					action: "round",
					caller: "pi-1",
					parley: { slug: "fixed" },
					asks: [
						{ ask: 3, title: "X" },
						{ ask: 3, title: "Y" },
					],
				},
				"Round replaces fixed ask 3 twice",
			],
		];

		for (const [line, error] of badLines) await expect(sendRaw(JSON.stringify(line))).rejects.toThrow(error);

		expect({ ...(await stored()), asks: await everyAsk() }).toEqual(before);
	});

	it("gives the state of an ask after each event", () => {
		const states: AskState[] = ["open", "answered", "dropped"];
		const events: AskEvent[] = ["answer", "drop"];
		const table = states.map((state) => [state, events.map((event) => askTransition(state, event))]);

		expect(table).toEqual([
			["open", ["answered", "dropped"]],
			["answered", ["answered", undefined]],
			["dropped", [undefined, undefined]],
		]);
	});
});

/** Every ask: the asks of each parley, and the open asks of no parley. */
async function everyAsk(): Promise<ParleyAsks[]> {
	const { parleys } = Value.Parse(ParleyList, await send({ type: "parley", action: "list" }));

	return Promise.all(parleys.map((parley) => readParley(parley.slug)));
}
