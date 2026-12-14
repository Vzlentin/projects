/**
 * The parleys of the project store, on top of the asks of the host: a round frames a parley and numbers its asks, an
 * ask on the wire names its ask by ID or by its number in a parley, and the reply of a write gives each parley that it
 * touched with all of its asks. An answer groups the deliveries of a parley, and refuses the read-back `ok` of a parley
 * that cannot be a contract. The contract comes after the answer: `parleyReaction` makes it from the event of the
 * answered read-back, and gives it an item. A round and a contract also write the `shapes` edge of their parley to a
 * work item, and a contract that shapes an open item does not end. The parleys are in the `project_` tables of
 * `durable.sqlite` and the asks in the documents of the host: a write of both writes the parleys in the callback of the
 * `harness.commit` of the asks. That callback runs before the storage transaction of the commit, so the parleys commit
 * first, in their own transaction, and a crash between the two transactions keeps the parleys without the asks:
 *
 * - `writeRound`: the parley and its edge stay, and the replaced questions and the new asks are lost. The open parley
 *   has fewer asks, and a new round to the same slug completes it. No ask names a missing parley.
 * - `endParley` of an open parley drops its open asks in a commit that writes no parley. Then a second commit, which
 *   writes no ask, reads the asks, refuses when an ask of the parley is open, and makes the parley `dropped`. After a
 *   crash between the two, the parley stays open with its asks dropped, and a second end completes it. A round between
 *   the two adds an open ask, so the second commit refuses, and the parley stays open. No `dropped` parley has an open
 *   ask, and `dropOrphanAsks` restores that invariant at the start of the host.
 * - `endParley` of a contract writes no ask, and `parleyReaction` commits no ask: a crash loses nothing of the asks.
 *   The event of an answered read-back stays in `harness.ask-events` until its handler resolves, and the handler does
 *   nothing for a parley that is not open.
 */
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ConversationId, DocumentReader, Harness, Tx } from "@earendil-works/pi-durable";
import type { AnsweredAskHandler, EntryAsks } from "@vzlentin/harness/entry-api";
import {
	type AnswerGroup,
	askGroup,
	type AnswerAuthor,
	type AnswerInput,
	type Ask,
	type AskRef,
	type AskInput,
	type AskRound,
	isReadBack,
	knownAsk,
	type ParleyEnd,
} from "@vzlentin/harness/protocol";
import { Value } from "typebox/value";
import {
	type AskWrite,
	type Parley,
	type ParleyAsks,
	parleyText,
	RoundContext,
	RoundEntry,
	type RoundFrame,
} from "../protocol/project.ts";
import { contractItems, endContract, itemForContract, writeEdge } from "./items.ts";
import type { ProjectStore, StoreReader, StoreTx } from "./project-store.ts";

const context = BACKGROUND_CONTEXT;

/** A parley in the status `open`. */
type OpenParley = Extract<Parley, { readonly status: "open" }>;

/**
 * Writes the round `round` with the caller `by` as the asker of its asks, in `asks`, and gives the write: the parley with all of
 * its asks, or the new asks when they have no parley. With `round.parley`, a new slug makes an open parley, which needs
 * a title and a goal, and a known slug must be an open parley, whose fields the frame replaces. A round with no asks
 * and a new slug makes the open parley with no asks. A round with no asks and a known slug must change a field of its
 * open parley. With `round.item`, the round also writes the edge
 * `parley:<slug> shapes item:<item>` with the checks of `item link`. An ask of the round with `ask`, the number of an
 * open ask of its open parley, replaces the question of that ask, which keeps its number. The new asks of a parley take
 * the next numbers of that parley. The round is one commit of `harness`: the replaced asks change first, then the parley
 * and its edge go to `store` in one write in the callback of that commit, then the new asks come. The store write
 * commits before the asks: after a crash between the two, the parley and its edge stay, and the replaced questions and
 * the new asks are lost. A new round to the same slug completes the parley.
 */
export async function writeRound(
	harness: Pick<Harness, "commit">,
	store: Pick<ProjectStore, "write" | "parley" | "parleyBySlug">,
	asks: EntryAsks,
	round: AskRound,
	by: string,
	context: Context,
): Promise<AskWrite> {
	return harness.commit((tx) => roundIn(tx, store, asks, round, by), context);
}

