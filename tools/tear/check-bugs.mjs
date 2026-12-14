/**
 * Checks that tear finds each planted bug of `test/parley.tear.ts`. For each bug, a tear run must fail on the assertion
 * of the invariant that the bug breaks, and the replay of its token must give the same failure twice. A pass, an
 * inconclusive run, an error or the failure of another invariant fails the check.
 *
 * Usage: `node tools/tear/check-bugs.mjs [--runs <n>] [--schedule <schedule>]`.
 */
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { Type } from "typebox";
import { Value } from "typebox/value";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

const TEAR = join(ROOT, "node_modules/.bin/tear");

const SUITE = "test/parley.tear.ts";

const TEST_ID = "parley-ends";

/** The invariant that each planted bug breaks, as the tear runs of the suite report it. */
const BUGS = { "stale-read": "one-end-per-parley", "split-commit": "ended-parley-has-no-open-ask" };

/** The exit code of tear for a failure found. */
const FAILED = 1;

/** The failure of a tear report: the kind of the failure, with the name of an assertion, and its replay token. */
const Failure = Type.Object({
	kind: Type.Object({ kind: Type.String(), name: Type.Optional(Type.String()) }),
	replayToken: Type.String(),
});

const Status = Type.Union([Type.Literal("pass"), Type.Literal("fail"), Type.Literal("unknown")]);

/** The report of `tear test --json`. */
const TestReport = Type.Object({ status: Status, failure: Type.Union([Failure, Type.Null()]) });

/** The report of `tear test --replay <token> --twice --json`. */
const ReplayReport = Type.Object({
	status: Status,
	identical: Type.Union([Type.Boolean(), Type.Null()]),
	reproducedFailure: Type.Boolean(),
	staleToken: Type.Boolean(),
	failure: Type.Union([Failure, Type.Null()]),
});

/** Runs tear with `args`, requires the exit code of a failure found, and gives its JSON report. */
function tear(args) {
	const result = spawnSync(TEAR, args, {
		cwd: ROOT,
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
		stdio: ["ignore", "pipe", "inherit"],
	});

	if (result.error !== undefined) throw new Error(`Cannot run ${TEAR}: ${result.error.message}`);

	if (result.status !== FAILED) {
		throw new Error(`tear ${args.join(" ")} exited ${result.status ?? result.signal}, not ${FAILED}`);
	}

	return JSON.parse(result.stdout);
}

/** Requires that `failure` is the failure of the assertion `invariant`, and gives it. */
function assertFailure(failure, invariant, run) {
	if (failure === null) throw new Error(`${run} gave no failure`);
	const { kind, name } = failure.kind;

	if (kind !== "assert" || name !== invariant) {
		throw new Error(`${run} failed with ${kind} ${name ?? ""}, not the assertion ${invariant}`);
	}

	return failure;
}

/** Checks that tear finds the planted bug `bug` on the assertion `invariant`, and replays it the same way twice. */
function checkBug(bug, invariant, { runs, schedule }) {
	const planted = ["--plant-bug", "--bug-name", bug];
	const run = `The run of the planted bug ${bug}`;
	const runArgs = ["test", SUITE, "--runs", runs, "--schedule", schedule, ...planted, "--json"];
	const found = Value.Parse(TestReport, tear(runArgs));

	if (found.status !== "fail") throw new Error(`${run} has the status ${found.status}, not fail`);
	const { replayToken } = assertFailure(found.failure, invariant, run);

	const replay = `The replay of the planted bug ${bug}`;
	const replayArgs = ["test", SUITE, "--test", TEST_ID, ...planted, "--replay", replayToken, "--twice", "--json"];
	const replayed = Value.Parse(ReplayReport, tear(replayArgs));

	if (replayed.status !== "fail" || !replayed.reproducedFailure || replayed.staleToken) {
		throw new Error(`${replay} did not reproduce the failure: ${JSON.stringify(replayed)}`);
	}

	if (replayed.identical !== true) throw new Error(`${replay} gave two different runs`);
	assertFailure(replayed.failure, invariant, replay);
	console.log(`ok ${bug}: tear fails on ${invariant}, and its replay is identical twice`);
}

const { values } = parseArgs({
	options: { runs: { type: "string", default: "200" }, schedule: { type: "string", default: "random" } },
});

if (spawnSync("bun", ["--version"], { stdio: "ignore" }).error !== undefined) {
	console.error("check-bugs: bun is not on PATH. tear runs the TypeScript model tests on Bun: install Bun.");
	process.exit(1);
}

try {
	for (const [bug, invariant] of Object.entries(BUGS)) checkBug(bug, invariant, values);
} catch (cause) {
	console.error(`check-bugs: ${cause instanceof Error ? cause.message : String(cause)}`);
	process.exit(1);
}
