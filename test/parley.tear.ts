/**
 * A tear model of the parleys. Rounds, answers, the reaction to an answered read-back, unlinks and ends overlap on the
 * real project store and the real asks of the host, in one `durable.sqlite`. A `fail` action makes the next storage
 * commit of the harness fail, after the callback of its `harness.commit` wrote the store: the model of a crash between
 * the two transactions. The host then opens the file again. Each commit of the harness, each unlink and each `fail` waits
 * at a gate of `DbGates`, so `--schedule random` or `pct` picks the order of the commits of the actions of a round.
 *
 * `--plant-bug` ends the parleys with `stale-read`, an end that does not read the parley again in its store write.
 * `--plant-bug --bug-name split-commit` ends them with an end that drops the open asks and writes the parley in one
 * commit.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type DbGates, dbGates } from "@anomaly/tear/host/db";
import { assert, type Choice, choice, expect, host, test } from "@anomaly/tear/mbt";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { type NodeSqliteDatabase, openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { setEntry } from "@vzlentin/harness/entries";
import type { EntryAsks } from "@vzlentin/harness/entry-api";
import { runHost } from "@vzlentin/harness/host";
import { hostDir, MAIN_HOST } from "@vzlentin/harness/hosts";
import { type AnswerInput, type Ask, type AskInput, isReadBack, type ParleyEnd } from "@vzlentin/harness/protocol";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { endContract, unlinkItem } from "../src/projects/items.ts";
import {
	closedWork,
	DROPPED_OPEN,
	endParley,
	parleyAsks,
	parleyReaction,
	writeAnswers,
	writeRound,
} from "../src/projects/parleys.ts";
import { ProjectStore } from "../src/projects/project-store.ts";
import type { Parley } from "../src/protocol/project.ts";
import { fixtureHandles } from "./fixtures/projects.ts";

const context = BACKGROUND_CONTEXT;

/** The slugs of the parleys of a trial: two, so that the actions of a round often touch the same parley. */
const SLUGS = ["alpha", "beta"] as const;

/** The planted bugs of the suite. */
const BUGS = ["stale-read", "split-commit"] as const;

type Bug = (typeof BUGS)[number];

/** The variables of `process.env` that the boot of the host sets or deletes, and then restores. */
const HOST_ENV = [
	"XDG_STATE_HOME",
	"XDG_CONFIG_HOME",
	"PI_CODING_AGENT_DIR",
	"HOME",
	"VAULT",
	"HARNESS_HOST",
	"PI_SESSION_ID",
	"PI_SESSION_FILE",
	"HC_TERMINAL_ID",
] as const;

/** The error of an injected failure of the storage commit. */
const STORAGE_FAILURE = "Injected failure of the storage commit";

/** The call of a round: an ask with options. */
const CALL: AskInput = {
	title: "Where",
	kind: "your call",
	options: [
		{ key: "a", label: "In the store" },
		{ key: "b", label: "In files" },
	],
	plan: "a",
	view: "The options side by side",
};

/** The read-back of a round: an ask with no options. */
const READ_BACK: AskInput = { title: "These are the terms" };

type Act =
	| { readonly op: "frame"; readonly slug: string }
	| { readonly op: "late"; readonly slug: string; readonly readBack: boolean }
	| { readonly op: "calls"; readonly slug: string; readonly calls: readonly number[] }
	| { readonly op: "own"; readonly slug: string; readonly readBack: number }
	| { readonly op: "ok"; readonly slug: string; readonly calls: readonly number[]; readonly readBack: number }
	| { readonly op: "react"; readonly slug: string; readonly ask: number }
	| { readonly op: "unlink"; readonly slug: string; readonly item: number }
	| { readonly op: "end"; readonly slug: string; readonly status: ParleyEnd; readonly by: string }
	| { readonly op: "fail" };

/** The reply of an action: done, a parley that an end ended, or the error of the action. */
const Reply = Type.Union([
	Type.Object({ outcome: Type.Literal("done") }),
	Type.Object({ outcome: Type.Literal("ended"), status: Type.String(), by: Type.String() }),
	Type.Object({ outcome: Type.Literal("error"), error: Type.String() }),
]);

