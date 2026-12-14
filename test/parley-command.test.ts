import type { Host } from "@vzlentin/harness/host";
import { Value } from "typebox/value";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { ParleyShow } from "../src/protocol/project.ts";
import { OPTIONS, projects, send, setUp, startHost, tearDown, unlinkContract, untilContract } from "./helpers.ts";

let host: Host | undefined;

/** A read-back ask: its title, and its view when it has one. */
type ReadBack = { title: string; view?: string };

const TERMS: ReadBack = { title: "These are the terms" };

/**
 * Writes the parley `slug` with its context, one call, its evidence, its design sense and the read-back `readBack`, as
 * the caller `pi-1`.
 */
async function framed(slug: string, readBack: ReadBack = TERMS): Promise<void> {
	const parley = {
		slug,
		title: "Where asks live",
		goal: "Pick the place.",
		context: "Asks need **one** home.",
		evidence: ["The store has one writer", "Files race"],
		design_sense: "One writer.",
	};

	await send({
		type: "ask",
		action: "round",
		caller: "pi-1",
		parley,
		asks: [
			{ title: "Where", kind: "your call", tension: "Speed or safety", options: OPTIONS, plan: "a", view: "The view" },
			readBack,
		],
	});
}

/**
 * Writes the parley `slug` with the read-back `readBack`, answers its call in the user's own words, then `ok` to its
 * read-back: the parley is a contract.
 */
async function contract(slug: string, readBack: ReadBack = TERMS): Promise<void> {
	await framed(slug, readBack);
	await send({
		type: "ask",
		action: "answer",
		caller: "user",
		answers: [{ slug, n: 1, answer: "own", label: "In the store, with a view", words: ["Keep it.", "And the view."] }],
	});
	await send({ type: "ask", action: "answer", caller: "user", answers: [{ slug, n: 2, answer: "ok" }] });
	await untilContract(slug);
}

beforeAll(async () => {
	await setUp();
	host = await startHost();
});

afterAll(async () => {
	await host?.close();
	await tearDown();
});

