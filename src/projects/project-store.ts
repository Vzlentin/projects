/**
 * The project store: the persons, the threads with their persons, the messages, the rules, the parleys, the work
 * items with their edges, and the repositories of the project, as plain tables in `durable.sqlite`. Each table and each index has a name that
 * starts with `project_`. The store runs on the handle of `durable.sqlite` that the host opens, and never closes it.
 * The host is the only writer: a write is one transaction, and the store tells its listeners the table and the ID of
 * each object that it changed, after the commit, or after the `harness.commit` that the write is part of. A plain
 * transaction, such as the import of a store file, tells no listener. Each table gives the next ID of its list and
 * never gives an ID again. The edges give the items of each end, and the `needs` edges that go to an item.
 *
 * The callback of `harness.commit` runs before the storage transaction of that commit, so a store write in the callback
 * and the commit of the asks are two transactions: the store write commits first. A store write must not call the
 * storage of the host: the storage waits on the same handle behind the write, and the write never settles.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/chord/sqlite";
import { ParleyFields } from "@vzlentin/harness/protocol";
import { type TSchema, Type } from "typebox";
import { Value } from "typebox/value";
import {
	Edge,
	type EdgeInput,
	type EdgeItem,
	edgeItem,
	type ItemState,
	Repository,
	WorkItem,
} from "../protocol/item.ts";
import { type Author, Message, Parley, Person, Rule, type RuleFilter, Thread } from "../protocol/project.ts";
import { FileMessage, OutFileMessage } from "../protocol/store-file.ts";

/** A table whose last ID `sqlite_sequence` keeps and the store reads or sets. */
type SequenceTable = "project_rule" | "project_parley" | "project_item";

/** The file of the host that holds the project store, in the state directory of the host. */
export const DURABLE_FILE = "durable.sqlite";

/**
 * The tables. An author that is `user` is NULL in its person column. The evidence of a parley is a JSON array of texts.
 * An edge keeps the order of its writes by its row ID. The repository of an item is the name of a repository.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS project_person (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS project_thread (id INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS project_thread_person (
	thread INTEGER NOT NULL REFERENCES project_thread (id),
	person INTEGER NOT NULL,
	PRIMARY KEY (thread, person)
);
CREATE TABLE IF NOT EXISTS project_message (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	thread INTEGER NOT NULL REFERENCES project_thread (id),
	person INTEGER,
	direction TEXT NOT NULL,
	state TEXT NOT NULL,
	at INTEGER NOT NULL,
	text TEXT NOT NULL,
	"by" TEXT NOT NULL,
	changed_at INTEGER,
	changed_by TEXT
);
CREATE INDEX IF NOT EXISTS project_message_thread ON project_message (thread);
CREATE TABLE IF NOT EXISTS project_rule (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	name TEXT NOT NULL,
	kind TEXT NOT NULL,
	value TEXT NOT NULL,
	status TEXT NOT NULL,
	said_by INTEGER,
	source INTEGER REFERENCES project_message (id),
	thread INTEGER REFERENCES project_thread (id),
	replaces INTEGER,
	at INTEGER NOT NULL,
	"by" TEXT NOT NULL,
	words TEXT
);
CREATE TABLE IF NOT EXISTS project_parley (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	slug TEXT NOT NULL UNIQUE,
	title TEXT NOT NULL,
	goal TEXT NOT NULL,
	evidence TEXT,
	design_sense TEXT,
	status TEXT NOT NULL,
	at INTEGER NOT NULL,
	"by" TEXT NOT NULL,
	context TEXT
);
CREATE TABLE IF NOT EXISTS project_item (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	title TEXT NOT NULL,
	text TEXT,
	state TEXT NOT NULL,
	at INTEGER NOT NULL,
	"by" TEXT NOT NULL,
	repository TEXT
);
CREATE TABLE IF NOT EXISTS project_repository (name TEXT PRIMARY KEY, path TEXT NOT NULL UNIQUE);
CREATE TABLE IF NOT EXISTS project_edge (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	"from" TEXT NOT NULL,
	kind TEXT NOT NULL,
	"to" TEXT NOT NULL,
	at INTEGER NOT NULL,
	"by" TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS project_edge_from ON project_edge ("from");
CREATE INDEX IF NOT EXISTS project_edge_to ON project_edge ("to");
`;

const MESSAGE_COLUMNS = `id, thread, COALESCE(person, 'user') AS "from", direction, state, at, text, "by", changed_at AS changedAt, changed_by AS changedBy`;

const RULE_COLUMNS = `id, name, kind, value, status, COALESCE(said_by, 'user') AS saidBy, source, thread, words, replaces, at, "by"`;

const PARLEY_COLUMNS = `id, slug, title, goal, evidence, design_sense, status, at, "by", context`;

const ITEM_COLUMNS = `id, title, text, repository, state, at, "by"`;

const EDGE_COLUMNS = `"from", kind, "to", at, "by"`;

/**
 * The columns of a thread `t`: its `last` is the greatest `at` of its messages, and its persons, in the order that they
 * joined, are a JSON array.
 */
