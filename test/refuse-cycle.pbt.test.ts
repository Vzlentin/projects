import { type Gen, gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { expect } from "vite-plus/test";
import { refuseCycle } from "../src/projects/items.ts";
import type { StoreReader } from "../src/projects/project-store.ts";
import type { Edge, EdgeKind, WorkItem } from "../src/protocol/item.ts";

/** An edge of a generated graph: its kind, the item that stores it, and the item it needs for a `needs` edge. */
type GraphEdge = readonly [kind: EdgeKind, item: number, needed: number];

/** A reader of the items 1 to `size` with the edges `edges`, and the count of its reads. */
interface Reader {
	readonly tx: Pick<StoreReader, "item">;
	readonly reads: () => number;
}

const RUN = "run:20261120T143929-e08adff4";

const COMMIT = `commit:${"3fa9c1e".padEnd(40, "0")}`;

/**
 * The edge `edge` as the store gives it on its item: an outgoing `needs` or `landed` edge, or an incoming `serves` or
 * `shapes` edge. The store never gives an incoming `needs` edge with an item.
 */
function stored(edge: GraphEdge): Edge {
	const [kind, item, needed] = edge;
	const self = `item:${item}`;
	const common = { at: 1, by: "cli" };

	if (kind === "needs") return { from: self, kind, to: `item:${needed}`, ...common };

	if (kind === "landed") return { from: self, kind, to: COMMIT, ...common };

	if (kind === "serves") return { from: RUN, kind, to: self, ...common };

	return { from: "parley:plan", kind, to: self, ...common };
}

/**
 * A reader of the items 1 to `size`, each with the edges of `edges` that it stores, in their order. It fails after more
 * reads than items, so that a walk that does not end fails.
 */
function reader(size: number, edges: readonly GraphEdge[]): Reader {
	const items = new Map<number, WorkItem>();

	for (let id = 1; id <= size; id++) {
		items.set(id, { id, title: `Item ${id}`, state: "open", edges: [], at: 1, by: "cli" });
	}

	for (const edge of edges) items.get(edge[1])?.edges.push(stored(edge));
	let reads = 0;

	const item = async (id: number): Promise<WorkItem> => {
		reads++;

		if (reads > size) throw new Error(`More than ${size} reads`);
		const found = items.get(id);

		if (found === undefined) throw new Error(`Unknown item: ${id}`);

		return found;
	};

	return { tx: { item }, reads: () => reads };
}

/** The items that `start` reaches through one or more `needs` edges of `edges`, with the length of the shortest path. */
function needsReach(edges: readonly GraphEdge[], start: number): Map<number, number> {
	const reached = new Map<number, number>();
	let frontier = [start];

	for (let length = 1; frontier.length > 0; length++) {
		const following: number[] = [];

		for (const [kind, item, needed] of edges) {
			if (kind !== "needs" || !frontier.includes(item) || reached.has(needed)) continue;
			reached.set(needed, length);
			following.push(needed);
		}

		frontier = following;
	}

	return reached;
}

/** Whether the `needs` edges of `edges` between the items 1 to `size` have no cycle, by Kahn's algorithm. */
function acyclic(size: number, edges: readonly GraphEdge[]): boolean {
	const needs = edges.filter((edge) => edge[0] === "needs");
	const incoming = new Map<number, number>();

	for (let id = 1; id <= size; id++) incoming.set(id, 0);

	for (const [, , needed] of needs) incoming.set(needed, (incoming.get(needed) ?? 0) + 1);
	const free = [...incoming].flatMap(([id, count]) => (count === 0 ? [id] : []));
	let removed = 0;

	for (let id = free.pop(); id !== undefined; id = free.pop()) {
		removed++;

		for (const [, item, needed] of needs) {
			if (item !== id) continue;
			const count = (incoming.get(needed) ?? 0) - 1;
			incoming.set(needed, count);

			if (count === 0) free.push(needed);
		}
	}

	return removed === size;
}

/** The message of the refusal of `refuseCycle(tx, from, to)`, or nothing when it resolves. */
async function refusal(tx: Pick<StoreReader, "item">, from: number, to: number): Promise<string | undefined> {
	try {
		await refuseCycle(tx, from, to);

		return undefined;
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}
}

function cycleMessage(from: number, to: number): string {
	return `Item ${to} already needs item ${from}: an edge needs cannot make a cycle`;
}

const kinds = gen.frequency([
	[3, gen.constant("needs" as const)],
	[1, gen.constantFrom("landed" as const, "serves" as const, "shapes" as const)],
]);

/** An edge between the items 1 to `size`. */
function graphEdge(size: number): Gen<GraphEdge> {
	return gen.tuple(kinds, gen.int(1, size), gen.int(1, size));
}

/** A graph of 1 to 10 items with any edges, `needs` cycles and self-loops among them, and two of its items. */
const anyGraph = gen.int(1, 10).flatMap((size) =>
	gen.record({
		size: gen.constant(size),
		edges: gen.array(graphEdge(size), { maxLength: 30 }),
		from: gen.int(1, size),
		to: gen.int(1, size),
	}),
);

/**
 * A graph of the items 1 to `size` where `to` reaches a cycle of `needs` edges, and `from`, the item `size + 1`, that
 * only has edges out: no item reaches it.
 */
const cycleGraph = gen.int(1, 8).flatMap((size) =>
	gen.record({
		size: gen.constant(size),
		edges: gen.array(graphEdge(size), { maxLength: 20 }),
		cycle: gen.array(gen.int(1, size), { minLength: 1, maxLength: 5 }),
		exits: gen.array(gen.tuple(kinds, gen.int(1, size)), { maxLength: 5 }),
		to: gen.int(1, size),
	}),
);

/** A graph of 2 to 10 items whose `needs` edges have no cycle, and two distinct items of it. */
const dagGraph = gen.int(2, 10).flatMap((size) =>
	gen.record({
		size: gen.constant(size),
		ranks: gen.array(gen.int(0, 1000), { minLength: size, maxLength: size }),
		edges: gen.array(graphEdge(size), { maxLength: 30 }),
		from: gen.int(1, size),
		other: gen.int(1, size - 1),
	}),
);

propTest(
	"refuseCycle refuses exactly when a path of one or more needs edges goes from `to` to `from`",
	property(anyGraph, async ({ size, edges, from, to }, cx) => {
		const length = needsReach(edges, to).get(from);
		const expected = length === undefined ? undefined : cycleMessage(from, to);

		cx.collect(length === undefined ? "resolved" : length === 1 ? "refused, one edge" : "refused, path");
		expect(await refusal(reader(size, edges).tx, from, to)).toBe(expected);
	})
		.cover("resolved", 10)
		.cover("refused, one edge", 1)
		.cover("refused, path", 1),
);

propTest(
	"refuseCycle ends and reads each item at most once when `to` reaches a needs cycle that does not reach `from`",
	property(cycleGraph, async ({ size, edges, cycle, exits, to }) => {
		const from = size + 1;
		const loop = cycle.map((item, index): GraphEdge => ["needs", item, cycle[(index + 1) % cycle.length] ?? item]);
		const out = exits.map(([kind, needed]): GraphEdge => [kind, from, needed]);
		const all = [...edges, ["needs", to, cycle[0] ?? to] as const, ...loop, ...out];
		const { tx, reads } = reader(from, all);

		expect(needsReach(all, to).has(from)).toBe(false);
		expect(await refusal(tx, from, to)).toBeUndefined();
		expect(reads()).toBeLessThanOrEqual(size);
	}),
);

propTest(
	"an edge from `from` to `to` that refuseCycle accepts keeps the needs edges of a DAG without a cycle",
	property(dagGraph, async ({ size, ranks, edges, from, other }, cx) => {
		const to = other >= from ? other + 1 : other;
		const rank = (item: number) => ranks[item - 1] ?? 0;
		const dag = edges.filter(([kind, item, needed]) => kind !== "needs" || rank(item) > rank(needed));
		const linked = [...dag, ["needs", from, to] as const];

		expect(acyclic(size, dag)).toBe(true);
		const refused = (await refusal(reader(size, dag).tx, from, to)) !== undefined;

		cx.collect(refused ? "refused" : "linked");
		expect(acyclic(size, linked)).toBe(!refused);
	})
		.cover("refused", 5)
		.cover("linked", 10),
);