type Reply = Type.Static<typeof Reply>;

/** A parley at quiet, with no time. */
type ParleyView = {
	readonly id: number;
	readonly slug: string;
	readonly status: Parley["status"];
	readonly by: string;
	readonly design_sense: string | null;
};

/** An ask at quiet, with no time. */
type AskView = {
	readonly id: number;
	readonly parley: number | null;
	readonly n: number | null;
	readonly readBack: boolean;
	readonly state: Ask["state"];
	readonly answer: string | null;
};

/** A work item at quiet, with its edges as `<from> <kind> <to>`, with no time. */
type ItemView = {
	readonly id: number;
	readonly title: string;
	readonly state: string;
	readonly edges: readonly string[];
};

type Snap = { readonly parleys: ParleyView[]; readonly asks: AskView[]; readonly items: ItemView[] };

/** Whether the next storage commit fails, and whether one failed since the stores opened. */
type Faults = { armed: boolean; failed: boolean };

/** The real stores on one `durable.sqlite`. */
type Stores = { readonly db: NodeSqliteDatabase; readonly harness: Harness; readonly store: ProjectStore };

type App = {
	readonly dir: string;
	readonly bug: Bug | undefined;
	readonly asks: EntryAsks;
	readonly faults: Faults;
	readonly gates: DbGates;
	stores: Stores;
};

/**
 * What the model keeps, by slug: the status and the caller of each parley that an end ended, the first terminal status
 * and caller of each parley, and the contracts whose item an unlink removed.
 */
type State = { ended: Record<string, Ended>; terminal: Record<string, Ended>; unlinked: string[] };

/** The status and the caller of a parley that ended. */
type Ended = { readonly status: string; readonly by: string };

/** The end of a parley, as `endParley` takes it. */
type End = { readonly slug: string; readonly status: ParleyEnd; readonly by: string };

let booted: Promise<EntryAsks> | undefined;

let scratch: string | undefined;

/**
 * The temporary directory of this process, which holds the directory of the host and the directory of each trial. The
 * exit of the process removes it.
 */
function scratchDir(): string {
	if (scratch === undefined) {
		const dir = mkdtempSync(join(tmpdir(), "parley-tear-"));
		process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
		scratch = dir;
	}

	return scratch;
}

/** The asks of the host, from one host of this process that loaded the projects fixture entry. */
function entryAsks(): Promise<EntryAsks> {
	booted ??= bootAsks();

	return booted;
}

/**
 * Runs a host in a temporary state with no vault, with the projects fixture entry, and gives its asks. The asks keep no
 * state of the host: each call works on the commit or the reader that it gets, so they serve every trial. It restores
 * `process.env` and removes the temporary state before it returns.
 */
async function bootAsks(): Promise<EntryAsks> {
	const saved = HOST_ENV.map((name) => [name, process.env[name]] as const);
	const root = await mkdtemp(join(scratchDir(), "host-"));

	try {
		await mkdir(join(root, "agent"));
		await mkdir(join(root, "home"));
		await writeFile(join(root, "agent", "settings.json"), JSON.stringify({ retry: { enabled: false } }));
		process.env.XDG_STATE_HOME = join(root, "state");
		process.env.XDG_CONFIG_HOME = join(root, "config");
		process.env.PI_CODING_AGENT_DIR = join(root, "agent");
		process.env.HOME = join(root, "home");

		for (const name of ["VAULT", "HARNESS_HOST", "PI_SESSION_ID", "PI_SESSION_FILE", "HC_TERMINAL_ID"]) {
			delete process.env[name];
		}

		setEntry("projects", fileURLToPath(new URL("fixtures/projects.ts", import.meta.url)));
		const running = await runHost({ host: MAIN_HOST, cwd: hostDir(MAIN_HOST), models: createModels() });

		if (running === undefined) throw new Error("Another host has the lock of the temporary state");
		await running.close();

		return fixtureHandles().asks;
	} finally {
		for (const [name, value] of saved) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}

		await rm(root, { recursive: true, force: true });
	}
}