/** Writes the round `round` of `writeRound` in the commit `tx`. */
async function roundIn(
	tx: Tx,
	store: Pick<ProjectStore, "write" | "parley" | "parleyBySlug">,
	asks: EntryAsks,
	round: AskRound,
	by: string,
): Promise<AskWrite> {
	const current = await asks.inCommit(tx);
	const at = Date.now();
	const { frame, replaced, added } = await splitRound(store, current, round);

	for (const { ask, input } of replaced) await asks.replace(tx, ask.id, input, by, at);

	const parley =
		frame === undefined
			? undefined
			: await store.write(async (stx) => {
					const framed = await frameParley(stx, frame, {
						at,
						by,
						reframe: round.asks.length === 0,
						named: namedParley(current),
					});

					if (round.item !== undefined) {
						await writeEdge(stx, { from: `parley:${framed.slug}`, kind: "shapes", to: `item:${round.item}` }, by);
					}

					return framed;
				});

	const n = parley === undefined ? 0 : lastNumber(current, parley.id);

	const written = await asks.add(
		tx,
		added.map((input, index) =>
			parley === undefined ? { input } : { input, parley: { id: parley.id, n: n + index + 1 } },
		),
		by,
		at,
	);

	return writeReply(tx, store, asks, parley === undefined ? [] : [parley.id], written);
}

/**
 * Writes the answers `answers` of `author` for the caller `by`, as `asks.answer` writes them, and gives the write: each
 * parley of the answered asks, with all of its asks, and the answered asks with no parley. Each answer names its ask by
 * ID, or by its number in a parley, which must be open. The answer `ok` to the read-back of a parley, an ask of the
 * parley with no options, needs a parley that can be a contract once every answer is written: each other ask of the
 * parley is answered or dropped. The parley stays open: its event makes the contract.
 * The answers go to their askers in one delivery for each asker and parley, with the text of the parley, and one for
 * each answered ask with no parley. `root` is the project agent.
 */
export async function writeAnswers(
	tx: Tx,
	parleys: StoreReader,
	store: EntryAsks,
	answers: readonly AnswerInput[],
	by: string,
	author: AnswerAuthor,
	root: ConversationId,
): Promise<AskWrite> {
	const asks = await store.inCommit(tx);
	const readBacks = new Set<number>();
	const confirms = new Set<number>();

	const answeredParleys = new Map<number, Parley>();

	const byId = [];

	for (const input of answers) {
		const ask = await resolveAsk(parleys, asks, input);

		if (ask.parley !== undefined) answeredParleys.set(ask.parley.id, openParley(await parleys.parley(ask.parley.id)));

		if (ask.parley !== undefined && isReadBack(ask)) {
			confirms.add(ask.id);

			if (input.answer === "ok") readBacks.add(ask.parley.id);
		}

		const { slug: _slug, n: _n, ...answer } = input;
		byId.push({ ...answer, id: ask.id });
	}

	const written = await store.answer(tx, byId, confirms, by, author, root, (answered) =>
		groupAnswers(answeredParleys, asks, answered),
	);

	for (const parley of answeredParleys.values()) {
		if (!readBacks.has(parley.id)) continue;

		const signed = signContract(parley, asks, by, Date.now());

		if ("refusal" in signed) throw new Error(signed.refusal);
	}

	return writeReply(tx, parleys, store, parleyIds(written), written);
}

/**
 * Drops the open ask of `ref` for the caller `by`, and gives the write: its parley with all of its asks, or the ask
 * when it has no parley. The ask of a parley that is not open does not change.
 */
export async function dropAskRef(
	tx: Tx,
	parleys: StoreReader,
	asks: EntryAsks,
	ref: AskRef,
	by: string,
): Promise<AskWrite> {
	const ask = await resolveAsk(parleys, await asks.inCommit(tx), ref);

	if (ask.parley !== undefined) openParley(await parleys.parley(ask.parley.id));
	const dropped = await asks.drop(tx, ask.id, by);

	return writeReply(tx, parleys, asks, parleyIds([dropped]), [dropped]);
}

/**
 * Sets `note` on the ask of `ref` for the caller `by`, as `asks.note` does, and gives the ask. An ask of a parley that is
 * not open also takes a note.
 */
