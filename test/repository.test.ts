import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import type { Host } from "@vzlentin/harness/host";
import { hostDir, MAIN_HOST } from "@vzlentin/harness/hosts";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it } from "vite-plus/test";
import { ProjectStore } from "../src/projects/project-store.ts";
import { ItemList, StagedItem } from "../src/protocol/item.ts";
import {
	answer,
	contractItem,
	framed,
	projects,
	root,
	send,
	setUp,
	startHost,
	tearDown,
	untilContract,
} from "./helpers.ts";

let host: Host | undefined;

beforeEach(async () => {
	await setUp();
	host = await startHost();
});

afterEach(async () => {
	await host?.close();
	await tearDown();
});

/** Makes the folder `dir` the top level of a new Git checkout, and gives its real path. */
async function checkout(dir: string): Promise<string> {
	await mkdir(dir, { recursive: true });
	execFileSync("git", ["init", "-q", dir]);

	return realpath(dir);
}

/** Makes a new Git checkout at `dir`, adds it to the project as the repository `name`, and gives its real path. */
async function addRepository(name: string, dir: string): Promise<string> {
	const path = await checkout(dir);
	await send({ type: "repo", action: "add", caller: "cli", name, path });

	return path;
}

async function addItem(title: string, repository?: string): Promise<StagedItem> {
	const add = { type: "item", action: "add", caller: "cli", title } as const;

	return Value.Parse(StagedItem, await send(repository === undefined ? add : { ...add, repository }));
}

async function listed(id: number): Promise<StagedItem | undefined> {
	return Value.Parse(ItemList, await send({ type: "item", action: "list" })).items.find((item) => item.id === id);
}

async function setRepository(id: number, repository: string | null): Promise<StagedItem> {
	return Value.Parse(StagedItem, await send({ type: "item", action: "set", caller: "cli", id, repository }));
}

