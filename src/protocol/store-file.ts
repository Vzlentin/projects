/**
 * The store file, a JSON file of version 4: the lists of the store of a project, which `projects store load` writes into
 * the project store, the `project_` tables of `durable.sqlite`. `store load` refuses a file of another version.
 */
import { readFileSync } from "node:fs";
import { Todo, refParts, errorMessage, Ask } from "@vzlentin/harness/protocol";
import { type Static, Type } from "typebox";
import { Value } from "typebox/value";
import { edgeItem, edgeLine, Repository, WorkItem } from "./item.ts";
import { Message, Parley, Person, Rule, Thread } from "./project.ts";

/** The version of the shape of a store file. */
export const STORE_FILE_VERSION = 4;

/** The last change of the state of a message out: its time, and the caller of the change. */
export const StateChange = Type.Object({ at: Message.properties.at, by: Message.properties.by });

/** A message out of the file: its state, and `changed`, the last change of its state. */
export const OutFileMessage = Type.Object({
	...Message.properties,
	direction: Type.Literal("out"),
	changed: StateChange,
});

export type OutFileMessage = Static<typeof OutFileMessage>;

/** A message of the file, with its state. A message out has `changed`; a message in has none. */
export const FileMessage = Type.Union([
	Type.Object({ ...Message.properties, direction: Type.Literal("in"), changed: Type.Optional(Type.Never()) }),
	OutFileMessage,
]);

export type FileMessage = Static<typeof FileMessage>;

/**
 * The lists of the store: the persons, the threads with their messages, oldest first, the rules and the highest ID that
 * a rule had, the parleys, the asks, the todos of the project agent, the todos of each caller that is not a
 * conversation of the host, in caller order, the repositories, in name order, the items, each with its edges, and the
 * highest ID that an item had. The state of each message out is in its message. The load does not read the `last` of a
 * thread.
 */
export const StoreFile = Type.Object({
	version: Type.Literal(STORE_FILE_VERSION),
	persons: Type.Array(Person),
	threads: Type.Array(Type.Object({ ...Thread.properties, messages: Type.Array(FileMessage) })),
	rules: Type.Array(Rule),
	lastRule: Type.Integer({ minimum: 0 }),
	parleys: Type.Array(Parley),
	asks: Type.Array(Ask),
	todos: Type.Array(Todo),
	callerTodos: Type.Array(Type.Object({ caller: Type.String(), todos: Type.Array(Todo) })),
	repositories: Type.Array(Repository),
	items: Type.Array(WorkItem),
	lastItem: Type.Integer({ minimum: 0 }),
});

export type StoreFile = Static<typeof StoreFile>;

/** The count of each list of a store file that the project store keeps, in the order of the lines of `projects store load`. */
export type StoreCounts = {
	persons: number;
	threads: number;
	messages: number;
	rules: number;
	parleys: number;
	/** The messages out, each with its state in the outbox. */
	outbox: number;
	repositories: number;
	items: number;
};

const Versioned = Type.Object({ version: Type.Unknown() });

/**
 * The store file at `path`. It fails with one line when the file is not JSON, has another version than
 * `STORE_FILE_VERSION`, does not match the schema, has an ID twice in one list (the messages of all threads are one
 * list), has a caller twice in `callerTodos`, has a repository name or path twice, or has a reference that does not
 * resolve: a message that is not in the thread that it names, a rule whose source is no message of the file, an edge
 * that is not an edge of its item, or an item repository that is not in the file.
 */
export function parseStoreFile(path: string): StoreFile {
	let value: unknown;

	try {
		value = JSON.parse(readFileSync(path, "utf8"));
	} catch (error) {
		throw new Error(`${path} is not a store file: ${errorMessage(error)}`, { cause: error });
	}

	if (Value.Check(Versioned, value) && value.version !== STORE_FILE_VERSION) {
		throw new Error(
			`${path} has the version ${JSON.stringify(value.version)}: projects store load reads only the version ${STORE_FILE_VERSION}`,
		);
	}

	if (!Value.Check(StoreFile, value)) {
		const [error] = Value.Errors(StoreFile, value);

		throw new Error(
			`${path} is not a store file: ${[error?.instancePath, error?.message].filter((part) => part).join(" ")}`,
		);
	}

	const broken = brokenReference(value);

	if (broken !== undefined) throw new Error(`${path} is not a store file: ${broken}`);

	return value;
}

/** The first value of `values` that is there twice, or undefined when each one is there once. */
function twice<T>(values: readonly T[]): T | undefined {
	const seen = new Set<T>();

	for (const value of values) {
		if (seen.has(value)) return value;
		seen.add(value);
	}

	return undefined;
}