const THREAD_COLUMNS = `t.id, t.topic, (SELECT max(at) FROM project_message WHERE thread = t.id) AS last,
	(SELECT json_group_array(person ORDER BY rowid) FROM project_thread_person WHERE thread = t.id) AS persons`;

/** The columns of an item `i`, with its own edges, in the order of their writes, as a JSON array. */
const ITEM_WITH_EDGES_COLUMNS = `${ITEM_COLUMNS},
	(SELECT json_group_array(json_object('from', "from", 'kind', kind, 'to', "to", 'at', at, 'by', "by") ORDER BY id)
		FROM project_edge WHERE "from" = 'item:' || i.id OR ("to" = 'item:' || i.id AND kind <> 'needs')) AS edges`;

/** A parley row, with its evidence as JSON text. */
const ParleyRow = Type.Object({
	...ParleyFields,
	design_sense: Type.Optional(Type.String()),
	evidence: Type.Optional(Type.String()),
	status: Type.String(),
	context: Type.Optional(Type.String()),
});

/** An item row, with its edges as JSON text. */
const ItemRow = Type.Object({ ...Type.Omit(WorkItem, ["edges"]).properties, edges: Type.String() });

/** A thread row, with its persons as JSON text. */
const ThreadRow = Type.Object({ ...Type.Omit(Thread, ["persons"]).properties, persons: Type.String() });

/** A parley as a write gives it, with the next ID when it has none. */
type NewParley = DistributiveOmit<Parley, "id"> & { id?: number };

/** The fields of an item as a write gives them, with the next ID when it has none. */
type NewItem = Omit<WorkItem, "id" | "edges"> & { id?: number };

/** A message row, with the last change of the state of a message out in two columns. */
const MessageRow = Type.Object({
	...Message.properties,
	changedAt: Type.Optional(Message.properties.at),
	changedBy: Type.Optional(Message.properties.by),
});

/** A table whose objects a write tells its listeners. */
export type ChangedTable = "person" | "thread" | "message" | "rule" | "parley" | "item";

/**
 * A change of a write: the table and the ID of an object that it added, changed or removed. A change of an edge is a
 * change of its item.
 */
export type StoreChange = { readonly table: ChangedTable; readonly id: number };

/**
 * A listener of the writes. It gets one change for each object that a write changed, in the order of their last change.
 * It must not throw and must not call the store.
 */
export type StoreListener = (changes: readonly StoreChange[]) => void;

/** The message of a call of the store while a write of the same context runs. */
const WRITE_IN_PROGRESS = "A write of the project store is in progress";

/** The reads of the store. */
export class StoreReader {
	readonly #executor: SqliteExecutor;

	constructor(executor: SqliteExecutor) {
		this.#executor = executor;
	}

	/** The executor that each read runs on. */
	protected get executor(): SqliteExecutor {
		return this.#executor;
	}

	/** The persons, in ID order. */
	async persons(): Promise<Person[]> {
		return this.#rows(Person, "SELECT id, name FROM project_person ORDER BY id");
	}