export async function noteAskRef(
	tx: Tx,
	parleys: StoreReader,
	asks: EntryAsks,
	ref: AskRef,
	note: string,
	by: string,
): Promise<Ask> {
	const ask = await resolveAsk(parleys, await asks.inCommit(tx), ref);

	return asks.note(tx, ask.id, note, by);
}

/**
 * Makes the caller `by` the asker of the open asks of the parley `slug`, and gives the parley and its asks. The parley
 * is open or a contract: a contract has no open ask, so its take changes no ask. The answers of the parley that wait in
 * the queue go: the reply has them, and no asker gets them after the take.
 */
export async function takeParley(
	tx: Tx,
	parleys: StoreReader,
	store: EntryAsks,
	slug: string,
	by: string,
): Promise<ParleyAsks> {
	const parley = await parleys.parleyBySlug(slug);

	if (parley.status !== "contract") openParley(parley);
	const ids = parleyAsks(await store.inCommit(tx), parley.id).map((ask) => ask.id);
	await store.take(tx, ids, by);

	return { parley, asks: parleyAsks(await store.inCommit(tx), parley.id) };
}

/** The design sense of an open parley with none that ends as dropped: the schema of a dropped parley needs one. */
export const DROPPED_OPEN = "None: the parley was dropped while open.";

/**
 * Ends the parley `slug` with the status `status` for the caller `by`, and gives the parley. A contract ends as done or
 * dropped, and a contract that shapes an open item fails: the close of its last item ends it. An open parley ends only
 * as dropped: its open asks are dropped, and it keeps its design sense, or gets `DROPPED_OPEN` when it has none. For a
 * parley that is open at the first read, the open asks drop in one commit of `harness`, with no write of `store` in it.
 * Then, for each parley, one commit of `harness` that writes no ask reads the asks, fails with
 * `Parley <slug> has open ask <n>: end it again` when an ask of the parley is open, and in one write of `store` reads
 * the parley again and ends it. A parley that no longer has the status of the first read fails with
 * `Parley <slug> is <status>: it is no longer <first status>`, such as an open parley that its read-back made a
 * contract between the two, or a contract that a second end ended first.
 * After a crash or a failure between the two commits, the parley stays open with its asks dropped, and a second end
 * of the parley completes it.
 */
export async function endParley(
	harness: Pick<Harness, "commit">,
	store: Pick<ProjectStore, "write" | "parleyBySlug">,
	asks: EntryAsks,
	{ slug, status, by }: { readonly slug: string; readonly status: ParleyEnd; readonly by: string },
	context: Context,
): Promise<Parley> {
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

	// oxlint-disable-next-line local/one-transaction-per-commit -- the store write runs in the commit of the asks by design, so no open ask of the parley comes before the end
	return await harness.commit(async (tx) => {
		const open = parleyAsks(await asks.inCommit(tx), parley.id).find((ask) => ask.state === "open");

		if (open?.parley !== undefined) throw new Error(`Parley ${slug} has open ask ${open.parley.n}: end it again`);

		return await store.write(async (stx) => {
			const current = await stx.parley(parley.id);

			if (current.status !== parley.status) {
				throw new Error(`Parley ${slug} is ${current.status}: it is no longer ${parley.status}`);
			}

			if (current.status === "open") {
				return endContract(stx, { ...current, design_sense: current.design_sense ?? DROPPED_OPEN }, status, by);
			}

			await closedWork(stx, current.slug);

			return endContract(stx, current, status, by);
		});
	}, context);
}

/** The caller of the asks that the host drops at its start. */
const HOST_CALLER = "host";

/**
 * Drops each open ask of a `dropped` parley of `store`, with the caller `"host"`, in one commit of `harness`, so that no
 * `dropped` parley keeps an open ask. With no such ask, it commits nothing. The commit reads the asks again, and drops only those that are still open.
 */
export async function dropOrphanAsks(
	harness: Harness,
	store: Pick<ProjectStore, "parleys">,
	asks: EntryAsks,
): Promise<void> {
	const dropped = new Set(
		(await store.parleys()).filter((parley) => parley.status === "dropped").map((parley) => parley.id),
	);

	const orphan = (ask: Ask) => ask.state === "open" && ask.parley !== undefined && dropped.has(ask.parley.id);

	if (!(await asks.open(harness, context)).asks.some(orphan)) return;

	await harness.commit(async (tx) => {
		for (const ask of (await asks.inCommit(tx)).filter(orphan)) await asks.drop(tx, ask.id, HOST_CALLER);
	}, context);
}

