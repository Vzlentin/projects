/**
 * The search index of the log: an FTS5 index file, `log-index.sqlite` in the state directory, beside `durable.sqlite`.
 * It indexes two sources: the rows of `entries` of `durable.sqlite`, which it opens read-only, and the lines of the Pi
 * session files of the host directory. It keeps a cursor for each source, and each search first adds only the rows and
 * the lines after the cursors, then runs the query. A search runs in a worker thread, off the event loop of the host.
 */
import { closeSync, existsSync, openSync, readdirSync, readSync, rmSync, statSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Worker } from "node:worker_threads";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { DURABLE_FILE } from "./project-store.ts";

/** The name of the index file in the state directory. */
export const LOG_INDEX_FILE = "log-index.sqlite";

/** The version of the schema of the index file, in its `user_version`. */
const INDEX_VERSION = 1;

/** The source of the rows of `entries` in the index. A session file is its own source, by its absolute path. */
const ENTRIES = "entries";

/** How long a search waits for the lock of the index file that another search holds. */
const LOCK_WAIT_MS = 60_000;

/** The bytes that a search reads at once from a session file. */
const CHUNK_BYTES = 8 * 1024 * 1024;

/** The bytes of the start of a session file that hold its header line. */
const HEADER_BYTES = 64 * 1024;

/** What the index reads of the header line of a Pi session file: its type and its directory. */
const SessionHeader = Type.Object({ type: Type.Literal("session"), cwd: Type.String() });

/**
 * A search of the index: the state directory that holds the index file and `durable.sqlite`, the Pi session folder of
 * the host directory `cwd`, and the FTS5 query.
 */
export type LogIndexJob = {
	readonly stateDir: string;
	readonly sessions: string;
	readonly cwd: string;
	readonly query: string;
	readonly limit: number;
};

/** A hit: a row of `entries`, or a line of a session file, with a snippet of its text around the match. */
export type LogHit =
	| { readonly source: "entries"; readonly id: number; readonly conversation: number; readonly text: string }
	| { readonly source: "session"; readonly file: string; readonly line: number; readonly text: string };

/** The module of the worker, with the extension of this module: `.ts` in the checkout, `.js` in the package. */
const WORKER = new URL(`log-index-worker${extname(new URL(import.meta.url).pathname)}`, import.meta.url);

/** Runs `job` in a worker thread: it brings the index up to date, then gives the hits of the query. */
export function searchLogIndex(job: LogIndexJob): Promise<LogHit[]> {
	return new Promise((done, fail) => {
		const worker = new Worker(WORKER, { workerData: job });

		const exited = (code: number) => fail(new Error(`The log index worker exited with code ${code} and no hits`));

		worker.once("message", (hits: LogHit[]) => {
			worker.off("exit", exited);
			done(hits);
		});
		worker.once("error", fail);
		worker.once("exit", exited);
	});
}

/** Brings the index of `job` up to date, then gives the hits of its query, best first. */
export function updateAndSearch(job: LogIndexJob): LogHit[] {
	const index = openIndex(join(job.stateDir, LOG_INDEX_FILE));

	try {
		update(index, job);

		return index
			.prepare(
				"SELECT source, position, conversation, snippet(log, 3, '', '', '…', 16) AS text FROM log WHERE log MATCH ? ORDER BY rank LIMIT ?",
			)
			.all(job.query, job.limit)
			.map((row) =>
				row.source === ENTRIES
					? {
							source: "entries",
							id: Number(row.position),
							conversation: Number(row.conversation),
							text: String(row.text),
						}
					: { source: "session", file: String(row.source), line: Number(row.position), text: String(row.text) },
			);
	} finally {
		index.close();
	}
}

/**
 * The index file `path`, open. When it does not open as an index of `INDEX_VERSION`, it is deleted and made again.
 */
function openIndex(path: string): DatabaseSync {
	try {
		return prepareIndex(path);
	} catch {
		for (const suffix of ["", "-journal", "-wal", "-shm"]) rmSync(`${path}${suffix}`, { force: true });

		return prepareIndex(path);
	}
}

/**
 * The index file `path`, open. A missing or empty file gets the tables of `INDEX_VERSION`. It throws when the file is not
 * an index of `INDEX_VERSION`.
 */
function prepareIndex(path: string): DatabaseSync {
	const index = new DatabaseSync(path, { timeout: LOCK_WAIT_MS });

	try {
		if (version(index) === 0 && tables(index) === 0) {
			index.exec(`BEGIN IMMEDIATE;
				CREATE TABLE IF NOT EXISTS cursors (source TEXT PRIMARY KEY, position INTEGER NOT NULL, bytes INTEGER NOT NULL);
				CREATE VIRTUAL TABLE IF NOT EXISTS log USING fts5(source UNINDEXED, position UNINDEXED, conversation UNINDEXED, body);
				PRAGMA user_version = ${INDEX_VERSION};
				COMMIT;`);
		}

		if (version(index) !== INDEX_VERSION || tables(index) !== 2) throw new Error(`${path} is not a log index`);

		return index;
	} catch (error) {
		index.close();
		throw error;
	}
}

/** The `user_version` of `index`. */
function version(index: DatabaseSync): number {
	return Number(index.prepare("PRAGMA user_version").get()?.user_version);
}

/** How many of the tables `cursors` and `log` `index` holds. */
function tables(index: DatabaseSync): number {
	return index.prepare("SELECT name FROM sqlite_master WHERE name IN ('cursors', 'log')").all().length;
}