	/** The person `id`. An ID of no person fails with `Unknown person: <id>`. */
	async person(id: number): Promise<Person> {
		return (
			(await this.#rows(Person, "SELECT id, name FROM project_person WHERE id = ?", id))[0] ?? unknown("person", id)
		);
	}

	/** The threads, in ID order, each with its persons in the order that they joined. */
	async threads(): Promise<Thread[]> {
		return this.#threads(`SELECT ${THREAD_COLUMNS} FROM project_thread AS t ORDER BY t.id`);
	}

	/** The thread `id`. An ID of no thread fails with `Unknown thread: <id>`. */
	async thread(id: number): Promise<Thread> {
		return (
			(await this.#threads(`SELECT ${THREAD_COLUMNS} FROM project_thread AS t WHERE t.id = ?`, id))[0] ??
			unknown("thread", id)
		);
	}

	/** The messages of the thread `thread`, in ID order. */
	async messages(thread: number): Promise<FileMessage[]> {
		return this.#messages(
			FileMessage,
			`SELECT ${MESSAGE_COLUMNS} FROM project_message WHERE thread = ? ORDER BY id`,
			thread,
		);
	}

	/** The message `id`. An ID of no message fails with `Unknown message: <id>`. */
	async message(id: number): Promise<FileMessage> {
		return (
			(await this.#messages(FileMessage, `SELECT ${MESSAGE_COLUMNS} FROM project_message WHERE id = ?`, id))[0] ??
			unknown("message", id)
		);
	}

	/** The messages out, in ID order: with `thread`, only those of that thread. */
	async outMessages(thread?: number): Promise<OutFileMessage[]> {
		return this.#messages(
			OutFileMessage,
			`SELECT ${MESSAGE_COLUMNS} FROM project_message WHERE direction = 'out' AND (?1 IS NULL OR thread = ?1) ORDER BY id`,
			thread ?? null,
		);
	}

	/** The rules, in ID order: with `filter`, only those of its kind and its status. */
	async rules(filter: RuleFilter): Promise<Rule[]> {
		return this.#rows(
			Rule,
			`SELECT ${RULE_COLUMNS} FROM project_rule WHERE (?1 IS NULL OR kind = ?1) AND (?2 IS NULL OR status = ?2) ORDER BY id`,
			filter.kind ?? null,
			filter.status ?? null,
		);
	}

	/** The rule `id`. An ID of no rule fails with `Unknown rule: <id>`. */
	async rule(id: number): Promise<Rule> {
		return (await this.findRule(id)) ?? unknown("rule", id);
	}

