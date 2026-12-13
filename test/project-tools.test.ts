import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import * as durable from "@earendil-works/pi-durable";
import type { Harness } from "@earendil-works/pi-durable";
import { request } from "@vzlentin/harness/client";
import type { Host } from "@vzlentin/harness/host";
import { AskWrite, type EntryRequestLine, type Replies, type Request } from "@vzlentin/harness/protocol";
import type { Send, SendEntry } from "@vzlentin/harness/tool";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { afterEach, beforeEach, describe, expect, it, onTestFinished } from "vite-plus/test";
import { PARLEY_TOOL_DESCRIPTION, projectTools, projectToolsExtension } from "../src/project-tool.ts";
import {
	agentTurn,
	answerContent,
	cellResults,
	cli,
	handleOf,
	openDurableHost,
	reports,
	requests,
	root,
	scripts,
	send,
	sendLine,
	setSettings,
	setUp,
	startHost,
	tearDown,
	untilContract,
} from "./helpers.ts";

const context = BACKGROUND_CONTEXT;

let host: Host | undefined;

/**
 * The `send` of a pi-durable host of the tools of the store of the project: it sends to the main host. With `reached`,
 * a request that is not about a person reaches the host, then calls `reached`, and the call never finishes.
 */
function projectSend(reached: (() => void) | undefined): Send & SendEntry {
	function send<T extends Request["type"]>(
		message: Extract<Request, { type: T }>,
		signal: AbortSignal,
	): Promise<Replies[T]>;
	function send(message: EntryRequestLine, signal: AbortSignal): Promise<JsonValue>;
	async function send(
		message: Request | EntryRequestLine,
		signal: AbortSignal,
	): Promise<Replies[Request["type"]] | JsonValue> {
		const reply = await sendLine(message, { signal });

		if (reached === undefined || message.type === "person") return reply;
		reached();

		return new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
	}

	return send;
}

/**
 * A pi-durable host over `store` with the tools of the store of the project, where the caller is
 * `durable-project:<conversation ID>`. With `reached`, a request that is not about a person reaches the harness host, then
 * calls `reached`, and the call never finishes.
 */
function openProjectHost(store: string, reached?: () => void): Promise<Harness> {
	const extension = projectToolsExtension(
		durable,
		{ Type },
		{
			caller: async (api) => `durable-project:${api.conversationId}`,
			send: projectSend(reached),
		},
	);

	return openDurableHost(store, [extension]);
}

beforeEach(async () => {
	await setUp();
	host = await startHost();
});

afterEach(async () => {
	await host?.close();
	await tearDown();
});