/** Gives the planted bug `bug` of the run, and refuses a name that is not a planted bug. */
function parseBug(bug: string | undefined): Bug | undefined {
	if (bug === undefined) return undefined;
	const known = BUGS.find((name) => name === bug);

	if (known === undefined) throw new Error(`Unknown planted bug ${bug}: use ${BUGS.join(" or ")}`);

	return known;
}

/**
 * Opens the stores on `path`, with a storage whose commit fails once while `faults.armed` is set, and a harness whose
 * commits wait at a gate of `gates`.
 */
async function openStores(path: string, faults: Faults, gates: DbGates): Promise<Stores> {
	const db = await openNodeSqliteDatabase(path);
	const storage = await SqliteStorage.open(db);
	const commit = storage.commit.bind(storage);

	storage.commit = async (...args) => {
		if (!faults.armed) return commit(...args);
		faults.armed = false;
		faults.failed = true;

		throw new Error(STORAGE_FAILURE);
	};

	const harness = await Harness.open(storage, { models: createModels(), registry: createRegistry() }, context);
	const begin = harness.commit.bind(harness);

	harness.commit = async (...args) => {
		await gates.reached("commit");

		return begin(...args);
	};

	return { db, harness, store: await ProjectStore.open(db) };
}

/** Closes the stores of `app` after a failed storage commit, which failed its harness, and opens them again. */
async function reopen(app: App): Promise<void> {
	await app.stores.harness.close(context).catch(() => undefined);
	await app.stores.db.close();
	app.faults.failed = false;
	app.stores = await openStores(join(app.dir, "durable.sqlite"), app.faults, app.gates);
}

/**
 * The planted bug `stale-read`: `endParley` with its two commits, whose store write ends the parley of the first read,
 * outside the commit, and does not read it again.
 */
async function staleReadEnd(app: App, { slug, status, by }: End): Promise<Parley> {
	const { harness, store } = app.stores;
	const { asks } = app;
	const parley = await store.parleyBySlug(slug);

	if (parley.status === "open") {
		if (status !== "dropped") throw new Error(`Parley ${slug} is open: it ends only as dropped`);
		await harness.commit(async (tx) => {
			const open = parleyAsks(await asks.inCommit(tx), parley.id).filter((ask) => ask.state === "open");

			for (const ask of open) await asks.drop(tx, ask.id, by);
		}, context);
	} else if (parley.status !== "contract") {
		throw new Error(`Parley ${slug} is ${parley.status}: only an open parley or a contract ends`);
	}

	// oxlint-disable-next-line local/one-transaction-per-commit -- planted bug stale-read: the commits of endParley
	return await harness.commit(async (tx) => {
		const open = parleyAsks(await asks.inCommit(tx), parley.id).find((ask) => ask.state === "open");

		if (open?.parley !== undefined) throw new Error(`Parley ${slug} has open ask ${open.parley.n}: end it again`);

		/* oxlint-disable local/no-outer-read-in-commit -- planted bug stale-read: the write ends the parley of the first read */
		return await store.write(async (stx) => {
			if (parley.status === "open") {
				return endContract(stx, { ...parley, design_sense: parley.design_sense ?? DROPPED_OPEN }, status, by);
			}

			await closedWork(stx, parley.slug);

			return endContract(stx, parley, status, by);
		});
		/* oxlint-enable local/no-outer-read-in-commit */
	}, context);
}

/**
 * The planted bug `split-commit`: an end that drops the open asks and writes the parley in one commit of the harness.
 * The store write commits before the asks, so a failed storage commit keeps an ended parley with open asks.
 */
async function splitCommitEnd(app: App, { slug, status, by }: End): Promise<Parley> {
	const { harness, store } = app.stores;
	const { asks } = app;

	// oxlint-disable-next-line local/one-transaction-per-commit -- planted bug split-commit: the asks and the parley in one commit
	return await harness.commit(async (tx) => {
		const { id } = await store.parleyBySlug(slug);

		const open = parleyAsks(await asks.inCommit(tx), id).filter((ask) => ask.state === "open");

		for (const ask of open) await asks.drop(tx, ask.id, by);

		return await store.write(async (stx) => {
			const current = await stx.parley(id);

			if (current.status === "open") {
				if (status !== "dropped") throw new Error(`Parley ${slug} is open: it ends only as dropped`);

				return endContract(stx, { ...current, design_sense: current.design_sense ?? DROPPED_OPEN }, status, by);
			}

			if (current.status !== "contract") {
				throw new Error(`Parley ${slug} is ${current.status}: only an open parley or a contract ends`);
			}

			await closedWork(stx, current.slug);

			return endContract(stx, current, status, by);
		});
	}, context);
}

