import { eslintCompatPlugin } from "vite-plus/lint/plugins";
import { noBreadcrumbsRule } from "./no-breadcrumbs.ts";
import { noFocusedOrSkippedTestsRule } from "./no-focused-or-skipped-tests.ts";
import { noTsOrLintSuppressionRule } from "./no-ts-or-lint-suppression.ts";

/** The rules of this repository. Each file imports only `vite-plus/lint/plugins`, Node and the files of this folder. */
const localPlugin = eslintCompatPlugin({
	meta: { name: "local" },
	rules: {
		"no-breadcrumbs": noBreadcrumbsRule,
		"no-focused-or-skipped-tests": noFocusedOrSkippedTestsRule,
		"no-ts-or-lint-suppression": noTsOrLintSuppressionRule,
	},
});

export default localPlugin;