describe("projects parley show", { timeout: 60_000 }, () => {
	it("prints a contract with the answers and the accepted terms, without the words of the user", async () => {
		await contract("made");

		expect(await projects(["parley", "show", "made"])).toEqual({
			code: 0,
			stdout:
				"# Where asks live\n\nPick the place.\n\nAsks need **one** home.\n\n## 1. Where\n\nAnswer: In the store, with a view\n\n" +
				"## Terms\n\nThese are the terms\n\n## Design sense\n\nOne writer.\n\n## Evidence\n\n- The store has one writer\n- Files race\n",
			stderr: "",
		});
	});

	it("prints the terms of the read-back answered ok, not the words of a corrected read-back", async () => {
		const slug = "corrected";
		const words = ["For the question Where, choose option b instead."];
		await framed(slug);
		await send({ type: "ask", action: "answer", caller: "user", answers: [{ slug, n: 1, answer: "a" }] });
		await send({
			type: "ask",
			action: "answer",
			caller: "user",
			answers: [{ slug, n: 2, answer: "own", label: "Choose b", words }],
		});
		await send({ type: "ask", action: "answer", caller: "pi-1", answers: [{ slug, n: 1, answer: "b", words }] });
		await send({
			type: "ask",
			action: "round",
			caller: "pi-1",
			parley: { slug },
			asks: [{ title: "Keep asks in files (your answer to ask 1: b)" }],
		});
		await send({ type: "ask", action: "answer", caller: "user", answers: [{ slug, n: 3, answer: "ok" }] });
		await untilContract(slug);

		const result = await projects(["parley", "show", slug]);
		expect(result).toEqual({
			code: 0,
			stdout:
				"# Where asks live\n\nPick the place.\n\nAsks need **one** home.\n\n## 1. Where\n\nAnswer: In files\n\n" +
				"## Terms\n\nKeep asks in files (your answer to ask 1: b)\n\n" +
				"## Design sense\n\nOne writer.\n\n## Evidence\n\n- The store has one writer\n- Files race\n",
			stderr: "",
		});
		expect(result.stdout).not.toContain("choose option b instead");
	});

	it("prints the view of the read-back answered ok after its title", async () => {
		await contract("viewed", { title: "These are the terms", view: "1. Keep asks in files.\n2. One writer." });

		const result = await projects(["parley", "show", "viewed"]);
		expect(result.code).toBe(0);
		expect(result.stdout).toContain(
			"## Terms\n\nThese are the terms\n\n1. Keep asks in files.\n2. One writer.\n\n## Design sense",
		);
	});

	it("prints the words of an answered ask while the parley is open", async () => {
		const slug = "answering";
		await framed(slug);
		await send({
			type: "ask",
			action: "answer",
			caller: "user",
			answers: [{ slug, n: 1, answer: "own", label: "In the store, with a view", words: ["Keep it."] }],
		});

		expect(await projects(["parley", "show", slug])).toEqual({
			code: 0,
			stdout:
				"# Where asks live\n\nPick the place.\n\nAsks need **one** home.\n\n## 1. Where\n\nAnswer: In the store, with a view\n\n" +
				"Keep it.\n\n## Design sense\n\nOne writer.\n\n## Evidence\n\n- The store has one writer\n- Files race\n",
			stderr: "",
		});
	});

	it("prints the plan of an open ask", async () => {
		await framed("waiting");

		expect(await projects(["parley", "show", "waiting"])).toEqual({
			code: 0,
			stdout:
				"# Where asks live\n\nPick the place.\n\nAsks need **one** home.\n\n## 1. Where\n\nOpen, plan a: In the store\n\n" +
				"## Design sense\n\nOne writer.\n\n## Evidence\n\n- The store has one writer\n- Files race\n",
			stderr: "",
		});
	});

	it("prints the reply of the host as one JSON line with --json, the read-back included", async () => {
		await contract("as-json");

		const result = await projects(["parley", "show", "as-json", "--json"]);
		expect(result).toMatchObject({ code: 0, stderr: "" });
		expect(result.stdout.endsWith("}\n")).toBe(true);
		expect(JSON.parse(result.stdout)).toMatchObject({
			parley: { slug: "as-json", status: "contract", goal: "Pick the place." },
			asks: [
				{ parley: { n: 1 }, state: "answered", answer: "own", words: ["Keep it.", "And the view."] },
				{ parley: { n: 2 }, state: "answered", answer: "ok" },
			],
		});
	});

	it("puts the status of a done or dropped parley in the title", async () => {
		for (const status of ["done", "dropped"] as const) {
			const slug = `ended-${status}`;
			await contract(slug);
			await unlinkContract(slug);
			await send({ type: "parley", action: "end", caller: "pi-1", slug, status });

			const result = await projects(["parley", "show", slug]);
			expect(result).toMatchObject({ code: 0, stderr: "" });
			expect(result.stdout.split("\n")[0]).toBe(`# Where asks live (${status})`);
		}
	});

	it("prints the text of the host request parley show, word for word", async () => {
		await framed("shown-open");
		await send({
			type: "ask",
			action: "answer",
			caller: "user",
			answers: [{ slug: "shown-open", n: 1, answer: "own", label: "In the store", words: ["Keep it."] }],
		});
		await contract("shown-contract");
		await contract("shown-done");
		await unlinkContract("shown-done");
		await send({ type: "parley", action: "end", caller: "pi-1", slug: "shown-done", status: "done" });

		const shown = await Promise.all(
			["shown-open", "shown-contract", "shown-done"].map(async (slug) => {
				const reply = Value.Parse(ParleyShow, await send({ type: "parley", action: "show", slug }));
				expect(reply.parley.slug).toBe(slug);
				expect(await projects(["parley", "show", slug])).toEqual({ code: 0, stdout: reply.text, stderr: "" });

				return reply;
			}),
		);

		expect(shown.map((reply) => reply.parley.status)).toEqual(["open", "contract", "done"]);
		expect(shown[0]?.text).toContain("Keep it.\n");
		expect(shown[1]?.text).toContain("## Terms\n\nThese are the terms\n");
		expect(shown[2]?.text.split("\n")[0]).toBe("# Where asks live (done)");
	});

	it("fails with one line for an unknown slug", async () => {
		expect(await projects(["parley", "show", "nope"])).toEqual({
			code: 1,
			stdout: "",
			stderr: "Unknown parley: nope\n",
		});
	});

	it("prints the usage for other arguments", async () => {
		for (const args of [
			["list"],
			["show"],
			["show", "made", "more"],
			["show", "--json"],
			["show", "made", "--yaml"],
			[],
			["note", "1"],
			["note", "a", "1", "n", "x"],
		]) {
			const result = await projects(["parley", ...args]);
			expect(result).toMatchObject({ code: 1, stdout: "" });
			expect(result.stderr).toContain(
				"  projects parley show <slug> [--json]\n  projects parley note [<slug>] <ask> <note>\n",
			);
		}
	});
});

describe("projects parley note", { timeout: 60_000 }, () => {
	const asker = { PI_SESSION_ID: "pi-1" };

	it("records the note of an ask by its number in its parley, and prints the line of the ask", async () => {
		await framed("noted");

		expect(await projects(["parley", "note", "noted", "1", "20261115-noted"], asker)).toEqual({
			code: 0,
			stdout: "1 · Where · your call · open · plan a · In the store\n",
			stderr: "",
		});
		expect(await send({ type: "ask", action: "read", slug: "noted", n: 1 })).toMatchObject({
			note: "20261115-noted",
			by: "pi-1",
		});
	});

	it("records the note of an ask with no parley by its ID", async () => {
		const written = await send({ type: "ask", action: "round", caller: "pi-1", asks: [{ title: "Alone" }] });
		const id = "asks" in written ? (written.asks[0]?.id ?? 0) : 0;

		expect(await projects(["parley", "note", String(id), "alone"], asker)).toEqual({
			code: 0,
			stdout: `${id} · Alone · open\n`,
			stderr: "",
		});
		expect(await send({ type: "ask", action: "read", id })).toMatchObject({ note: "alone" });
	});

	it("fails with one line for an ask that is not a number", async () => {
		expect(await projects(["parley", "note", "noted", "x", "n"], asker)).toEqual({
			code: 1,
			stdout: "",
			stderr: "Invalid ask: x\n",
		});
	});
});