/** Ends a parley with the end of the planted bug of `app`, or with `endParley`. */
async function end(app: App, input: End): Promise<Parley> {
	if (app.bug === "stale-read") return staleReadEnd(app, input);

	if (app.bug === "split-commit") return splitCommitEnd(app, input);

	return endParley(app.stores.harness, app.stores.store, app.asks, input, context);
}

/** Writes `answers` of the user in one commit, as the `ask answer` request does. */
async function answer(app: App, answers: readonly AnswerInput[]): Promise<void> {
	const { harness, store } = app.stores;

	await harness.commit(
		(tx) => writeAnswers(tx, store, app.asks, answers, "user", { kind: "user" }, ROOT_CONVERSATION_ID),
		context,
	);
}

/** Delivers the event of the answered ask `id` to `parleyReaction`, as the host does after the answer. */
async function react(app: App, id: number): Promise<void> {
	const { harness, store } = app.stores;
	const ask = (await app.asks.read(harness, context)).asks.find((found) => found.id === id);

	if (ask === undefined) throw new Error(`No ask ${id}`);
	const handler = parleyReaction({ harness, store, asks: app.asks, warn: () => undefined });
	await handler({ key: `answered:${id}`, ask }, { signal: new AbortController().signal });
}

/** Carries out the action `act` on `app`. */
async function run(app: App, act: Act): Promise<Reply> {
	const { harness, store } = app.stores;

	switch (act.op) {
		case "frame": {
			const parley = { slug: act.slug, title: `Parley ${act.slug}`, goal: "Pick the place." };
			await writeRound(harness, store, app.asks, { parley, asks: [CALL, READ_BACK] }, "pi-1", context);
			break;
		}

		case "late": {
			const asks = act.readBack ? [CALL, READ_BACK] : [CALL];
			await writeRound(harness, store, app.asks, { parley: { slug: act.slug }, asks }, "pi-1", context);
			break;
		}

		case "calls":
			await answer(
				app,
				act.calls.map((n) => ({ slug: act.slug, n, answer: "a" })),
			);
			break;
		case "own":
			await answer(app, [{ slug: act.slug, n: act.readBack, answer: "own", label: "Name the terms again" }]);
			break;
		case "ok":
			await answer(app, [
				...act.calls.map((n) => ({ slug: act.slug, n, answer: "a" })),
				{ slug: act.slug, n: act.readBack, answer: "ok" },
			]);
			break;
		case "react":
			await react(app, act.ask);
			break;
		case "unlink":
			await app.gates.reached("unlink");
			await store.write((tx) => unlinkItem(tx, { from: `parley:${act.slug}`, kind: "shapes", to: `item:${act.item}` }));
			break;
		case "end": {
			const ended = await end(app, act);

			return { outcome: "ended", status: ended.status, by: ended.by };
		}

		case "fail":
			await app.gates.reached("fail");
			app.faults.armed = true;
			break;
	}

	return { outcome: "done" };
}

/** The message of the error `cause`. */
function errorText(cause: unknown): string {
	return cause instanceof Error ? cause.message : String(cause);
}

/** Carries out the action `act` on `app`, and gives its error as a reply. */
async function attempt(app: App, act: Act): Promise<Reply> {
	try {
		return await run(app, act);
	} catch (cause) {
		return { outcome: "error", error: errorText(cause) };
	}
}

