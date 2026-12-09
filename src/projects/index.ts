/**
 * The projects entry: the work of a project behind the entry API of the host. It serves the persons, threads,
 * messages, rules, parleys, items, repositories, the digest, the read-only search of the log of the host and the watch
 * of the project, the `ask` requests with their parleys, the checks of the labels `parley:<slug>` and `item:<id>`, the
 * digest before each input of the host agent, the contracts of the answered read-backs, and the items that the reports
 * of their workers close.
 * At the open of the host, it opens the project store on the handle of `durable.sqlite` that the host gives, moves an
 * old store to items and labels, and stops the workers of the work that ended.
 */
import { copyJson, type JsonValue } from "@earendil-works/chord/json";
import type { Entry, EntryLine, EntryOpen, EntryOptions, EntryRequest } from "@vzlentin/harness/entry-api";
import { type TSchema, Type } from "typebox";
import { Value } from "typebox/value";
import { logToolExtension } from "../log-tool.ts";
import { projectToolsExtension } from "../project-tool.ts";
import { type ProjectRequest, ProjectRequestLine, type Replies } from "../protocol/requests.ts";
import { digestHook } from "./digest.ts";
import { migrateTodos } from "./item-migration.ts";
import { itemReports } from "./item-reports.ts";
import { migrateLabels } from "./label-migration.ts";
import { parleyReaction } from "./parleys.ts";
import { ProjectStore } from "./project-store.ts";
import { serveProjectWatch } from "./project-watch.ts";
import { type HandledRequest, handleProject, projectAsk, type ProjectsHost } from "./requests.ts";
import { rulesExtension } from "./rules-section.ts";
import { workLabelChecks } from "./work-state.ts";
import { stopEndedWork } from "./work-workers.ts";

/** The version of the protocol of the requests of the projects entry, which the `hello` reply gives. */
export const PROJECTS_PROTOCOL_VERSION = 1;

const passive = () => true;
const active = () => false;

/** Whether a request with an action is a `list` or a `read`, which a widget can poll, and not a change. */
const listOrRead = (request: EntryLine) => request.action === "list" || request.action === "read";

/** Whether a request of each type of the project does not count as activity for the idle exit. */
const PROJECT_PASSIVE = {
	"watch-project": passive,
	person: listOrRead,
	thread: listOrRead,
	rule: listOrRead,
	parley: listOrRead,
	item: listOrRead,
	repo: listOrRead,
	message: active,
	digest: active,
	log: passive,
} satisfies { readonly [T in ProjectRequest["type"]]: (request: EntryLine) => boolean };

/**
 * What the entry has once the host is open: the harness, the root conversation, the storage and the project store. The
 * handle of the host database stays out: only the project store uses it.
 */
type Opened = Omit<EntryOpen, "db"> & Pick<ProjectsHost, "store">;

/** The projects entry, with the handles of the host in `options`. */
export default function projects(options: EntryOptions): Entry {
	const { scope } = options;
	let opened: Opened | undefined;

	const host = (): ProjectsHost => {
		if (opened === undefined) throw new Error("The host is not open yet");

		return { ...options, ...opened };
	};

	const requests: EntryRequest[] = Object.entries(PROJECT_PASSIVE).map(([type, isPassive]) =>
		type === "watch-project"
			? {
					type,
					schema: schemaOf(type),
					passive: isPassive,
					watch: (_request, watch) => serveProjectWatch(host(), watch),
				}
			: {
					type,
					schema: schemaOf(type),
					passive: isPassive,
					handle: async (line) => json(await handleProject(projectRequest(line), host())),
				},
	);

	return {
		extensions: [
			rulesExtension(() => host().store),
			logToolExtension(options.durable, { Type }, scope),
			projectToolsExtension(options.durable, { Type }, scope),
		],
		requests,
		input: digestHook(host),
		answeredAsk: (event, handlerOptions) => parleyReaction(host())(event, handlerOptions),
		reported: (event) => itemReports(host())(event),
		labels: workLabelChecks(() => host().store),
		protocol: { name: "projects", version: PROJECTS_PROTOCOL_VERSION },
		ask: (request, { author }) => projectAsk(request, host(), author),
		// The project store opens first, on the handle of the host, which the host closes. The first start then moves the
		// todos of the project to items, and the items that the children of an old store served to their labels, before
		// any reader of the items or the labels. A worker of work that ended, such as one that a message resumed, stops at
		// each start.
		open: async (entry) => {
			const store = await ProjectStore.open(entry.db);
			await migrateTodos(entry.harness, store, options.todos, entry.root.id);
			await migrateLabels(entry.harness, store, options.labelChild);
			opened = { harness: entry.harness, root: entry.root, storage: entry.storage, store };

			await stopEndedWork(host());
		},
		close: async () => {},
	};
}

/** The schema of the request type `type`: the branches of `ProjectRequestLine` of that type. */
function schemaOf(type: string): TSchema {
	return Type.Union(ProjectRequestLine.anyOf.filter((branch) => Value.Check(branch.properties.type, type)));
}

/**
 * `line` as a request of the project that gets a reply: the host checked a line of the socket against the schema of
 * its type, and a tool of the host sends a typed request. The host gives the handlers no line of the watch type.
 */
function projectRequest(line: EntryLine): HandledRequest {
	// SAFETY: the host gives the handler of a type only a line of that type that its schema checked, or a typed request,
	// and gives no handler a line of the watch type.
	return line as HandledRequest;
}

/** The reply `value` as JSON, without its undefined properties. */
function json(value: Replies[HandledRequest["type"]]): JsonValue {
	return copyJson(value, { omitUndefinedProperties: true });
}