/**
 * Adds to `index` the rows of `entries` and the lines of the session files that it does not hold, in one transaction.
 * A source that got shorter, or a session file that is gone, loses its rows first.
 */
function update(index: DatabaseSync, job: LogIndexJob): void {
	index.exec("BEGIN IMMEDIATE");

	try {
		addEntries(index, join(job.stateDir, DURABLE_FILE));

		const files = sessionFiles(job.sessions);

		const known = index
			.prepare("SELECT source FROM cursors WHERE source <> ?")
			.all(ENTRIES)
			.map((row) => String(row.source));

		for (const file of known) {
			if (!files.includes(file)) forget(index, file);
		}

		for (const file of files) addSession(index, file, job.cwd);

		index.exec("COMMIT");
	} catch (error) {
		index.exec("ROLLBACK");
		throw error;
	}
}

/** The cursor of `source` in `index`: its position, and for a session file the bytes that the index holds. */
function cursor(index: DatabaseSync, source: string): { position: number; bytes: number } | undefined {
	const row = index.prepare("SELECT position, bytes FROM cursors WHERE source = ?").get(source);

	return row === undefined ? undefined : { position: Number(row.position), bytes: Number(row.bytes) };
}

/** Sets the cursor of `source` in `index`. */
function move(index: DatabaseSync, source: string, position: number, bytes: number): void {
	index
		.prepare(
			"INSERT INTO cursors (source, position, bytes) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET position = excluded.position, bytes = excluded.bytes",
		)
		.run(source, position, bytes);
}

/** Deletes the rows and the cursor of `source` from `index`. */
function forget(index: DatabaseSync, source: string): void {
	index.prepare("DELETE FROM log WHERE source = ?").run(source);
	index.prepare("DELETE FROM cursors WHERE source = ?").run(source);
}

/** Adds to `index` the rows of `entries` of `durable`, opened read-only, after the last ID that it holds. */
function addEntries(index: DatabaseSync, durable: string): void {
	const store = new DatabaseSync(durable, { readOnly: true, timeout: LOCK_WAIT_MS });

	try {
		let last = cursor(index, ENTRIES)?.position ?? 0;
		const newest = Number(store.prepare("SELECT coalesce(max(id), 0) AS id FROM entries").get()?.id);

		if (newest < last) {
			forget(index, ENTRIES);
			last = 0;
		}

		const insert = index.prepare("INSERT INTO log (source, position, conversation, body) VALUES (?, ?, ?, ?)");

		for (const row of store
			.prepare("SELECT id, conversation_id, record FROM entries WHERE id > ? ORDER BY id")
			.iterate(last)) {
			insert.run(ENTRIES, row.id ?? null, row.conversation_id ?? null, row.record ?? null);
			last = Number(row.id);
		}

		move(index, ENTRIES, last, 0);
	} finally {
		store.close();
	}
}

/** The `.jsonl` files of the session folder `folder`, by absolute path. */
function sessionFiles(folder: string): string[] {
	if (!existsSync(folder)) return [];

	return readdirSync(folder)
		.filter((name) => name.endsWith(".jsonl"))
		.map((name) => join(folder, name));
}

/**
 * Adds to `index` the complete lines of the session file `file` after the bytes that it holds. A file that the index
 * does not hold yet counts only when its header is a session of the directory `cwd`. A file that got shorter than the
 * bytes of its cursor is indexed again from its start.
 */
function addSession(index: DatabaseSync, file: string, cwd: string): void {
	const held = cursor(index, file);

	if (held === undefined && !sessionOf(file, cwd)) return;

	const { size } = statSync(file);
	let { position: lines, bytes } = held ?? { position: 0, bytes: 0 };

	if (size < bytes) {
		forget(index, file);
		lines = 0;
		bytes = 0;
	}

	const insert = index.prepare("INSERT INTO log (source, position, conversation, body) VALUES (?, ?, NULL, ?)");
	const fd = openSync(file, "r");

	try {
		const chunk = Buffer.alloc(CHUNK_BYTES);
		let rest = Buffer.alloc(0);
		let offset = bytes;

		while (offset < size) {
			const read = readSync(fd, chunk, 0, Math.min(CHUNK_BYTES, size - offset), offset);

			if (read === 0) break;
			offset += read;

			const data = Buffer.concat([rest, chunk.subarray(0, read)]);
			const end = data.lastIndexOf(0x0a) + 1;

			for (const line of data.subarray(0, end).toString("utf8").split("\n").slice(0, -1)) {
				lines++;

				if (line.trim() !== "") insert.run(file, lines, line);
			}

			bytes += end;
			rest = data.subarray(end);
		}
	} finally {
		closeSync(fd);
	}

	move(index, file, lines, bytes);
}

/** Whether the first line of `file` is the header of a Pi session of the directory `cwd`. */
function sessionOf(file: string, cwd: string): boolean {
	const fd = openSync(file, "r");

	try {
		const start = Buffer.alloc(HEADER_BYTES);
		const read = readSync(fd, start, 0, HEADER_BYTES, 0);
		const line = start.subarray(0, read).toString("utf8").split("\n")[0] ?? "";
		const header: unknown = JSON.parse(line);

		return Value.Check(SessionHeader, header) && resolve(header.cwd) === resolve(cwd);
	} catch {
		return false;
	} finally {
		closeSync(fd);
	}
}