	/** The rule `id`, or `undefined` when there is no such rule. */
	async findRule(id: number): Promise<Rule | undefined> {
		return (await this.#rows(Rule, `SELECT ${RULE_COLUMNS} FROM project_rule WHERE id = ?`, id))[0];
	}

	/** The rules that have the message `source` as their source, in ID order. */
	async rulesWithSource(source: number): Promise<Rule[]> {
		return this.#rows(Rule, `SELECT ${RULE_COLUMNS} FROM project_rule WHERE source = ? ORDER BY id`, source);
	}

	/** The highest ID that a rule had, also a rule that is gone, or 0 when no rule was set. */
	async lastRule(): Promise<number> {
		return (await this.#sequence("project_rule")) ?? 0;
	}

	/** The highest ID that a parley had, or 0 when no parley was added. */
	async lastParley(): Promise<number> {
		return (await this.#sequence("project_parley")) ?? 0;
	}

	/** The parleys, in ID order. */
	async parleys(): Promise<Parley[]> {
		return this.#parleys(`SELECT ${PARLEY_COLUMNS} FROM project_parley ORDER BY id`);
	}

	/** The parley `id`. An ID of no parley fails with `Unknown parley: <id>`. */
	async parley(id: number): Promise<Parley> {
		return (await this.findParley(id)) ?? unknown("parley", id);
	}

	/** The parley `id`, or `undefined` when there is no such parley. */
	async findParley(id: number): Promise<Parley | undefined> {
		return (await this.#parleys(`SELECT ${PARLEY_COLUMNS} FROM project_parley WHERE id = ?`, id))[0];
	}

	/** The parley `slug`. A slug of no parley fails with `Unknown parley: <slug>`. */
	async parleyBySlug(slug: string): Promise<Parley> {
		return (await this.findParleyBySlug(slug)) ?? unknown("parley", slug);
	}

	/** The parley `slug`, or `undefined` when there is no such parley. */
	async findParleyBySlug(slug: string): Promise<Parley | undefined> {
		return (await this.#parleys(`SELECT ${PARLEY_COLUMNS} FROM project_parley WHERE slug = ?`, slug))[0];
	}

	/** The items, in ID order, each with its own edges: with `state`, only those in that state. */
	async items(state?: ItemState): Promise<WorkItem[]> {
		return this.#items(
			`SELECT ${ITEM_WITH_EDGES_COLUMNS} FROM project_item AS i WHERE (?1 IS NULL OR state = ?1) ORDER BY id`,
			state ?? null,
		);
	}

	/**
	 * The item `id`, in any state, with its own edges in the order of their writes: the edges from the item, and the
	 * edges to it that are not `needs`. An ID of no item fails with `Unknown item: <id>`.
	 */
	async item(id: number): Promise<WorkItem> {
		return (await this.findItem(id)) ?? unknown("item", id);
	}

	/** The item `id` with its own edges, or `undefined` when there is no such item. */
	async findItem(id: number): Promise<WorkItem | undefined> {
		return (await this.#items(`SELECT ${ITEM_WITH_EDGES_COLUMNS} FROM project_item AS i WHERE id = ?`, id))[0];
	}

	/** The `needs` edges that go to the item `id` from other items, in the ID order of those items. */
	async incomingNeeds(id: number): Promise<Edge[]> {
		return this.#rows(
			Edge,
			`SELECT ${EDGE_COLUMNS} FROM project_edge WHERE kind = 'needs' AND "to" = ? ORDER BY CAST(substr("from", 6) AS INTEGER), id`,
			`item:${id}`,
		);
	}

	/** The IDs of the items whose edges come from `end`, a `run:`, a `parley:` or an `agent:` reference, in ID order. */
	async itemsFrom(end: string): Promise<number[]> {
		const rows = await this.#rows(
			Type.Object({ id: Type.Integer() }),
			`SELECT DISTINCT CAST(substr("to", 6) AS INTEGER) AS id FROM project_edge WHERE "from" = ? AND "to" LIKE 'item:%' ORDER BY id`,
			end,
		);

		return rows.map((row) => row.id);
	}

	/** The repositories, in name order. */
	async repositories(): Promise<Repository[]> {
		return this.#rows(Repository, "SELECT name, path FROM project_repository ORDER BY name");
	}

	/** The highest ID that an item had, or `undefined` when the store has no counter of the IDs of items. */
	async lastItem(): Promise<number | undefined> {
		return this.#sequence("project_item");
	}

	/** The last ID that the table `table` gave, or `undefined` when it has none. */
	async #sequence(table: SequenceTable): Promise<number | undefined> {
		const [row] = await this.#rows(
			Type.Object({ seq: Type.Integer() }),
			"SELECT seq FROM sqlite_sequence WHERE name = ?",
			table,
		);

		return row?.seq;
	}

	/** The parleys of `sql` with `params`. */
	async #parleys(sql: string, ...params: SqliteValue[]): Promise<Parley[]> {
		const rows = await this.#rows(ParleyRow, sql, ...params);

		return rows.map(({ evidence, ...parley }) =>
			Value.Parse(Parley, evidence === undefined ? parley : { ...parley, evidence: JSON.parse(evidence) }),
		);
	}

	/** The items of `sql` with `params`, each with its own edges. */
	async #items(sql: string, ...params: SqliteValue[]): Promise<WorkItem[]> {
		const rows = await this.#rows(ItemRow, sql, ...params);

