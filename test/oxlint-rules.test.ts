import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import localPlugin from "../tools/oxlint/rules/index.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** The diagnostics that `oxlint -f json` prints. */
const OxlintReport = Type.Object({
	diagnostics: Type.Array(Type.Object({ code: Type.String(), filename: Type.String(), message: Type.String() })),
});

/** A snippet that a rule of the `local` plugin must refuse (`fails`) or accept. */
type Fixture = { rule: string; name: string; source: string; fails: boolean };

/** The fixtures of a rule: the snippets it refuses, then the snippets it accepts. */
function fixtures(rule: string, failing: Record<string, string>, passing: Record<string, string>): Fixture[] {
	return [
		...Object.entries(failing).map(([name, source]) => ({ rule, name, source, fails: true })),
		...Object.entries(passing).map(([name, source]) => ({ rule, name, source, fails: false })),
	];
}

const FIXTURES: Fixture[] = [
	...fixtures(
		"no-focused-or-skipped-tests",
		{
			"it.only": 'it.only("runs alone", () => {});',
			"test.skip": 'test.skip("is skipped", () => {});',
			"test.todo": 'test.todo("is not written");',
			"describe.only": 'describe.only("suite", () => {});',
			"suite.skip": 'suite.skip("suite", () => {});',
			"bench.only": 'bench.only("bench", () => {});',
			"a computed key": 'it["only"]("runs alone", () => {});',
			"a chained modifier": 'describe.skip.each([1])("suite %i", () => {});',
			"a modifier after another one": 'test.concurrent.only("runs alone", () => {});',
			fit: 'fit("runs alone", () => {});',
			xit: 'xit("is skipped", () => {});',
			fdescribe: 'fdescribe("suite", () => {});',
			xdescribe: 'xdescribe("suite", () => {});',
			"fit.each": 'fit.each([1])("runs", () => {});',
			"a tagged template table": 'test.skip.each`a | b`("runs", () => {});',
		},
		{
			"plain tests": 'describe("suite", () => {\n\tit("runs", () => {});\n\ttest("runs", () => {});\n});',
			"a table test": 'test.each([1, 2])("runs %i", () => {});',
			"a condition": 'it.skipIf(process.platform === "win32")("runs", () => {});',
			"a helper named todo": "const todo = (id: number) => ({ id });\ntodo(1);",
			"a skip method of another object": "const list = { skip: () => 0 };\nlist.skip();",
		},
	),
	...fixtures(
		"no-ts-or-lint-suppression",
		{
			"@ts-ignore": "// @ts-ignore\nconst value: number = 1;",
			"@ts-expect-error": "// @ts-expect-error\nconst value: number = 1;",
			"@ts-nocheck": "// @ts-nocheck\nconst value = 1;",
			"oxlint-disable-next-line": "// oxlint-disable-next-line\nconst value = 1;",
			"eslint-disable-next-line with a rule": "// eslint-disable-next-line no-console\nconsole.log(1);",
			"an empty reason": "// oxlint-disable-next-line no-console --\nconsole.log(1);",
			"a blanket oxlint-disable": "/* oxlint-disable */\nconst value = 1;",
			"a blanket eslint-disable-line": "const value = 1;\nconsole.log(value); // eslint-disable-line",
			"a disable of this rule": "/* oxlint-disable local/no-ts-or-lint-suppression */\nconst value = 1;",
			"a disable-line of this rule": "const value = 1; // oxlint-disable-line local/no-ts-or-lint-suppression",
			"a disable of a list with this rule":
				"/* oxlint-disable no-console, local/no-ts-or-lint-suppression */\nconst value = 1;",
			"@ts-ignore after a file disable":
				"/* oxlint-disable -- generated file */\n// @ts-ignore\nconst value: number = 1;",
			"/// @ts-nocheck": "/// @ts-nocheck\nconst value = 1;",
			"/// @ts-ignore": "/// @ts-ignore\nconst value: number = 1;",
			"a JSDoc @ts-ignore": "/** @ts-ignore */\nconst value: number = 1;",
			"@ts-expect-error on the last line of a block": "/*\n * foo\n * @ts-expect-error */\nconst value: number = 1;",
			"@TS-NOCHECK": "// @TS-NOCHECK\nconst value = 1;",
			"@ts-ignore after a blanket enable of a disable of this rule":
				"/* eslint-disable local/no-ts-or-lint-suppression -- reason */\nconst a = 1;\n/* eslint-enable */\n// @ts-ignore\nconst b = a;",
			"@ts-ignore after an enable of this rule in a blanket disable":
				"/* oxlint-disable -- reason */\n/* oxlint-enable local/no-ts-or-lint-suppression */\n// @ts-ignore\nconst b = 1;",
			"@ts-ignore after an enable-line in a blanket disable":
				"/* oxlint-disable -- reason */\n/* oxlint-enable-line local/no-ts-or-lint-suppression */\n// @ts-ignore\nconst b = 1;",
		},
		{
			"@ts-expect-error with a reason": "// @ts-expect-error: the test passes a wrong type\nconst value: number = 1;",
			"@ts-nocheck with a reason": "// @ts-nocheck generated code\nconst value = 1;",
			"oxlint-disable-next-line with a reason":
				"// oxlint-disable-next-line no-console -- the CLI prints its report\nconsole.log(1);",
			"a blanket eslint-disable with a reason": "/* eslint-disable -- generated file */\nconst value = 1;",
			"oxlint-enable": "// oxlint-enable no-console\nconst value = 1;",
			"@ts-ignore with a reason after a disable that ends":
				"/* oxlint-disable -- generated part */\nconst a = 1;\n/* oxlint-enable */\n// @ts-ignore the test passes a wrong type\nconst value: number = a;",
		},
	),
	...fixtures(
		"no-breadcrumbs",
		{
			previously: "// Previously this used a Map.\nconst value = new Set();",
			"now uses": "// Now uses the index of the store.\nconst value = 1;",
			"changed from": "// Changed from a list to a set.\nconst value = new Set();",
			"a removed note": "// Removed: the old cache.\nconst value = 1;",
			"moved to a path": "// The helper was moved to src/util.ts.\nconst value = 1;",
			"a commented-out declaration": "// const old = compute();\nconst value = 1;",
			"a commented-out call": "// cache.clear();\nconst value = 1;",
			"a commented-out block": "/* if (ready) {\n\tstart();\n} */\nconst value = 1;",
			"a commented-out export": "// export const old = 1;\nconst value = 1;",
			"a commented-out exported function": "// export function old() {}\nconst value = 1;",
			"a triple-slash history": "/// Previously this used a Map.\nconst value = new Set();",
			"a triple-slash declaration": "/// const old = 1;\nconst value = 1;",
			"a commented-out await": "// await start()\nconst value = 1;",
		},
		{
			"a quoted message": "/** A move adds `moved to item <id>: <text>` to the log of the item. */\nconst value = 1;",
			"a removed property":
				"/** A property that becomes optional breaks a reader of a reply, as a removed one does. */\nconst value = 1;",
			"an older version":
				"// An older version kept the terms and the parts of the vault in these documents of the store.\nconst value = 1;",
			"no longer":
				"// A change of the user makes the user its author: the words no longer back the text.\nconst value = 1;",
			"a JSDoc example": "/**\n * The sum of two numbers, such as:\n * const total = add(1, 2);\n */\nconst value = 1;",
			"a triple-slash directive": '/// <reference types="node" />\nconst value = 1;',
			"a plural in prose": "// item(s)\nconst value = 1;",
		},
	),
];

