import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { type Conversation, createRegistry, Harness, type Storage } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { Degraded } from "@vzlentin/harness/degraded";
import type { InputWrite } from "@vzlentin/harness/entry-api";
import { errorMessage } from "@vzlentin/harness/protocol";
import { Value } from "typebox/value";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { digestHook, nextDigest } from "../src/projects/digest.ts";
import { addItem as writeItem } from "../src/projects/items.ts";
import { ProjectStore } from "../src/projects/project-store.ts";
import { DigestReply } from "../src/protocol/project.ts";
import { models, newHost, root, send, setUp, tearDown } from "./helpers.ts";

beforeAll(setUp);

afterAll(tearDown);

/** The digest text of `caller` in `host` with the head `head`, or `undefined` when it and the head did not change. */
async function digestOf(host: string, caller: string, head?: string): Promise<string | undefined> {
	const request = { type: "digest", caller } as const;

	return Value.Parse(DigestReply, await send(head === undefined ? request : { ...request, head }, host)).text;
}

/** Adds the open item `title` to `host` as the CLI. */
async function addItem(host: string, title: string): Promise<void> {
	await send({ type: "item", action: "add", caller: "cli", title }, host);
}

/**
 * Runs the hook `hook` before an input of `conversation`, as the host does: it gets the ID of the newest head marker of
 * the conversation in `storage`, and `write`.
 */
async function runHook(
	hook: ReturnType<typeof digestHook>,
	storage: Storage,
	conversation: Conversation,
	write: (write: InputWrite) => Promise<void>,
): Promise<void> {
	const marker = await storage.findLatestHeadMarker(conversation.id, undefined, BACKGROUND_CONTEXT);
	const head = marker === undefined ? undefined : String(marker.id);
	await hook.run({ conversation: String(conversation.id), head, write });
}