		return rows.map(({ edges, ...item }) => ({ ...item, edges: Value.Parse(Type.Array(Edge), JSON.parse(edges)) }));
	}

	/** The threads of `sql` with `params`, each with its persons. */
	async #threads(sql: string, ...params: SqliteValue[]): Promise<Thread[]> {
		const rows = await this.#rows(ThreadRow, sql, ...params);

		return rows.map(({ persons, ...thread }) => Value.Parse(Thread, { ...thread, persons: JSON.parse(persons) }));
	}

	/** The messages of `sql` with `params`, each parsed with `schema`. */
	async #messages<T extends TSchema>(schema: T, sql: string, ...params: SqliteValue[]) {
		const rows = await this.#rows(MessageRow, sql, ...params);

		return rows.map(({ changedAt, changedBy, ...message }) =>
			Value.Parse(
				schema,
				changedAt === undefined ? message : { ...message, changed: { at: changedAt, by: changedBy } },
			),
		);
	}

	/** The rows of `sql` with `params`, each without its NULL columns and parsed with `schema`. */
	async #rows<T extends TSchema>(schema: T, sql: string, ...params: SqliteValue[]) {
		const rows = await this.executor.all<Record<string, SqliteValue>>(sql, ...params);

		return rows.map((row) => Value.Parse(schema, withoutNulls(row)));
	}
}

/** The writes of one transaction of the store, which record what they change. */
export class StoreTx extends StoreReader {
	/** The objects that the writes changed, by `<table>:<id>`, in the order of their last change. */
	readonly #changed = new Map<string, StoreChange>();

	/** One change for each object that the writes changed, in the order of their last change. */
	changes(): StoreChange[] {
		return [...this.#changed.values()];
	}

	/** Adds the person `person`, with the next ID when it has none, and gives it. */
	async addPerson(person: Omit<Person, "id"> & { id?: number }): Promise<Person> {
		const id = await this.#insert(
			"INSERT INTO project_person (id, name) VALUES (?, ?)",
			person.id ?? null,
			person.name,
		);

		this.#record("person", id);

		return { id, name: person.name };
	}

	/** Adds the thread `thread` with its persons, with the next ID when it has none, and gives it. */
	async addThread(thread: Omit<Thread, "id" | "last"> & { id?: number }): Promise<Thread> {
		const id = await this.#insert(
			"INSERT INTO project_thread (id, topic) VALUES (?, ?)",
			thread.id ?? null,
			thread.topic,
		);

		for (const person of thread.persons) await this.#join(id, person);
		this.#record("thread", id);