describe("the tools of the store of the project", { timeout: 30_000 }, () => {
	it("gives exactly the parley, item and repository tools", () => {
		expect(projectTools({ Type }, (tool) => tool.name)).toEqual(["parley", "item", "repository"]);
	});

	it("writes and reads the asks of a parley and the asks with no parley, with their text form", async () => {
		const prompt = "Keep the parley";

		const options = [
			{ key: "a", label: "In the store", gains: ["One writer"] },
			{ key: "b", label: "In files" },
		];

		const view = "A `table` of the places\n\n```mermaid\ngraph LR\n  store --> files\n```";

		scripts.set(prompt, [
			{
				name: "parley",
				arguments: {
					action: "round",
					slug: "where",
					title: "Where asks live",
					goal: "Pick the place.",
					context: "The asks live in **one** place.",
					design_sense: "One writer.",
					asks: [{ title: "Where", kind: "your call", options, plan: "a", view }, { title: "These are the terms" }],
				},
			},
			{ name: "parley", arguments: { action: "read", slug: "where", ask: 1 } },
			{ name: "parley", arguments: { action: "answer", slug: "where", answers: [{ ask: 1, answer: "z" }] } },
			{
				name: "parley",
				arguments: {
					action: "answer",
					slug: "where",
					answers: [
						{ ask: 1, answer: "b" },
						{ ask: 2, answer: "ok" },
					],
				},
			},
			{ name: "parley", arguments: { action: "round", goal: "No parley", asks: [{ title: "Push now?" }] } },
			{ name: "parley", arguments: { action: "round", asks: [{ title: "Push now?" }] } },
			{ name: "parley", arguments: { action: "read", ask: 3 } },
			{ name: "parley", arguments: { action: "read", slug: "where", ask: 9 } },
			{ name: "parley", arguments: { action: "list" } },
			{ name: "parley", arguments: { action: "drop", slug: "nope" } },
			{ name: "parley", arguments: { action: "note", slug: "where", ask: 1, note: "20261115-where" } },
			{
				name: "parley",
				arguments: { action: "round", slug: "fix", title: "Fix", goal: "Fix an ask.", asks: [{ title: "Old" }] },
			},
			{ name: "parley", arguments: { action: "round", slug: "fix", asks: [{ ask: 1, title: "New" }] } },
		]);

		await agentTurn("Keep the parley");
		const results = cellResults.get(prompt) ?? [];

		const head = "# Where asks live\n\nThe asks live in **one** place.\n\n";
		expect(results.slice(0, 2)).toEqual([
			`${head}1. Where? Plan a\n\n${view}\n\n- a · In the store · gains: One writer\n- b · In files\n\n2. These are the terms?\n\n[where] 1a ok\n`,
			`1 · Where · your call · open · plan a · In the store\n${view}\n`,
		]);
		await untilContract("where");
		// The host refuses the answer, and its error reaches the call.
		expect(results[2]).toContain("Ask 1 takes a, b or own");

		expect(results[3]).toBe(`${head}1. Where? b · In files\n\n2. These are the terms? ok\n\n[where] ok\n`);
		expect(results[4]).toContain("round requires slug");
		expect(results.slice(5, 7)).toEqual(["3 · Push now? · open\n", "3 · Push now? · open\n"]);
		expect(results[7]).toContain("Parley where has no ask 9");
		// The event of the read-back makes the contract after the answer, so the list can come before or after it.
		expect(results[8]).toMatch(/^where · (open|contract) · Where asks live\n3 · Push now\? · open\n$/);
		// The answers of a hosted agent have the conversation of the agent as their author.
		const answered = await request({ type: "ask", action: "read", slug: "where", n: 1 }, { start: false });
		const by = Value.Parse(Type.Object({ by: Type.String() }), answered).by;
		expect(by).toMatch(/^\d+$/);
		expect(answered).toMatchObject({ state: "answered", author: { kind: "hosted", conversation: Number(by) } });
		// The runner refuses the drop before it reads the unknown parley.
		expect(results[9]).toContain("drop requires ask");
		// The asker records the vault note of an ask of a contract.
		expect(results[10]).toBe("1 · Where · your call · b · In files\n");
		expect(await request({ type: "ask", action: "read", slug: "where", n: 1 }, { start: false })).toMatchObject({
			note: "20261115-where",
		});
		// A round entry with ask replaces the question of that open ask, which keeps its number.
		expect(results[12]).toBe("# Fix\n\n1. New?\n\n[fix] ok\n");
	});

	it("ends the text of a parley that is not open with the projects command that shows it", async () => {
		await send({
			type: "ask",
			action: "round",
			caller: "pi-1",
			parley: { slug: "shown", title: "Shown", goal: "Show it.", design_sense: "One line." },
			asks: [{ title: "These are the terms" }],
		});
		await send({ type: "ask", action: "answer", caller: "user", answers: [{ slug: "shown", n: 1, answer: "ok" }] });
		await untilContract("shown");
		const prompt = "Read the contract";
		scripts.set(prompt, [{ name: "parley", arguments: { action: "read", slug: "shown" } }]);

		await agentTurn("Read the contract");
		const [text] = cellResults.get(prompt) ?? [];

		expect(text?.trimEnd().split("\n").at(-1)).toBe("projects parley show shown");
	});

	it("names the projects commands of a parley in the description of the parley tool", () => {
		expect(PARLEY_TOOL_DESCRIPTION).toContain("`projects parley note`");
		expect(PARLEY_TOOL_DESCRIPTION).toContain("`projects parley show <slug>`");
		expect(PARLEY_TOOL_DESCRIPTION).not.toContain("harness parley");
	});

	it("runs the flow of the parley skill from its first round to the contract", async () => {
		const prompt = "Run the parley flow";
		// With a vault, each answer adds the todo Save to the vault, and the text of the answer gives it.
		const vault = process.env.VAULT;
		process.env.VAULT = process.env.HOME;
		onTestFinished(() => {
			if (vault === undefined) delete process.env.VAULT;
			else process.env.VAULT = vault;
		});

		const calls = [
			{
				title: "Where",
				kind: "your call",
				options: [{ key: "a", label: "In the store" }],
				plan: "a",
				view: "The store keeps it.",
			},
			{
				title: "How",
				kind: "my call",
				options: [
					{ key: "a", label: "Slow" },
					{ key: "b", label: "Fast", gains: ["Half the time"] },
				],
				plan: "b",
				view: "Fast is enough.",
			},
		];

		scripts.set(prompt, [
			// Step 2: the calls, in a round.
			{ name: "parley", arguments: { action: "round", slug: "flow", title: "Flow", goal: "Pick.", asks: calls } },
			// Step 3: the state in the chat.
			{ name: "parley", arguments: { action: "read", slug: "flow" } },
			// Step 4: the line `[flow] 1a ok`, where ok takes the plan of the my call 2.
			{
				name: "parley",
				arguments: {
					action: "answer",
					slug: "flow",
					answers: [
						{ ask: 1, answer: "a" },
						{ ask: 2, answer: "b" },
					],
				},
			},
			// Step 5: the read-back and the design sense, in one round.
			{
				name: "parley",
				arguments: {
					action: "round",
					slug: "flow",
					design_sense: "Reuse the store.",
					asks: [{ title: "These are the terms" }],
				},
			},
			// Step 6: the line `[flow] ok`.
			{ name: "parley", arguments: { action: "answer", slug: "flow", answers: [{ ask: 3, answer: "ok" }] } },
		]);

		await agentTurn("Run the parley flow");
		await untilContract("flow");
		const where = "# Flow\n\n1. Where? Plan a\n\nThe store keeps it.\n\n- a · In the store\n\n";
		const how = "2. How? Plan b (my call)\n\nFast is enough.\n\n- a · Slow\n- b · Fast · gains: Half the time\n\n";
		const open = `${where}${how}[flow] 1a ok\n`;
		const answered = "# Flow\n\n1. Where? a · In the store\n\n2. How? b · Fast\n\n";
		const todos = "○ 1 Save to the vault: Where\n○ 2 Save to the vault: How\n";

		expect(cellResults.get(prompt)).toEqual([
			open,
			open,
			`${answered}[flow] ok\n${todos}`,
			`${answered}3. These are the terms?\n\n[flow] ok\n`,
			`${answered}3. These are the terms? ok\n\n[flow] ok\n${todos}`,
		]);
	});

	it("reads an ask with no parley after its answer, with its view", async () => {
		const ask = { title: "Tag it?", view: "The tag `v1`" };
		const asked = Value.Parse(AskWrite, await send({ type: "ask", action: "round", caller: "khan", asks: [ask] }));
		const id = asked.asks[0]?.id ?? 0;
		await send({ type: "ask", action: "answer", caller: "user", answers: [{ id, answer: "own", label: "Yes" }] });
		const prompt = "Read the answered ask";
		scripts.set(prompt, [{ name: "parley", arguments: { action: "read", ask: id } }]);
		await agentTurn("Read the answered ask");

		expect(cellResults.get(prompt)).toEqual([`${id} · Tag it? · own · Yes\nThe tag \`v1\`\n`]);
	});

	it("prints the view of an option under its line, and an option without a view as one line", async () => {
		const prompt = "Show the option views";
		const after = "After a:\n\n```\nstore -> host\n```";

		const options = [
			{ key: "a", label: "In the store", gains: ["One writer"], view: after },
			{ key: "b", label: "In files" },
			{ key: "c", label: "In memory" },
		];

		const asks = [{ title: "Where", kind: "your call", options, plan: "a", view: "The asks live in files." }];

		scripts.set(prompt, [
			{ name: "parley", arguments: { action: "round", slug: "views", title: "Views", goal: "Pick.", asks } },
			{ name: "parley", arguments: { action: "read", slug: "views" } },
		]);

		await agentTurn("Show the option views");
		const text = `# Views\n\n1. Where? Plan a\n\nThe asks live in files.\n\n- a · In the store · gains: One writer\n\n${after}\n\n- b · In files\n- c · In memory\n\n[views] 1a\n`;

		expect(cellResults.get(prompt)).toEqual([text, text]);
	});

	it("adds, sets, lists, reads and links work items with the item tool", async () => {
		const parley = { slug: "items-tool", title: "Items", goal: "Shape it." };
		await send({ type: "ask", action: "round", caller: "khan", parley, asks: [{ title: "Which?" }] });
		const before = await send({ type: "item", action: "list" });

		if (!("items" in before)) throw new Error("no items");
		const id = Math.max(0, ...before.items.map((item) => item.id)) + 1;
		const prompt = "Keep the items";

		scripts.set(prompt, [
			{ name: "item", arguments: { action: "add", title: "Shape the board", text: "Columns first." } },
			{ name: "item", arguments: { action: "link", from: "parley:items-tool", kind: "shapes", to: `item:${id}` } },
			{ name: "item", arguments: { action: "set", id, title: "Shape the item board" } },
			{ name: "item", arguments: { action: "read", id } },
			{ name: "item", arguments: { action: "list", state: "dropped" } },
			{ name: "item", arguments: { action: "set", id, state: "dropped" } },
			{ name: "item", arguments: { action: "link", from: "parley:items-tool", kind: "landed", to: `item:${id}` } },
		]);

		await agentTurn("Keep the items");

		expect(cellResults.get(prompt)).toEqual([
			`○ ${id} inbox Shape the board\n`,
			`parley:items-tool shapes item:${id}\n`,
			`? ${id} shaping Shape the item board\n`,
			`? ${id} shaping Shape the item board\nColumns first.\nparley:items-tool shapes item:${id}\n`,
			"No items\n",
			`? ${id} dropped Shape the item board\n`,
			expect.stringContaining(`An edge landed cannot go from parley:items-tool to item:${id}`),
		]);
		// The host keeps the conversation of the host agent as the caller of each write.
		expect(await send({ type: "item", action: "read", id })).toMatchObject({
			state: "dropped",
			edges: [{ from: "parley:items-tool", kind: "shapes", by: expect.stringMatching(/^\d+$/) }],
			by: expect.stringMatching(/^\d+$/),
		});
	});

	it("gives the tools to the host agent only, and no project tool or memory to a child at any depth", async () => {
		await agentTurn("Agent project tools");
		const agentTools = requests.get("Agent project tools")?.tools;
		expect(agentTools).toEqual(expect.arrayContaining(["parley", "item", "repository", "memory"]));
		expect(agentTools).not.toContain("thread");
		expect(agentTools).not.toContain("rule");
		const childTools = ["parley", "item", "repository", "memory"];

		const child = handleOf(await cli(["spawn", "--prompt", "Child tools"]));
		await cli(["wait", child]);
		const tools = requests.get("Task:\nChild tools")?.tools ?? [];
		expect(tools).toContain("bash");
		expect(childTools.filter((name) => tools.includes(name))).toEqual([]);
		await setSettings({ agentDepthLimit: 1 });

		try {
			const leaf = handleOf(await cli(["spawn", "--prompt", "Leaf tools"]));
			await cli(["wait", leaf]);
			const leafTools = requests.get("Task:\nLeaf tools")?.tools ?? [];
			expect(leafTools).toContain("bash");
			expect(childTools.filter((name) => leafTools.includes(name))).toEqual([]);
		} finally {
			await setSettings();
		}
	});

	it("does not run again a call that a restart interrupts, so an ask is written once", async () => {
		reports.length = 0;
		const prompt = "Durable parley";
		const round = { action: "round", slug: "once", title: "Once", goal: "Ask once.", asks: [{ title: "Only once" }] };

		scripts.set(prompt, [
			{ name: "parley", arguments: round },
			{ name: "parley", arguments: { action: "read", slug: "once" } },
		]);

		const store = join(root, "durable-tools.sqlite");
		const reached = Promise.withResolvers<void>();
		let harness = await openProjectHost(store, reached.resolve);

		try {
			const conversation = await harness.root(context, {
				agent: { model: { provider: "faux", modelId: "faux-1" }, cwd: root },
			});

			const caller = `durable-project:${conversation.id}`;

			const input = { type: "input", content: prompt, requestId: "durable-parley" } as const;
			await conversation.submit(input, context);
			await reached.promise;
			await harness.close(context);
			harness = await openProjectHost(store);
			harness.resume();
			const settled = await (await (await harness.root(context)).submit(input, context)).wait(context);

			expect(await answerContent(harness, settled)).toEqual([
				{ type: "text", text: expect.stringContaining("1. Only once?") },
			]);
			expect(cellResults.get(prompt)?.[0]).toContain("Tool parley was interrupted and may have partially run");
			expect(await send({ type: "parley", action: "read", slug: "once" })).toMatchObject({
				asks: [{ title: "Only once", asker: caller }],
			});
			expect(reports).toEqual([]);
		} finally {
			await harness.close(context);
		}
	});
});