/** The stores of `app` at quiet, with no time. */
async function snapshot(app: App): Promise<Snap> {
	const { harness, store } = app.stores;
	const asks = (await app.asks.read(harness, context)).asks;

	return {
		parleys: (await store.parleys()).map((parley) => ({
			id: parley.id,
			slug: parley.slug,
			status: parley.status,
			by: parley.by,
			design_sense: parley.design_sense ?? null,
		})),
		asks: asks.map((ask) => ({
			id: ask.id,
			parley: ask.parley?.id ?? null,
			n: ask.parley?.n ?? null,
			readBack: isReadBack(ask),
			state: ask.state,
			answer: ask.state === "answered" ? ask.answer : null,
		})),
		items: (await store.items()).map((item) => ({
			id: item.id,
			title: item.title,
			state: item.state,
			edges: item.edges.map((edge) => `${edge.from} ${edge.kind} ${edge.to}`),
		})),
	};
}

const project = host<App, Act, Reply, Snap>({
	async open(ctx) {
		const asks = await entryAsks();
		const dir = await mkdtemp(join(scratchDir(), "trial-"));
		const faults = { armed: false, failed: false };
		const gates = dbGates();
		const stores = await openStores(join(dir, "durable.sqlite"), faults, gates);

		return { dir, bug: parseBug(ctx.bug), asks, faults, gates, stores };
	},
	scheduler: (app) => app.gates,
	act: attempt,
	round: (app, acts) => Promise.all(acts.map((act, at) => app.gates.task(`act${at}`, () => attempt(app, act)))),
	async settle(app) {
		app.faults.armed = false;

		if (app.faults.failed) await reopen(app);
	},
	observe: snapshot,
	async close(app) {
		await app.stores.harness.close(context).catch(() => undefined);
		await app.stores.db.close();
		await rm(app.dir, { recursive: true, force: true });
	},
});

/** The choices of the parley `slug` in the snapshot `snap`. */
function parleyChoices(snap: Snap, slug: string): Choice<Act>[] {
	const parley = snap.parleys.find((found) => found.slug === slug);

	if (parley === undefined) return [choice<Act>({ op: "frame", slug }, 4)];

	if (parley.status === "done" || parley.status === "dropped") {
		return [choice<Act>({ op: "end", slug, status: "dropped", by: "pi-2" })];
	}

	const asks = snap.asks.filter((ask) => ask.parley === parley.id);
	const calls = asks.flatMap((ask) => (ask.state === "open" && !ask.readBack && ask.n !== null ? [ask.n] : []));
	const okReadBack = asks.find((ask) => ask.readBack && ask.state === "answered" && ask.answer === "ok");
	const openReadBack = asks.find((ask) => ask.readBack && ask.state === "open");

	const reacts =
		okReadBack === undefined
			? []
			: [
					choice<Act>({ op: "react", slug, ask: okReadBack.id }, 4),
					choice<Act>({ op: "react", slug, ask: okReadBack.id }),
				];

	if (parley.status === "contract") {
		const linked = snap.items.find((item) => item.edges.includes(`parley:${slug} shapes item:${item.id}`));

		return [
			choice<Act>({ op: "end", slug, status: "done", by: "pi-1" }, 3),
			choice<Act>({ op: "end", slug, status: "done", by: "pi-2" }, 3),
			choice<Act>({ op: "end", slug, status: "dropped", by: "pi-1" }, 2),
			choice<Act>({ op: "end", slug, status: "dropped", by: "pi-2" }, 2),
			...reacts.slice(1),
			...(linked === undefined ? [] : [choice<Act>({ op: "unlink", slug, item: linked.id }, 6)]),
		];
	}

	const answers =
		openReadBack?.n === undefined || openReadBack.n === null
			? []
			: [
					choice<Act>({ op: "ok", slug, calls, readBack: openReadBack.n }, 4),
					choice<Act>({ op: "own", slug, readBack: openReadBack.n }),
				];

	return [
		choice<Act>({ op: "late", slug, readBack: openReadBack === undefined && okReadBack === undefined }, 2),
		...(calls.length === 0 ? [] : [choice<Act>({ op: "calls", slug, calls })]),
		...answers,
		...reacts,
		choice<Act>({ op: "end", slug, status: "dropped", by: "pi-1" }, 2),
		choice<Act>({ op: "end", slug, status: "dropped", by: "pi-2" }, 2),
		choice<Act>({ op: "end", slug, status: "done", by: "pi-1" }),
	];
}

