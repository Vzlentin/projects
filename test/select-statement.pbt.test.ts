import { DatabaseSync } from "node:sqlite";
import { type Gen, gen, property } from "@anomaly/tear/pbt";
import { propTest } from "@anomaly/tear/pbt/vitest";
import { expect } from "vite-plus/test";
import { SQL_REFUSAL, selectStatement } from "../src/projects/log-search.ts";

/** The whitespace that SQLite takes between tokens. JavaScript `\s` also takes `\v` and `\u00a0`, which SQLite refuses. */
const space = gen.stringOf(gen.constantFrom(" ", "\t", "\n", "\r", "\f"), { maxLength: 4 });

const SELECTS = [
	"SELECT 1",
	"SELECT id, name FROM t",
	"SELECT count(*) AS total FROM u WHERE n > 0",
	"SELECT t.name, u.n FROM t JOIN u ON u.id = t.id ORDER BY t.id LIMIT 2",
	"SELECT name, type FROM pragma_table_info('t')",
	"WITH c AS (SELECT id FROM t) SELECT id FROM c",
	"WITH RECURSIVE c(x) AS (SELECT 1 UNION ALL SELECT x + 1 FROM c WHERE x < 3) SELECT x FROM c",
] as const;

/** Text that is not white space, to follow a statement and its `;`: a statement, a comment, a `;` or plain words. */
const TAILS = [
	"SELECT 2",
	"INSERT INTO t (name) VALUES ('x')",
	"UPDATE t SET name = 'z'",
	"DELETE FROM u",
	"DROP TABLE t",
	"-- a comment",
	"/* a comment */",
	";",
	"plain words",
] as const;

const OTHERS = [
	"INSERT INTO t (name) VALUES ('x')",
	"INSERT INTO t (name) VALUES ('x') RETURNING *",
	"UPDATE t SET name = 'z' WHERE id = 1",
	"UPDATE t SET name = 'z' RETURNING id, name",
	"DELETE FROM u WHERE n > 1",
	"DELETE FROM u RETURNING *",
	"CREATE TABLE v (x INTEGER)",
	"CREATE INDEX t_name ON t (name)",
	"DROP TABLE u",
	"ATTACH ':memory:' AS x",
	"VALUES (1)",
	"PRAGMA user_version = 7",
	"PRAGMA table_info(t)",
	"VACUUM",
	"EXPLAIN SELECT 1",
	"EXPLAIN QUERY PLAN SELECT id FROM t",
] as const;

const WITH_WRITES = [
	"WITH c AS (SELECT 1 AS x) INSERT INTO t (name) SELECT 'w' FROM c",
	"WITH c AS (SELECT 1 AS x) UPDATE t SET name = 'z' WHERE id IN (SELECT x FROM c)",
	"WITH c AS (SELECT 1 AS x) DELETE FROM u WHERE id IN (SELECT x FROM c)",
] as const;

/** `text` with the letter at each index `i` in upper case when `upper[i % upper.length]` is true, else in lower case. */
function recase(text: string, upper: readonly boolean[]): string {
	let index = 0;

	return text.replaceAll(/[a-z]/gi, (letter) => {
		const high = upper[index++ % upper.length] ?? true;

		return high ? letter.toUpperCase() : letter.toLowerCase();
	});
}

/** A statement of `texts` in mixed case, with no `;`. SQLite names, keywords and functions do not depend on case. */
function statementOf(texts: readonly [string, ...string[]]): Gen<string> {
	return gen
		.tuple(gen.constantFrom(...texts), gen.array(gen.bool(), { minLength: 1, maxLength: 8 }))
		.map(([text, upper]) => recase(text, upper));
}

/** The statement `body` with whitespace before and after it, and maybe a `;` with whitespace after it. */
function framed(body: Gen<string>): Gen<string> {
	return gen
		.tuple(space, body, space, gen.option(space))
		.map(([before, text, after, end]) => `${before}${text}${after}${end === null ? "" : `;${end}`}`);
}

/** A database in memory with the tables `t` and `u` and their rows. */
function sampleStore(): DatabaseSync {
	const store = new DatabaseSync(":memory:");
	store.exec(`
		CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT NOT NULL);
		CREATE TABLE u (id INTEGER PRIMARY KEY, n INTEGER NOT NULL);
		INSERT INTO t (name) VALUES ('a'), ('b'), ('c');
		INSERT INTO u (n) VALUES (1), (2), (3);
	`);

	return store;
}

/** The schema, the user version and the rows of `store`, to find a change. */
function contents(store: DatabaseSync): string {
	const read = (query: string) => store.prepare(query).all();

	return JSON.stringify([
		read("SELECT type, name, sql FROM sqlite_schema ORDER BY name"),
		read("PRAGMA user_version"),
		read("SELECT * FROM t ORDER BY id"),
		read("SELECT * FROM u ORDER BY id"),
	]);
}

/** Checks that `selectStatement` refuses `query` and leaves `store` as it was. */
function expectRefusal(store: DatabaseSync, query: string): void {
	const before = contents(store);

	expect(() => selectStatement(store, query)).toThrow(new Error(SQL_REFUSAL));
	expect(contents(store)).toBe(before);
}

const store = sampleStore();

propTest(
	"selectStatement gives a statement with columns for one SELECT or WITH SELECT statement",
	property(framed(statementOf(SELECTS)), (query) => {
		expect(selectStatement(store, query).columns().length).toBeGreaterThan(0);
	}),
);

propTest(
	"selectStatement refuses a SELECT or WITH statement that text other than white space follows",
	property(statementOf(SELECTS), space, space, statementOf(TAILS), space, (first, between, before, tail, after) => {
		expectRefusal(store, `${first}${between};${before}${tail}${after}`);
	}),
);

propTest(
	"selectStatement refuses a statement that is not SELECT or WITH and does not change the database",
	property(framed(statementOf(OTHERS)), (query) => {
		expectRefusal(store, query);
	}),
);

propTest(
	"selectStatement refuses a WITH statement that writes and gives no columns",
	property(framed(statementOf(WITH_WRITES)), (query) => {
		expectRefusal(store, query);
	}),
);