		return { id, topic: thread.topic, persons: [...thread.persons] };
	}

	/** Adds the person `person` to the thread `thread`, as its last person. */
	async joinThread(thread: number, person: number): Promise<void> {
		await this.#join(thread, person);
		this.#record("thread", thread);
	}

	/** Adds the message `message`, with the next ID when it has none, and gives it. */
	async addMessage(message: DistributiveOmit<FileMessage, "id"> & { id?: number }): Promise<FileMessage> {
		const id = await this.#insert(
			`INSERT INTO project_message (id, thread, person, direction, state, at, text, "by", changed_at, changed_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			message.id ?? null,
			...messageValues(message),
		);

		this.#record("message", id);
		this.#record("thread", message.thread);

		return { ...message, id };
	}

	/** Writes `message` over the message of its ID. */
	async putMessage(message: FileMessage): Promise<void> {
		await this.executor.run(
			`UPDATE project_message SET thread = ?, person = ?, direction = ?, state = ?, at = ?, text = ?, "by" = ?, changed_at = ?, changed_by = ? WHERE id = ?`,
			...messageValues(message),
			message.id,
		);
		this.#record("message", message.id);
		this.#record("thread", message.thread);
	}

	/** Removes the message `message` from its thread. */
	async removeMessage(message: Pick<FileMessage, "id" | "thread">): Promise<void> {
		await this.executor.run("DELETE FROM project_message WHERE id = ?", message.id);
		this.#record("message", message.id);
		this.#record("thread", message.thread);
	}

	/** Adds the rule `rule`, with the next ID when it has none, and gives it. */
	async addRule(rule: Omit<Rule, "id"> & { id?: number }): Promise<Rule> {
		const id = await this.#insert(
			`INSERT INTO project_rule (id, name, kind, value, status, said_by, source, thread, words, replaces, at, "by") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			rule.id ?? null,
			...ruleValues(rule),
		);

		this.#record("rule", id);

		return { ...rule, id };
	}

	/** Writes `rule` over the rule of its ID. */
	async putRule(rule: Rule): Promise<void> {
		await this.executor.run(
			`UPDATE project_rule SET name = ?, kind = ?, value = ?, status = ?, said_by = ?, source = ?, thread = ?, words = ?, replaces = ?, at = ?, "by" = ? WHERE id = ?`,
			...ruleValues(rule),
			rule.id,
		);
		this.#record("rule", rule.id);
	}

	/** Removes the rule `id`. Its ID is never given again. */
	async removeRule(id: number): Promise<void> {
		await this.executor.run("DELETE FROM project_rule WHERE id = ?", id);
		this.#record("rule", id);
	}

	/** Makes `last` the highest ID that a rule had, when it is higher. */
	async raiseLastRule(last: number): Promise<void> {
		if (last > (await this.lastRule())) await this.#setSequence("project_rule", last);
	}

	/** Makes `last` the highest ID that a parley had, when it is higher. */
	async raiseLastParley(last: number): Promise<void> {
		if (last > (await this.lastParley())) await this.#setSequence("project_parley", last);
	}

	/** Adds the parley `parley`, with the next ID when it has none, and gives it. */
	async addParley(parley: NewParley): Promise<Parley> {
		const id = await this.#insert(
			`INSERT INTO project_parley (id, slug, title, goal, evidence, design_sense, status, at, "by", context) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
			parley.id ?? null,
			...parleyValues(parley),
		);

		this.#record("parley", id);

		return this.parley(id);
	}

	/** Writes `parley` over the parley of its ID. */
	async putParley(parley: Parley): Promise<void> {
		await this.executor.run(
			`UPDATE project_parley SET slug = ?, title = ?, goal = ?, evidence = ?, design_sense = ?, status = ?, at = ?, "by" = ?, context = ? WHERE id = ?`,
			...parleyValues(parley),
			parley.id,
		);
		this.#record("parley", parley.id);
	}

	/** Adds the item `item` with no edge, with the next ID when it has none, and gives it. */
	async addItem(item: NewItem): Promise<WorkItem> {
		const id = await this.#insert(
			`INSERT INTO project_item (id, title, text, repository, state, at, "by") VALUES (?, ?, ?, ?, ?, ?, ?)`,
			item.id ?? null,
			...itemValues(item),
		);

		this.#record("item", id);

		return this.item(id);
	}

	/** Writes the fields of `item` over the item of its ID. Its edges do not change. */
	async putItem(item: Omit<WorkItem, "edges">): Promise<void> {
		await this.executor.run(
			`UPDATE project_item SET title = ?, text = ?, repository = ?, state = ?, at = ?, "by" = ? WHERE id = ?`,
			...itemValues(item),
			item.id,
		);
		this.#record("item", item.id);
	}

	/** Adds the edge `edge` as the last edge of its item. */
	async addEdge(edge: Edge): Promise<void> {
		const { from, kind, to, at, by } = edge;
		await this.executor.run(
			`INSERT INTO project_edge ("from", kind, "to", at, "by") VALUES (?, ?, ?, ?, ?)`,
			from,
			kind,
			to,
			at,
			by,
		);
		this.#record("item", edgeEnds(edge).id);
	}

	/** Removes the edges with the ends and the kind of `edge`. */
	async removeEdge(edge: EdgeInput): Promise<void> {
		await this.executor.run(
			`DELETE FROM project_edge WHERE "from" = ? AND kind = ? AND "to" = ?`,
			edge.from,
			edge.kind,
			edge.to,
		);
		this.#record("item", edgeEnds(edge).id);
	}

	/** Adds the repository `repository`. A write tells no listener of it. */
	async addRepository(repository: Repository): Promise<void> {
		await this.executor.run(
			"INSERT INTO project_repository (name, path) VALUES (?, ?)",
			repository.name,
			repository.path,
		);
	}

	/**
	 * Writes `items`, each with its edges, with their IDs, and makes `last` the highest ID that an item had, when it is
	 * higher. The counter of the IDs of items exists after it, also with no item.
	 */
	async loadItems(items: readonly WorkItem[], last: number): Promise<void> {
		for (const { edges, ...item } of items) {
			await this.addItem(item);

			for (const edge of edges) await this.addEdge(edge);
		}

		const stored = await this.lastItem();

		if (stored === undefined || last > stored) await this.#setSequence("project_item", last);
	}

	async #setSequence(table: SequenceTable, last: number): Promise<void> {
		await this.executor.run("DELETE FROM sqlite_sequence WHERE name = ?", table);
		await this.executor.run("INSERT INTO sqlite_sequence (name, seq) VALUES (?, ?)", table, last);
	}

	/** Runs the insert `sql` with `params`, and gives the ID of its row. */
	async #insert(sql: string, ...params: SqliteValue[]): Promise<number> {
		const row = await this.executor.get<{ id: number }>(`${sql} RETURNING id`, ...params);

		if (row === undefined) throw new Error(`An insert gave no row: ${sql}`);

		return Number(row.id);
	}

	async #join(thread: number, person: number): Promise<void> {
		await this.executor.run("INSERT INTO project_thread_person (thread, person) VALUES (?, ?)", thread, person);
	}

	/** Records a change of the object `id` of `table`, as its last change. */
	#record(table: ChangedTable, id: number): void {
		const key = `${table}:${id}`;
		this.#changed.delete(key);
		this.#changed.set(key, { table, id });
	}
}

/**
 * The store of a project, on a handle that the caller opens and closes: the store never closes it. Each call of a
 * write and each read through the store itself, in the context of a write of this store, fails at once: the handle
 * would queue it behind that write, and it would never settle. Calls from other contexts wait for the write.
 */
export class ProjectStore extends StoreReader {
	readonly #db: SqliteDatabase;
	/** Marks the context of a write of this store. */
	readonly #writing = new AsyncLocalStorage<true>();
	readonly #listeners = new Set<StoreListener>();
	/** How many `writeAcross` calls run now. */
	#across = 0;
	/** The changes of the writes that commit while a `writeAcross` runs, which its listeners get after it. */
	#deferred: StoreChange[] = [];

	private constructor(db: SqliteDatabase) {
		super(db);
		this.#db = db;
	}

	/** Gives the store on the handle `db`, and creates its tables when they are not there. */
	static async open(db: SqliteDatabase): Promise<ProjectStore> {
		await db.exec(SCHEMA);
		await addItemRepository(db);

		return new ProjectStore(db);
	}

	protected override get executor(): SqliteExecutor {
		this.#refuseInWrite();

		return this.#db;
	}

	/**
	 * Runs `fn` in one transaction, and gives its result. A failure of `fn` rolls the transaction back. After the commit,
	 * each listener gets the changes of the write, when there are any. A write inside a write fails.
	 */
	async write<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T> {
		const [result, changes] = await this.#run(fn);

		if (this.#across > 0) this.#deferred.push(...changes);
		else this.#tell(changes);

		return result;
	}

	/**
	 * Runs `outer`, such as a `harness.commit` whose callback writes the store, and gives its result. Each write commits
	 * at once, but the listeners get the changes of the writes only once `outer` settles, and no `writeAcross` runs: a
	 * listener then reads the store and the asks with all of their writes.
	 */
	async writeAcross<T>(outer: () => Promise<T>): Promise<T> {
		this.#across += 1;

		try {
			return await outer();
		} finally {
			this.#across -= 1;

			if (this.#across === 0) {
				const changes = this.#deferred;
				this.#deferred = [];
				this.#tell(changes);
			}
		}
	}

	/** Calls `listener` after each write that changes something, and gives the function that stops it. */
	subscribe(listener: StoreListener): () => void {
		this.#listeners.add(listener);

		return () => this.#listeners.delete(listener);
	}

	/**
	 * Runs `fn` in one transaction, and gives its result. It commits once `fn` settles, and rolls back when `fn` fails. It
	 * tells no listener. A write inside it fails.
	 */
	async transaction<T>(fn: (tx: StoreTx) => Promise<T>): Promise<T> {
		const [result] = await this.#run(fn);

		return result;
	}

	/** Runs `fn` in one transaction of the handle, in the context of a write, and gives its result and its changes. */
	async #run<T>(fn: (tx: StoreTx) => Promise<T>): Promise<readonly [T, StoreChange[]]> {
		this.#refuseInWrite();

		return this.#db.transaction((handle) =>
			this.#writing.run(true, async () => {
				const tx = new StoreTx(handle);
				const result = await fn(tx);

				return [result, tx.changes()] as const;
			}),
		);
	}

	#refuseInWrite(): void {
		if (this.#writing.getStore() !== undefined) throw new Error(WRITE_IN_PROGRESS);
	}

	/** Gives `changes` to each listener, when there are any. */
	#tell(changes: readonly StoreChange[]): void {
		if (changes.length > 0) for (const listener of this.#listeners) listener(changes);
	}
}

/** Fails when `author` is a person that the store does not have. */
export async function knownAuthor(reader: StoreReader, author: Author): Promise<void> {
	if (author !== "user") await reader.person(author);
}

/** `message` with no `changed`, as a reply gives it. */
export function replyMessage(message: FileMessage): Message {
	const { changed: _, ...reply } = message;

	return reply;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

function messageValues(message: DistributiveOmit<FileMessage, "id">): SqliteValue[] {
	const { thread, from, direction, state, at, text, by, changed } = message;

	return [thread, personOf(from), direction, state, at, text, by, changed?.at ?? null, changed?.by ?? null];
}

function ruleValues(rule: Omit<Rule, "id">): SqliteValue[] {
	const { name, kind, value, status, saidBy, source, thread, words, replaces, at, by } = rule;

	return [
		name,
		kind,
		value,
		status,
		personOf(saidBy),
		source ?? null,
		thread ?? null,
		words ?? null,
		replaces ?? null,
		at,
		by,
	];
}

function parleyValues(parley: NewParley): SqliteValue[] {
	const { slug, title, goal, evidence, design_sense, status, at, by, context } = parley;

	return [
		slug,
		title,
		goal,
		evidence === undefined ? null : JSON.stringify(evidence),
		design_sense ?? null,
		status,
		at,
		by,
		context ?? null,
	];
}

function itemValues(item: NewItem): SqliteValue[] {
	return [item.title, item.text ?? null, item.repository ?? null, item.state, item.at, item.by];
}

/** Adds the column `repository` to the table `project_item` of a store that an older version made. */
async function addItemRepository(db: SqliteExecutor): Promise<void> {
	const columns = await db.all<{ name: SqliteValue }>("SELECT name FROM pragma_table_info('project_item')");

	if (!columns.some((column) => column.name === "repository"))
		await db.exec("ALTER TABLE project_item ADD COLUMN repository TEXT");
}

/** The ID of the item that stores `edge`, and the reference at its other end. Ends that its kind does not take fail. */
export function edgeEnds(edge: EdgeInput): EdgeItem {
	const ends = edgeItem(edge);

	if (ends === undefined) throw new Error(`An edge ${edge.kind} cannot go from ${edge.from} to ${edge.to}`);

	return ends;
}

function personOf(author: Author): number | null {
	return author === "user" ? null : author;
}

function unknown(name: string, id: number | string): never {
	throw new Error(`Unknown ${name}: ${id}`);
}

function withoutNulls(row: Record<string, SqliteValue>): Record<string, SqliteValue> {
	return Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null));
}