/** Fails when the contract `slug` shapes an open item in `tx`. */
export async function closedWork(tx: StoreTx, slug: string): Promise<void> {
	const open = (await contractItems(tx, slug)).filter((item) => item.state === "open").map((item) => item.id);

	if (open.length > 0) {
		throw new Error(`Parley ${slug} shapes open items ${open.join(", ")}: close them, and the contract ends`);
	}
}

/** The ask of `ref` in `asks`, in any state. */
export async function readAsk(
	reader: Pick<DocumentReader, "snapshot">,
	parleys: StoreReader,
	asks: EntryAsks,
	ref: AskRef,
	context: Context,
): Promise<Ask> {
	return await resolveAsk(parleys, (await asks.read(reader, context)).asks, ref);
}

/** The parley `slug` and its asks in `asks`, in the order of their numbers. */
export async function readParley(
	reader: Pick<DocumentReader, "snapshot">,
	parleys: StoreReader,
	asks: EntryAsks,
	slug: string,
	context: Context,
): Promise<ParleyAsks> {
	const parley = await parleys.parleyBySlug(slug);

	return { parley, asks: parleyAsks((await asks.read(reader, context)).asks, parley.id) };
}

/** What the reaction to the answered read-backs uses of the host. */
export type ParleyReactionHost = {
	readonly harness: Pick<Harness, "commit">;
	readonly store: Pick<ProjectStore, "write">;
	readonly asks: Pick<EntryAsks, "inCommit">;
	readonly warn: (cause: unknown) => void;
};

/**
 * The handler of the answered asks that makes the contracts: for the read-back of a parley answered `ok`, it makes the
 * parley a contract with the answerer as its `by`, and gives it an item when it shapes none, in one write of `store`. The
 * write runs in a commit of the asks, so the asks that it reads do not change before it. It reads the state at that
 * time: a parley that is not open, and a read-back that is no longer answered `ok`, change nothing, so a second event of
 * the same answer does nothing. A parley that cannot be a contract at that time is a warning. It commits no ask: the
 * event stays in `harness.ask-events` until the handler resolves, so after a crash the handler runs again.
 */
export function parleyReaction({ harness, store, asks: askStore, warn }: ParleyReactionHost): AnsweredAskHandler {
	return async ({ ask }) => {
		if (ask.parley === undefined || !isReadBack(ask)) return;
		const { id } = ask.parley;

		// oxlint-disable-next-line local/one-transaction-per-commit -- the store write runs in the commit of the asks by design, so the asks it reads do not change before it
		const refusal = await harness.commit(async (tx) => {
			const asks = await askStore.inCommit(tx);

			return await store.write(async (stx) => {
				const parley = await stx.findParley(id);

				if (parley?.status !== "open") return undefined;
				const current = asks.find((found) => found.id === ask.id);

				if (current?.state !== "answered" || current.answer !== "ok") return undefined;
				const signed = signContract(parley, asks, current.by, Date.now());

				if ("refusal" in signed) return signed.refusal;
				await stx.putParley(signed.contract);
				await itemForContract(stx, signed.contract, current.by);

				return undefined;
			});
		}, context);

		if (refusal !== undefined) warn(new Error(refusal));
	};
}

/** The design sense of a contract whose parley has none. */
const DEFAULT_DESIGN_SENSE = "See AGENTS.md Design sense.";

/**
 * The parley `parley` as a contract with the asks `asks`, at the time `at` for the caller `by`, or why it cannot be one:
 * one of its asks is open. A parley with no `design_sense` gets `DEFAULT_DESIGN_SENSE`.
 */
function signContract(
	parley: Parley,
	asks: readonly Ask[],
	by: string,
	at: number,
): { contract: Parley } | { refusal: string } {
	const open = asks.find((ask) => ask.parley?.id === parley.id && ask.state === "open");

	if (open?.parley !== undefined)
		return { refusal: `Parley ${parley.slug} cannot be a contract: ask ${open.parley.n} is open` };

	return {
		contract: { ...parley, status: "contract", design_sense: parley.design_sense ?? DEFAULT_DESIGN_SENSE, at, by },
	};
}