describe("the repositories of the project", { timeout: 60_000 }, () => {
	it("gives a new item and the item of a new contract the only repository of the project", async () => {
		expect(await send({ type: "repo", action: "list" })).toEqual({ repositories: [] });
		await expect(addItem("Ship", "harness")).rejects.toThrow("Unknown repository: harness");
		expect((await addItem("Ship")).repository).toBeUndefined();

		// A relative path resolves against the directory of the host.
		const path = await checkout(join(hostDir(MAIN_HOST), "harness"));
		expect(await send({ type: "repo", action: "add", caller: "cli", name: "harness", path: "harness" })).toEqual({
			name: "harness",
			path,
		});

		expect(await addItem("Ship more")).toMatchObject({ repository: "harness" });

		const { call, readBack } = await framed("one-repository");
		await answer([
			{ id: call, answer: "a" },
			{ id: readBack, answer: "ok" },
		]);
		await untilContract("one-repository");
		const id = await contractItem("one-repository");
		expect(await send({ type: "item", action: "read", id })).toMatchObject({ repository: "harness" });
	});

	it("adds a repository only at the top level of a checkout, once by name and once by path", async () => {
		const harness = await addRepository("harness", join(hostDir(MAIN_HOST), "harness"));
		const sub = join(harness, "src");
		await mkdir(sub);
		const plain = await mkdtemp(join(root, "plain-"));
		const missing = join(root, "missing");
		const link = join(root, "harness-link");
		await symlink(harness, link);
		const add = (name: string, path: string) => send({ type: "repo", action: "add", caller: "cli", name, path });

		await expect(add("sub", sub)).rejects.toThrow(`${sub} is not the top level of a Git checkout`);
		await expect(add("plain", plain)).rejects.toThrow(`${plain} is not the top level of a Git checkout`);
		await expect(add("missing", missing)).rejects.toThrow(`No folder at ${missing}`);
		await expect(add("harness", await checkout(join(root, "other")))).rejects.toThrow(
			"Repository harness is already in the project",
		);
		await expect(add("again", link)).rejects.toThrow(`Repository harness already has the path ${harness}`);
		await expect(add("Bad_Name", plain)).rejects.toThrow("Invalid repo request: name: must match pattern");
		expect(await send({ type: "repo", action: "list" })).toEqual({
			repositories: [{ name: "harness", path: harness }],
		});
	});

	it("checks the repository of an item at each add and set, and a set with null clears it", async () => {
		const harness = await addRepository("harness", join(hostDir(MAIN_HOST), "harness"));
		const core = await addRepository("core", join(root, "core"));

		expect(await send({ type: "repo", action: "list" })).toEqual({
			repositories: [
				{ name: "core", path: core },
				{ name: "harness", path: harness },
			],
		});

		// With two repositories, an item takes none by itself.
		const item = await addItem("Split the store");
		expect(item.repository).toBeUndefined();
		expect(await addItem("Split the tools", "core")).toMatchObject({ repository: "core" });

		expect(await setRepository(item.id, "core")).toMatchObject({ repository: "core" });
		await expect(setRepository(item.id, "nope")).rejects.toThrow("Unknown repository: nope");
		const retitled = await send({ type: "item", action: "set", caller: "cli", id: item.id, title: "Split it" });
		expect(retitled).toMatchObject({ title: "Split it", repository: "core" });
		expect((await setRepository(item.id, null)).repository).toBeUndefined();
	});

	it("prints the repository of an item, and clears it with --no-repository, an empty repository of the item tool", async () => {
		await addRepository("harness", join(hostDir(MAIN_HOST), "harness"));
		await addRepository("core", join(root, "core"));
		const repo = await projects(["repo", "list"]);
		expect(repo.stdout.split("\n")[0]).toMatch(/^core \//);

		const cwd = await mkdtemp(join(root, "cli-"));
		const orda = await checkout(join(cwd, "orda"));
		expect(await projects(["repo", "add", "orda", "orda"], {}, cwd)).toEqual({
			code: 0,
			stdout: `orda ${orda}\n`,
			stderr: "",
		});

		const added = await projects(["item", "add", "Drop", "the", "flag", "--repository", "orda"]);
		expect(added).toMatchObject({ code: 0, stderr: "" });
		const id = Number(/^○ (\d+) /.exec(added.stdout)?.[1]);
		expect(added.stdout).toBe(`○ ${id} inbox [orda] Drop the flag\n`);
		expect(await listed(id)).toMatchObject({ id, repository: "orda" });
		expect((await projects(["item", "set", String(id), "--no-repository"])).stdout).toBe(
			`○ ${id} inbox Drop the flag\n`,
		);
		expect(await listed(id)).not.toHaveProperty("repository");

		const usage = await projects(["item", "add", "x", "--no-repository"]);
		expect(usage).toMatchObject({ code: 1, stdout: "" });
		expect(usage.stderr).toMatch(/^Usage:/);

		expect((await projects(["item", "set", String(id), "--repository", "core"])).stdout).toBe(
			`○ ${id} inbox [core] Drop the flag\n`,
		);
		expect(await listed(id)).toMatchObject({ id, repository: "core" });
		expect((await projects(["item", "list"])).stdout.split("\n")).toContain(`○ ${id} inbox [core] Drop the flag`);
	});
});

describe("an old project store", () => {
	it("gains the repository column of the items, and keeps its items", async () => {
		const path = join(await mkdtemp(join(root, "old-store-")), "durable.sqlite");
		const old = new DatabaseSync(path);
		old.exec(`CREATE TABLE project_item (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	title TEXT NOT NULL,
	text TEXT,
	state TEXT NOT NULL,
	at INTEGER NOT NULL,
	"by" TEXT NOT NULL
);
INSERT INTO project_item (title, state, at, "by") VALUES ('Old', 'open', 1, 'cli');`);
		old.close();
		const db = await openNodeSqliteDatabase(path);

		try {
			const store = await ProjectStore.open(db);
			expect(await store.items()).toEqual([{ id: 1, title: "Old", state: "open", edges: [], at: 1, by: "cli" }]);
			await store.write((tx) => tx.addRepository({ name: "harness", path: "/x" }));
			await store.write(async (tx) => tx.putItem({ ...(await tx.item(1)), repository: "harness" }));
			expect(await store.item(1)).toMatchObject({ repository: "harness" });
		} finally {
			await db.close();
		}
	});
});