/** The invariants of the parley `parley` in the snapshot `snap`, with what `state` keeps. */
function checkParley(
	snap: Snap,
	state: { readonly terminal: Readonly<State["terminal"]>; readonly unlinked: readonly string[] },
	parley: ParleyView,
): void {
	const { slug, status } = parley;
	const asks = snap.asks.filter((ask) => ask.parley === parley.id);
	const terminal = status === "done" || status === "dropped";
	// `parleyReaction` gives each contract its item, with the title of its parley: no other action adds an item.
	const item = snap.items.find((found) => found.title === `Parley ${slug}`);
	const linked = snap.items.filter((found) => found.edges.includes(`parley:${slug} shapes item:${found.id}`));

	if (terminal) {
		assert(
			!asks.some((ask) => ask.state === "open"),
			"ended-parley-has-no-open-ask",
			`${slug} is ${status} with an open ask`,
		);
		assert(
			!linked.some((found) => found.state === "open"),
			"no-end-of-contract-with-open-item",
			`${slug} is ${status} and shapes an open item`,
		);
	}

	const first = state.terminal[slug];

	const now: Ended = { status, by: parley.by };

	if (first !== undefined) expect(now, "terminal-status-is-final").toEqual(first);

	if (item !== undefined) {
		assert(
			status !== "open" && parley.design_sense !== DROPPED_OPEN,
			"open-end-never-overwrites-contract",
			`${slug} was a contract and is ${status} with the design sense ${parley.design_sense}`,
		);
	}

	if (status === "contract" || item !== undefined) {
		const ok = asks.some((ask) => ask.readBack && ask.state === "answered" && ask.answer === "ok");
		assert(
			ok && !asks.some((ask) => ask.state === "open"),
			"contract-needs-ok-read-back",
			`${slug} is ${status} with ${ok ? "an open ask" : "no read-back answered ok"}`,
		);
		assert(parley.design_sense !== null, "contract-has-design-sense", `${slug} is ${status} with no design sense`);
	}

	if (status === "contract" && !state.unlinked.includes(slug)) {
		assert(linked.length > 0, "contract-shapes-an-item", `${slug} is a contract that shapes no item`);
	}

	if (status === "done")
		assert(item !== undefined, "open-parley-never-ends-done", `${slug} is done and was never a contract`);
}

export default test<Act, State, { project: typeof project }>({
	id: "parley-ends",
	maxSteps: 14,
	concurrency: 2,
	bug: "stale-read",
	hosts: { project },
	state: () => ({ ended: {}, terminal: {}, unlinked: [] }),
	choices(w) {
		const snap = w.snapshots.project;

		return [...SLUGS.flatMap((slug) => parleyChoices(snap, slug)), choice<Act>({ op: "fail" })];
	},
	act(w, act) {
		w.hosts.project.send(act);
	},
	reply(w, sent, reply) {
		const parsed = Value.Parse(Reply, reply);
		const { action } = sent;

		if (action.op === "unlink" && parsed.outcome === "done" && !w.state.unlinked.includes(action.slug)) {
			w.state.unlinked.push(action.slug);
		}

		if (action.op === "end" && parsed.outcome === "ended") {
			const first = w.state.ended[action.slug];
			assert(
				first === undefined,
				"one-end-per-parley",
				`${action.slug} ended as ${parsed.status} by ${parsed.by} after ${first?.status} by ${first?.by}`,
			);
			w.state.ended[action.slug] = { status: parsed.status, by: parsed.by };
			w.state.terminal[action.slug] ??= { status: parsed.status, by: parsed.by };
		}

		// A storage failure after the store write of an end keeps a terminal parley that no end reply names.
		for (const parley of w.snapshots.project.parleys) {
			if (parley.status === "done" || parley.status === "dropped") {
				w.state.terminal[parley.slug] ??= { status: parley.status, by: parley.by };
			}
		}
	},
	check(w) {
		for (const parley of w.snapshots.project.parleys) checkParley(w.snapshots.project, w.state, parley);
	},
});