/**
 * The deliveries of the answered asks `answered`, in their order: one for each asker and parley, with the text of the
 * parley in `parleys` and `asks`, and one for each ask with no parley.
 */
function groupAnswers(
	parleys: ReadonlyMap<number, Parley>,
	asks: readonly Ask[],
	answered: readonly Ask[],
): AnswerGroup[] {
	const groups: AnswerGroup[] = [];
	const byParley = new Map<string, number[]>();

	for (const ask of answered) {
		if (ask.parley === undefined) {
			groups.push(askGroup(ask));
			continue;
		}

		const key = `${ask.asker}\n${ask.parley.id}`;
		const found = byParley.get(key);

		if (found !== undefined) {
			found.push(ask.id);
			continue;
		}

		const parley = parleys.get(ask.parley.id);

		if (parley === undefined) throw new Error(`Unknown parley: ${ask.parley.id}`);
		const text = parleyText({ parley, asks: parleyAsks(asks, parley.id) });
		const ids = [ask.id];
		byParley.set(key, ids);
		groups.push({ asker: ask.asker, asks: ids, delivery: { source: "parley", parley: parley.slug, asks: ids, text } });
	}

	return groups;
}

/**
 * The reply of a write: each parley of `ids` in `parleys`, once, in ID order, with all of its asks in `store`, and the
 * asks of `written` with no parley.
 */
async function writeReply(
	tx: Tx,
	parleys: Pick<StoreReader, "parley">,
	store: EntryAsks,
	ids: readonly number[],
	written: readonly Ask[],
): Promise<AskWrite> {
	const asks = await store.inCommit(tx);
	const changed = [...new Set(ids)].sort((a, b) => a - b);

	const replies: ParleyAsks[] = [];

	for (const id of changed) replies.push({ parley: await parleys.parley(id), asks: parleyAsks(asks, id) });

	return {
		parleys: replies,
		asks: written.filter((ask) => ask.parley === undefined),
	};
}

/** The IDs of the parleys of `asks`. */
function parleyIds(asks: readonly Ask[]): number[] {
	return asks.flatMap((ask) => (ask.parley === undefined ? [] : [ask.parley.id]));
}

/** The fields of a parley that a frame sets: its title, goal, context, evidence and design sense. */
function framedFields(parley: Omit<OpenParley, "id">): readonly unknown[] {
	return [parley.title, parley.goal, parley.context, parley.evidence, parley.design_sense];
}

/**
 * Writes the open parley of the frame `frame` in `tx`, at `at` by the caller `by`, and gives it: a new parley with the
 * next ID for a new slug, or the known parley with the fields of the frame. The ID of a new parley is above `named`,
 * the highest parley ID that an ask names, so that no ask of another parley comes into it. With `reframe`, the round
 * has no asks: a new slug makes the parley, and a known slug must name an open parley and change its title, goal,
 * context, evidence or design sense.
 */
async function frameParley(
	tx: StoreTx,
	frame: RoundFrame,
	{
		at,
		by,
		reframe,
		named,
	}: { readonly at: number; readonly by: string; readonly reframe: boolean; readonly named: number },
): Promise<OpenParley> {
	const { slug } = frame;
	const existing = await tx.findParleyBySlug(slug);
	const unchanged = `A round with no asks must change the title, goal, context, evidence or design sense of the open parley ${slug}`;

	if (reframe && existing !== undefined && existing.status !== "open") throw new Error(unchanged);
	const found = existing === undefined ? undefined : openParley(existing);
	const title = frame.title ?? found?.title;
	const goal = frame.goal ?? found?.goal;

	if (title === undefined) throw new Error(`Parley ${slug} is new: title is required`);

	if (goal === undefined) throw new Error(`Parley ${slug} is new: goal is required`);
	const parley: Omit<OpenParley, "id"> = { slug, title, goal, status: "open", at, by };
	const parleyContext = frame.context ?? found?.context;
	const evidence = frame.evidence ?? found?.evidence;
	const designSense = frame.design_sense ?? found?.design_sense;

	if (parleyContext !== undefined) parley.context = parleyContext;

	if (evidence !== undefined) parley.evidence = [...evidence];

	if (designSense !== undefined) parley.design_sense = designSense;

	if (reframe && found !== undefined && Value.Equal(framedFields(parley), framedFields(found))) {
		throw new Error(unchanged);
	}

	if (found === undefined) {
		await tx.raiseLastParley(named);

		return { ...parley, id: (await tx.addParley(parley)).id };
	}

	await tx.putParley({ ...parley, id: found.id });

	return { ...parley, id: found.id };
}