/** The first list of `file` that has an ID twice, as a reason, or undefined when each ID is there once. */
function duplicateId(file: StoreFile): string | undefined {
	const ids = (items: readonly { id: number }[]) => items.map((item) => item.id);

	const lists: [string, readonly number[]][] = [
		["persons", ids(file.persons)],
		["threads", ids(file.threads)],
		["messages", file.threads.flatMap((thread) => ids(thread.messages))],
		["rules", ids(file.rules)],
		["parleys", ids(file.parleys)],
		["asks", ids(file.asks)],
		["todos", ids(file.todos)],
		["items", ids(file.items)],
		...file.callerTodos.map((list): [string, readonly number[]] => [`todos of ${list.caller}`, ids(list.todos)]),
	];

	for (const [name, list] of lists) {
		const id = twice(list);

		if (id !== undefined) return `the ${name} have the ID ${id} twice`;
	}

	const caller = twice(file.callerTodos.map((list) => list.caller));

	if (caller !== undefined) return `callerTodos has the caller ${caller} twice`;
	const name = twice(file.repositories.map((repository) => repository.name));

	if (name !== undefined) return `the repositories have the name ${name} twice`;
	const path = twice(file.repositories.map((repository) => repository.path));

	return path === undefined ? undefined : `the repositories have the path ${path} twice`;
}

/** The first ID that is there twice or reference of `file` that does not resolve, or undefined when there is none. */
function brokenReference(file: StoreFile): string | undefined {
	const duplicate = duplicateId(file);

	if (duplicate !== undefined) return duplicate;
	const messages = new Set<number>();

	for (const thread of file.threads) {
		for (const message of thread.messages) {
			if (message.thread !== thread.id)
				return `message ${message.id} names the thread ${message.thread}, not ${thread.id}`;
			messages.add(message.id);
		}
	}

	const rule = file.rules.find((found) => found.source !== undefined && !messages.has(found.source));

	if (rule !== undefined) return `the source of the rule ${rule.id} is no message of the file`;

	return unknownAsk(file) ?? foreignEdge(file) ?? brokenNeeds(file) ?? unknownRepository(file);
}

/** The first item of `file` whose repository is no repository of the file, as a reason, or undefined when there is none. */
function unknownRepository(file: StoreFile): string | undefined {
	const names = new Set(file.repositories.map((repository) => repository.name));
	const item = file.items.find((found) => found.repository !== undefined && !names.has(found.repository));

	return item === undefined
		? undefined
		: `the repository ${item.repository} of the item ${item.id} is no repository of the file`;
}

/**
 * The first `needs` edge of `file` that goes to no item of the file, or the first cycle of `needs` edges, as a reason, or
 * undefined when there is none. It runs after `foreignEdge`, so each `needs` edge is stored on its `from` item.
 */
function brokenNeeds(file: StoreFile): string | undefined {
	const needs = new Map<number, number[]>(file.items.map((item) => [item.id, []]));

	for (const item of file.items) {
		for (const edge of item.edges) {
			if (edge.kind !== "needs") continue;
			const to = Number(refParts(edge.to).value);

			if (!needs.has(to)) return `the edge ${edgeLine(edge)} goes to no item of the file`;
			needs.get(item.id)?.push(to);
		}
	}

	const done = new Set<number>();

	for (const id of needs.keys()) {
		const cycle = needsCycle(id, needs, new Set(), done);

		if (cycle !== undefined) return `the needs edges make a cycle through the item ${cycle}`;
	}

	return undefined;
}

/**
 * The ID of an item on a cycle of `needs` that the walk from `id` reaches, or undefined when there is none. `path` holds
 * the items of the walk, and `done` the items whose walk found no cycle.
 */
function needsCycle(
	id: number,
	needs: ReadonlyMap<number, readonly number[]>,
	path: Set<number>,
	done: Set<number>,
): number | undefined {
	if (path.has(id)) return id;

	if (done.has(id)) return undefined;
	path.add(id);

	for (const to of needs.get(id) ?? []) {
		const cycle = needsCycle(to, needs, path, done);

		if (cycle !== undefined) return cycle;
	}

	path.delete(id);
	done.add(id);

	return undefined;
}

/** The first edge of an item of `file` that is not an edge of that item, as a reason, or undefined when there is none. */
function foreignEdge(file: StoreFile): string | undefined {
	for (const item of file.items) {
		const edge = item.edges.find((found) => edgeItem(found)?.id !== item.id);

		if (edge !== undefined) return `the edge ${edgeLine(edge)} is not an edge of the item ${item.id}`;
	}

	return undefined;
}

/** The first todo of `file` whose `ask` is no ask of the file, as a reason, or undefined when there is none. */
function unknownAsk(file: StoreFile): string | undefined {
	const asks = new Set(file.asks.map((ask) => ask.id));

	const lists = [
		{ of: "", todos: file.todos },
		...file.callerTodos.map((list) => ({ of: ` of ${list.caller}`, todos: list.todos })),
	];

	for (const { of, todos } of lists) {
		const todo = todos.find((found) => found.ask !== undefined && !asks.has(found.ask));

		if (todo !== undefined) return `the ask of the todo ${todo.id}${of} is no ask of the file`;
	}

	return undefined;
}

/** The count of each list of `file` that the project store keeps. */
export function storeCounts(file: StoreFile): StoreCounts {
	return {
		persons: file.persons.length,
		threads: file.threads.length,
		messages: file.threads.reduce((sum, thread) => sum + thread.messages.length, 0),
		rules: file.rules.length,
		parleys: file.parleys.length,
		outbox: file.threads.reduce(
			(sum, thread) => sum + thread.messages.filter((message) => message.direction === "out").length,
			0,
		),
		repositories: file.repositories.length,
		items: file.items.length,
	};
}
