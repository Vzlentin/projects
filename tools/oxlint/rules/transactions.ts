import type { ESTree } from "vite-plus/lint/plugins";

/** The calls that run a callback in a transaction that commits on its own. */
export const TRANSACTIONS: ReadonlySet<string> = new Set(["write", "commit"]);

/** A function that a transaction call runs, such as `async (tx) => { ... }`. */
export type TransactionCallback = ESTree.ArrowFunctionExpression | ESTree.Function;

/** A call of a transaction: its callback, and the receiver of its method, such as `store` in `store.write(...)`. */
export type Transaction = { callback: TransactionCallback; receiver: ESTree.Expression };

/** The name of the property that `node` reads, such as `commit` for `harness.commit`, when the source names it. */
export function propertyName(node: ESTree.MemberExpression): string | undefined {
	if (!node.computed) return node.property.type === "Identifier" ? node.property.name : undefined;

	return node.property.type === "Literal" && node.property.value !== null ? String(node.property.value) : undefined;
}

/**
 * The transaction of `node` when `node` is a call of one of `methods` with a function as its first argument, such as
 * `store.write(async (tx) => { ... })`. A call such as `socket.write(data)` is no transaction.
 */
export function transaction(node: ESTree.CallExpression, methods: ReadonlySet<string>): Transaction | undefined {
	if (node.callee.type !== "MemberExpression") return undefined;
	const name = propertyName(node.callee);

	if (name === undefined || !methods.has(name)) return undefined;
	const [first] = node.arguments;

	return first?.type === "ArrowFunctionExpression" || first?.type === "FunctionExpression"
		? { callback: first, receiver: node.callee.object }
		: undefined;
}

/** Whether `inner` is in the source range of `outer`. */
export function within(inner: ESTree.Span, outer: ESTree.Span): boolean {
	return inner.start >= outer.start && inner.end <= outer.end;
}

/** The ancestors of `node`, from its parent up to the program. */
export function ancestors(node: ESTree.Node): ESTree.Node[] {
	const found: ESTree.Node[] = [];

	for (let current = node.parent; current !== null; current = current.parent) found.push(current);

	return found;
}