/** `parley` when it is open. A parley in another status fails: its asks do not change. */
function openParley(parley: Parley): OpenParley {
	if (parley.status !== "open") throw new Error(`Parley ${parley.slug} is ${parley.status}: its asks do not change`);

	return parley;
}

/** An open ask of a round and the question that replaces its own. */
type Replace = { readonly ask: Ask; readonly input: AskInput };

/**
 * The frame of the round `round` and its entries, split: the open asks of `asks` that an entry with `ask`, a number in
 * the parley of the round, replaces, and the new asks. It checks the round before the round writes anything: the
 * context of the frame is a text, each entry with options has a view, and each replace has a parley, which is open, and
 * an ask there, open, and replaced once.
 */
async function splitRound(parleys: Pick<StoreReader, "parleyBySlug">, asks: readonly Ask[], round: AskRound) {
	const frame: RoundFrame | undefined =
		round.parley === undefined || Value.Check(RoundContext, round.parley) ? round.parley : invalidContext();

	const replaced: Replace[] = [];
	const added: AskInput[] = [];

	for (const [index, input] of round.asks.entries()) {
		if (input.options !== undefined && input.view === undefined) {
			throw new Error(`Invalid ask request: asks/${index}/view: required`);
		}

		const { ask: n } = Value.Check(RoundEntry, input) ? input : invalidEntry();

		if (n === undefined) {
			added.push(input);
			continue;
		}

		if (round.parley === undefined) throw new Error("A round that replaces an ask needs a parley");
		const { slug } = round.parley;
		openParley(await parleys.parleyBySlug(slug));
		const ask = await resolveAsk(parleys, asks, { slug, n });

		if (ask.state !== "open") throw new Error(`${slug} ask ${n} is ${ask.state}: only an open ask is replaced`);

		if (replaced.some((each) => each.ask.id === ask.id)) throw new Error(`Round replaces ${slug} ask ${n} twice`);
		replaced.push({ ask, input });
	}

	return { frame, replaced, added };
}

/** Fails on the frame of a round whose `context` is not a text. */
function invalidContext(): never {
	throw new Error("Invalid round: context must be a text with a character that is not white space");
}

/** Fails on an entry of a round whose `ask` is not the number of an ask. */
function invalidEntry(): never {
	throw new Error("Invalid round: ask must be the number of an ask of the parley");
}

/** The ask of `ref` in `asks`: the ask of its ID, or the ask of its number in its parley of `parleys`. */
async function resolveAsk<T extends Ask>(
	parleys: Pick<StoreReader, "parleyBySlug">,
	asks: readonly T[],
	ref: AskRef,
): Promise<T> {
	if (ref.id !== undefined) return knownAsk(asks, ref.id);
	const parley = await parleys.parleyBySlug(ref.slug);
	const ask = asks.find((found) => found.parley?.id === parley.id && found.parley.n === ref.n);

	if (ask === undefined) throw new Error(`Parley ${parley.slug} has no ask ${ref.n}`);

	return ask;
}

/** The highest parley ID that an ask of `asks` names, or 0 when no ask has a parley. */
function namedParley(asks: readonly Ask[]): number {
	return Math.max(0, ...asks.flatMap((ask) => (ask.parley === undefined ? [] : [ask.parley.id])));
}

/** The highest number of the asks of the parley `id`, or 0 when it has none. */
function lastNumber(asks: readonly Ask[], id: number): number {
	return Math.max(0, ...asks.flatMap((ask) => (ask.parley?.id === id ? [ask.parley.n] : [])));
}

/** Copies of the asks of the parley `id`, in the order of their numbers. */
export function parleyAsks(asks: readonly Ask[], id: number): Ask[] {
	return asks.flatMap((ask) => (ask.parley?.id === id ? [Value.Clone(ask)] : []));
}