/** The file name of the fixture at `index`. */
function fileName(index: number): string {
	return `fixture-${index}.ts`;
}

let directory = "";

/** The codes of the diagnostics of each fixture file, such as `local(no-breadcrumbs)`. */
const codesByFile = new Map<string, string[]>();

beforeAll(() => {
	directory = mkdtempSync(join(tmpdir(), "oxlint-rules-"));
	const rules = Object.fromEntries(Object.keys(localPlugin.rules).map((rule) => [`local/${rule}`, "error"]));
	const config = { jsPlugins: [{ name: "local", specifier: join(ROOT, "tools/oxlint/rules/index.ts") }], rules };
	writeFileSync(join(directory, ".oxlintrc.json"), JSON.stringify(config));

	for (const [index, fixture] of FIXTURES.entries()) writeFileSync(join(directory, fileName(index)), fixture.source);

	const oxlint = join(ROOT, "node_modules/.bin/oxlint");
	const run = spawnSync(oxlint, ["-c", ".oxlintrc.json", "-f", "json", "."], { cwd: directory, encoding: "utf8" });
	const report = Value.Parse(OxlintReport, JSON.parse(run.stdout));

	for (const { filename, code } of report.diagnostics) {
		codesByFile.set(filename, [...(codesByFile.get(filename) ?? []), code]);
	}
});

afterAll(() => {
	rmSync(directory, { recursive: true, force: true });
});

describe("the local oxlint plugin", () => {
	it.each(FIXTURES.map((fixture, index) => ({ ...fixture, index })))(
		"$rule on $name: fails $fails",
		({ rule, fails, index }) => {
			const codes = codesByFile.get(fileName(index)) ?? [];
			expect(codes.includes(`local(${rule})`)).toBe(fails);

			if (!fails) expect(codes.filter((code) => code.startsWith("local("))).toEqual([]);
		},
	);

	it("has a failing fixture for each rule", () => {
		const failing = new Set(FIXTURES.flatMap((fixture) => (fixture.fails ? [fixture.rule] : [])));
		expect(Object.keys(localPlugin.rules).filter((rule) => !failing.has(rule))).toEqual([]);
	});
});