describe("the digest", () => {
	it("keeps a failed write as a degraded state, with its warning, until a digest of the conversation is written", async () => {
		const dir = await mkdtemp(join(root, "digest-"));
		const db = await openNodeSqliteDatabase(join(dir, "durable.sqlite"));
		const storage = await SqliteStorage.open(db);
		const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
		const store = await ProjectStore.open(db);

		try {
			const conversation = await harness.root(BACKGROUND_CONTEXT);
			await store.write((tx) => writeItem(tx, { title: "Ship" }, "cli"));
			const warnings: string[] = [];
			const degraded = new Degraded((cause) => warnings.push(errorMessage(cause)));
			const host = { harness, store, host: "digest-failed", degraded, root: conversation };
			const hook = digestHook(() => host);

			const failing = async () => {
				throw new Error("Write failed");
			};

			await runHook(hook, storage, conversation, failing);
			expect(warnings).toEqual(["digest: Write failed"]);
			expect(host.degraded.list()).toEqual([
				{ kind: "digest-failed", line: "digest: Write failed", since: expect.any(Number) },
			]);

			const written: InputWrite[] = [];
			await runHook(hook, storage, conversation, async (write) => void written.push(write));
			expect(written).toEqual([
				expect.objectContaining({ key: expect.stringMatching(/^1:/), data: { waits: [], items: [1] } }),
			]);
			expect(host.degraded.list()).toEqual([]);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	it("writes and records no digest before an input of a conversation that is not the host agent", async () => {
		const dir = await mkdtemp(join(root, "digest-"));
		const db = await openNodeSqliteDatabase(join(dir, "durable.sqlite"));
		const storage = await SqliteStorage.open(db);
		const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
		const store = await ProjectStore.open(db);

		try {
			const agent = await harness.root(BACKGROUND_CONTEXT);
			const other = await harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
			await store.write((tx) => writeItem(tx, { title: "Ship" }, "cli"));
			const host = { harness, store, host: "digest-other", degraded: new Degraded(() => {}), root: agent };
			const written: InputWrite[] = [];

			await runHook(
				digestHook(() => host),
				storage,
				other,
				async (write) => void written.push(write),
			);
			expect(written).toEqual([]);
			// With no record of the conversation, its next digest is its first one.
			expect((await nextDigest(host, String(other.id), undefined))?.count).toBe(1);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	it("gives no degraded state and no warning for a conversation that is not the host agent", async () => {
		const dir = await mkdtemp(join(root, "digest-"));
		const db = await openNodeSqliteDatabase(join(dir, "durable.sqlite"));
		const storage = await SqliteStorage.open(db);
		const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
		const store = await ProjectStore.open(db);

		try {
			const agent = await harness.root(BACKGROUND_CONTEXT);
			const other = await harness.createConversation({ ownership: { kind: "ownerless" } }, BACKGROUND_CONTEXT);
			await store.write((tx) => writeItem(tx, { title: "Ship" }, "cli"));
			const warnings: string[] = [];
			const degraded = new Degraded((cause) => warnings.push(errorMessage(cause)));
			const host = { harness, store, host: "digest-other-failed", degraded, root: agent };
			let calls = 0;

			const failing = async () => {
				calls += 1;
				throw new Error("Write failed");
			};

			await runHook(
				digestHook(() => host),
				storage,
				other,
				failing,
			);
			expect(calls).toBe(0);
			expect(degraded.list()).toEqual([]);
			expect(warnings).toEqual([]);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	it("gives the same digest again after a compaction of the conversation, and after a reset", async () => {
		const dir = await mkdtemp(join(root, "digest-"));
		const db = await openNodeSqliteDatabase(join(dir, "durable.sqlite"));
		const storage = await SqliteStorage.open(db);
		const harness = await Harness.open(storage, { models, registry: createRegistry() }, BACKGROUND_CONTEXT);
		const store = await ProjectStore.open(db);

		try {
			const agent = { model: { provider: "faux", modelId: "faux-1" }, compaction: { keepRecentTokens: 0 } };
			const conversation = await harness.root(BACKGROUND_CONTEXT, { agent });
			await store.write((tx) => writeItem(tx, { title: "Ship" }, "cli"));
			const degraded = new Degraded(() => {});
			const host = { harness, store, host: "digest-head", degraded, root: conversation };
			const hook = digestHook(() => host);
			const written: string[] = [];
			const write = async (entry: InputWrite) => void written.push(entry.key);

			await runHook(hook, storage, conversation, write);
			await runHook(hook, storage, conversation, write);
			expect(written).toEqual([expect.stringMatching(/^1:/)]);

			for (const text of ["One", "Two"]) {
				const model = [{ role: "user", content: text, timestamp: Date.now() }] as const;
				await conversation.submit({ type: "write", entry: { kind: "harness.note", model } }, BACKGROUND_CONTEXT);
			}

			const task = await conversation.compact(undefined, BACKGROUND_CONTEXT);
			await harness.waitForTask(task, BACKGROUND_CONTEXT);
			const marker = await storage.findLatestHeadMarker(conversation.id, undefined, BACKGROUND_CONTEXT);
			expect(marker?.kind).toBe("pi.compaction");
			await runHook(hook, storage, conversation, write);
			await runHook(hook, storage, conversation, write);
			expect(written).toEqual([expect.stringMatching(/^1:/), expect.stringMatching(/^2:/)]);

			await conversation.reset(undefined, BACKGROUND_CONTEXT);
			await runHook(hook, storage, conversation, write);
			expect(written.at(-1)).toMatch(/^3:/);
			expect(written.map((key) => key.split(":").at(-1))).toEqual(Array(3).fill(written[0]?.split(":").at(-1)));
			expect(degraded.list()).toEqual([]);
		} finally {
			await harness.close(BACKGROUND_CONTEXT);
		}
	});

	it("shows the open items that need no open item, and gives a new digest when the board changes", async () => {
		const project = "digest-board";
		const host = await newHost(project);

		try {
			for (const title of ["Scope", "Build", "Ship"]) await addItem(project, title);
			const link = { type: "item", action: "link", caller: "cli", kind: "needs" } as const;
			await send({ ...link, from: "item:2", to: "item:1" }, project);
			await send({ ...link, from: "item:3", to: "item:2" }, project);

			const tail = "waiting on: none";
			expect(await digestOf(project, "pi-1")).toBe(`board of ${project}: 3 open\n○ 1 Scope\n+2 later\n${tail}`);
			expect(await digestOf(project, "pi-1")).toBeUndefined();
			// A session with a new head of its context gets the same digest again, once.
			expect(await digestOf(project, "pi-1", "c-1")).toBe(`board of ${project}: 3 open\n○ 1 Scope\n+2 later\n${tail}`);
			expect(await digestOf(project, "pi-1", "c-1")).toBeUndefined();

			// A closed need moves its item up, and the closed item leaves the board.
			await send({ type: "item", action: "set", caller: "cli", id: 1, state: "done" }, project);
			expect(await digestOf(project, "pi-1", "c-1")).toBe(`board of ${project}: 2 open\n○ 2 Build\n+1 later\n${tail}`);

			await addItem(project, "Docs");
			expect(await digestOf(project, "pi-1", "c-1")).toBe(
				`board of ${project}: 3 open\n○ 2 Build\n○ 4 Docs\n+1 later\n${tail}`,
			);
		} finally {
			await host.close();
		}
	});

	it("shows at most 10 items, and counts the others as later", async () => {
		const project = "digest-cap";
		const host = await newHost(project);

		try {
			for (let n = 1; n <= 11; n++) await addItem(project, `Work ${n}`);
			const shown = Array.from({ length: 10 }, (_, index) => `○ ${index + 1} Work ${index + 1}`);

			expect(await digestOf(project, "pi-1")).toBe(
				[`board of ${project}: 11 open`, ...shown, "+1 later", "waiting on: none"].join("\n"),
			);
		} finally {
			await host.close();
		}
	});
});
