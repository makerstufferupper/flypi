/**
 * The server half of the resource plane (Phase 11.2 T27): one implementation per resource, and one
 * lookup that turns a resource command into guard → call → `reply(requestId, { [field]: snapshot })`.
 * `src/server/index.ts` keeps every command that is not a read/write snapshot exactly as it was; the
 * resource arms are what this replaces.
 *
 * The refusal sentences live here and stay verbatim: the panels' tests assert them
 * (`tests/server/server.test.ts`, `tests/server/secrets-server.test.ts`, `tests/server/memory-server.test.ts`).
 * `pi` has two because reading the versions and moving pi refuse with different words, which is why a
 * guard answers per direction rather than per resource.
 */
import { existsSync } from "node:fs";
import { readConfig, applyConfigEdits } from "../agent/config-files.ts";
import { applyPackageEdits, readPackages } from "../agent/packages.ts";
import { importAgentFiles, hostAgentsDir, listAgentFiles, readAgentTypes, type AgentImportReport, type AgentTypesSnapshot } from "../agent/subagent-agents.ts";
import { FlypiConfigError } from "../agent/runtime.ts";
import { mcpStatus } from "../agent/mcp-status.ts";
import type { FlypiPaths } from "../agent/paths.ts";
import { COMMAND_TO_RESOURCE, RESOURCES, type ResourceName } from "../shared/resources.ts";
import type { ClientCommand, PiVersions, SchedulerSnapshot, SubagentControl, SubagentTranscript, SubagentsSnapshot } from "./protocol.ts";
import type { SubagentControlRequest } from "./subagent-control.ts";
import type { MemoryApi } from "./memory-api.ts";
import type { SecretsApi } from "./secrets-api.ts";

/** The three ways a command speaks to a resource: read it, write it, or re-check it (`piCheck`). */
export type ResourceDirection = "read" | "check" | "write";

/** What the dispatcher hands a handler. The fake resources of the seam test are not `ClientCommand`s. */
export type ResourceCommand = { type: string; requestId?: string; conversationId?: string };

/**
 * A handler answers with the snapshot to reply on the resource's field, with `null` for a bare ack
 * (moving pi acks before the restart, and there is no snapshot left to show), or with a sentence for
 * a refused action — which is the shape `usePi` and `installUpdate` already had.
 */
export type ResourceHandler = (command: ResourceCommand) => unknown | Promise<unknown>;

/**
 * The guard and its verbatim refusal sentences per direction (`pi` is the resource whose two differ)
 * arrive as one pair or not at all: an `available` without `unavailable` would answer a refusal with a
 * TypeError instead of a sentence, so `refusal` never has to assert. The agent-dir resources (config,
 * packages, mcp) take the second branch — their process always can serve every direction.
 */
type ResourceGuards =
	| { available: (direction: ResourceDirection) => boolean; unavailable: { read: string; write: string } }
	| { available?: undefined; unavailable?: undefined };

export type ResourceImpl = {
	read?: ResourceHandler;
	/** "Check now": refreshes and replies on the same field as a read (pi's `piCheck`). */
	check?: ResourceHandler;
	apply?: ResourceHandler;
} & ResourceGuards;

/** One row of the dispatcher: what a command type resolves to. */
export interface ResourceEntry {
	/** The `ResultFrame` field carrying the snapshot. A fake resource names its own, outside the closed union. */
	field: string;
	/**
	 * Commands beyond the ones the shared table already names for this resource: `pi` adds its second
	 * write (`rollbackPi`) and its check (`piCheck`) here, because `RESOURCES` names one write per
	 * resource and no check at all. A fake resource declares all of its commands on these lists, which
	 * is why the strings are only loose here — `BuiltInResourceEntry` pins the built-ins to the protocol.
	 */
	reads?: readonly string[];
	checks?: readonly string[];
	writes?: readonly string[];
	impl: ResourceImpl;
}

/**
 * A built-in's extra commands are protocol names, so renaming one in `protocol.ts` fails to compile
 * here rather than leaving the command unmatched by both the dispatcher and the `switch` in index.ts.
 */
export interface BuiltInResourceEntry extends ResourceEntry {
	reads?: readonly ClientCommand["type"][];
	checks?: readonly ClientCommand["type"][];
	writes?: readonly ClientCommand["type"][];
}

/** The process the impls run in: the agent dir's paths and the optional capability callbacks. */
export interface ResourceDeps {
	paths: FlypiPaths;
	/** A package write reloads the *idle* conversations: a turn in flight keeps the extensions it started with (src/server/session-registry.ts `reloadExtensions`). */
	reloadExtensions: () => Promise<void>;
	piVersions?: () => PiVersions;
	piCheck?: () => Promise<PiVersions>;
	usePi?: (version: string) => Promise<string | null>;
	scheduler?: () => SchedulerSnapshot;
	/**
	 * The fleet of **one conversation** — the only dep here that is asked for by id. `scheduler` above is the
	 * opposite shape on purpose: that queue belongs to the daemon, this fleet belongs to the session that
	 * spawned it, so the reader gets the asking command's `conversationId` and answers for it alone.
	 */
	subagents?: (conversationId?: string) => SubagentsSnapshot;
	/**
	 * One subagent's own transcript (T46.6.1). Addressed by the pair that identifies a row, and by nothing else:
	 * the server resolves that pair to the session file the row persisted, so **no path is ever asked for** and
	 * none is ever answered with (`src/server/session-registry.ts`, `.scratch/plans/t46-6-plan.md` decision 3).
	 */
	subagentTranscript?: (conversationId: string, agentId: string) => SubagentTranscript;
	/**
	 * Stop or steer one subagent (T46.6.3). The **first write here that speaks to a plugin** rather than to a file:
	 * the two commands are `src/server/subagent-control.ts`'s over the extension bus, and they carry the same pair
	 * the two reads above do, because an agent id means one thing in one conversation and nothing in another.
	 * Outcome-or-refusal is the answer (`SubagentControl`), so this is not a snapshot and the field it replies on
	 * is not a resource's — an action's, like `revealSecret`'s `revealed`.
	 */
	subagentControl?: (request: SubagentControlRequest) => Promise<SubagentControl>;
	secrets?: SecretsApi;
	memory?: MemoryApi;
}

/** The command a resource answers for, resolved to its handler, guard and result field. */
export interface ResourceTarget {
	field: string;
	direction: ResourceDirection;
	impl: ResourceImpl;
	run: ResourceHandler;
}

/** The refusal sentence for a direction this process cannot serve; null when it can. */
export function refusal(impl: ResourceImpl, direction: ResourceDirection): string | null {
	if (!impl.available || impl.available(direction)) return null;
	return direction === "write" ? impl.unavailable.write : impl.unavailable.read;
}

/**
 * The agent files with the import source beside them, and one failure an open panel must not lose.
 *
 * `readAgentTypes` reads the root's default model out of `settings.json` through `readForWrite`, which **throws**
 * on a file that will not parse. Letting that reach the dispatcher would blank the list and tell the operator
 * they have no agent types, so the rows that are really on disk come back with no model claims and the file's own
 * sentence in `errors` — the way `readConfig` reports that same file instead of answering an empty config
 * (src/agent/config-files.ts). Any other throw is a flypi bug, not a state, and stays an error frame.
 *
 * `imported` is the report the write just produced: it names the directory the copy actually read, which is the
 * one thing the refreshed list cannot say for itself, and its three lists are the answer to the click — `skipped`
 * above all, since that is the list saying the operator's own files were left alone. A read passes no report and
 * gets none of the three keys, so an absent list is never the same answer as an empty one.
 */
async function agentTypesSnapshot(paths: FlypiPaths, imported?: AgentImportReport): Promise<AgentTypesSnapshot> {
	const source = imported ? { path: imported.source, exists: imported.exists } : { path: hostAgentsDir(), exists: existsSync(hostAgentsDir()) };
	const report = imported ? { copied: imported.copied, skipped: imported.skipped, ignored: imported.ignored } : {};
	try {
		return { ...(await readAgentTypes(paths)), source, ...report };
	} catch (error) {
		if (!(error instanceof FlypiConfigError)) throw error;
		return { rows: listAgentFiles(paths), source, errors: [error.message], ...report };
	}
}

/** The ten built-in resources, from the shared table's command names and this process's `deps`. */
/**
 * The built-in table: one entry per `RESOURCES` name — `tsc` refuses the literal below if one is missing — plus
 * the entry the table cannot name, `subagentControl`, which is a command pair with no read and an outcome for an
 * answer (`src/server/subagent-control.ts`). It rides the same dispatcher because `writes` is what a dispatcher
 * needs; it is not in `RESOURCES` because that table is the list of snapshots a panel reads and writes.
 */
export type BuiltInResources = Record<ResourceName | "subagentControl", BuiltInResourceEntry>;

export function resourceEntries(deps: ResourceDeps): BuiltInResources {
	// The commands and fields come from RESOURCES (src/shared/resources.ts), so the dispatcher and the
	// protocol cannot drift; only the two commands the table cannot name (rollbackPi, piCheck) are added below.
	return {
		config: {
			field: RESOURCES.config.field,
			impl: {
				read: () => readConfig(deps.paths),
				apply: (command) => {
					// No reload on purpose: a conversation already holds the model runtime it started with,
					// and a new one reads the new files.
					applyConfigEdits(deps.paths, command as CommandOf<"saveConfig">);
					return readConfig(deps.paths);
				},
			},
		},
		packages: {
			field: RESOURCES.packages.field,
			impl: {
				// The packages the agent loads, from the agent dir; no network (src/agent/packages.ts).
				read: () => readPackages(deps.paths),
				// npm or git does the work, so this is the slow one; the conversation on screen gets the
				// change, which is why the reload is part of the write and not the caller's business.
				apply: async (command) => {
					const snapshot = await applyPackageEdits(deps.paths, command as CommandOf<"savePackages">);
					await deps.reloadExtensions();
					return snapshot;
				},
			},
		},
		mcp: {
			field: RESOURCES.mcp.field,
			impl: {
				// The servers themselves are asked. Slow by nature (a stdio server has to start), which is
				// why the panel asks once rather than polling (src/agent/mcp-status.ts).
				read: () => mcpStatus(deps.paths),
			},
		},
		pi: {
			field: RESOURCES.pi.field,
			checks: ["piCheck"],
			writes: ["rollbackPi"],
			impl: {
				available: (direction) =>
					direction === "write" ? deps.usePi !== undefined : direction === "check" ? deps.piCheck !== undefined : deps.piVersions !== undefined,
				unavailable: {
					read: "this flypi process does not manage pi versions — it is a checkout or a headless server",
					write:
						"this flypi process does not manage pi versions — in a checkout, `npm install @earendil-works/pi-coding-agent@X && npm test && npm run smoke`",
				},
				// Which pi answers, and what could be moved to. The daemon's daily stamp, never a live
				// check — the same rule `packages` follows.
				read: () => deps.piVersions!(),
				// The registry asked now; the fresh answer arrives as the same `pi` frame.
				check: () => deps.piCheck!(),
				// The pointer moves and the daemon restarts through the CLI, so the ack has to go out
				// first: this socket is the one being replaced. A refusal is the sentence, not a snapshot.
				apply: (command) => deps.usePi!((command as CommandOf<"usePi">).version),
			},
		},
		secrets: {
			field: RESOURCES.secrets.field,
			impl: {
				available: () => deps.secrets !== undefined,
				unavailable: { read: "this flypi process has no vault open", write: "this flypi process has no vault open" },
				// A snapshot never carries a value — only masks, counters and key state (docs/secrets.md).
				read: () => deps.secrets!.snapshot(),
				// The refreshed list comes back with the ack: the page shows what the vault holds now,
				// including the mask it chose for a value it never sends back.
				apply: (command) => deps.secrets!.apply((command as CommandOf<"saveSecrets">).secrets),
			},
		},
		memory: {
			field: RESOURCES.memory.field,
			impl: {
				available: () => deps.memory !== undefined,
				unavailable: {
					read: "this flypi process has no memory store open — `flypi start` runs the one that owns it",
					write: "this flypi process has no memory store open — `flypi start` runs the one that owns it",
				},
				read: () => deps.memory!.snapshot(),
				// The refreshed store comes back with the ack: the panel shows what the write produced,
				// including the audit row it just wrote.
				apply: (command) => deps.memory!.apply((command as CommandOf<"saveMemory">).memories),
			},
		},
		scheduler: {
			field: RESOURCES.scheduler.field,
			impl: {
				available: () => deps.scheduler !== undefined,
				// The queue belongs to the daemon, not to a conversation, so a process without one says so
				// in an error frame the panel can show rather than rendering an empty table.
				unavailable: { read: "this flypi process has no scheduler — `flypi start` runs one", write: "this flypi process has no scheduler — `flypi start` runs one" },
				read: () => deps.scheduler!(),
			},
		},
		subagentAgents: {
			field: RESOURCES.subagentAgents.field,
			impl: {
				// The agent types the subagent extension can spawn, from the agent dir, with the model each run lands
				// on. No guard: like config and packages, this process always can serve both directions, and the
				// catalog read is pi's own runtime over this root (src/agent/subagent-agents.ts). The refusal the
				// container needs is not a guard either — it is `source.exists` on the snapshot.
				read: () => agentTypesSnapshot(deps.paths),
				// The operator's one click that reads the host `~/.pi/agent/agents`, writing only into flypi's own dir
				// and never over a file that is already there. Nothing reloads, for `applyConfigEdits`' reason and
				// pi's: the extension re-reads the dir on every spawn, so a conversation already open keeps the type
				// list its tool description was registered with.
				apply: async () => {
					const report = importAgentFiles(deps.paths);
					// Two refusals, both a sentence rather than an unchanged list: the source *is* flypi's dir (the
					// module's own words, which say why), and the source is simply not there — the state a socket can
					// still be asked to import from, because the panel's disabled button is a convenience, not a guard.
					if (report.error) return report.error;
					if (!report.exists) return `${report.source} does not exist — there is nothing to import from it`;
					return agentTypesSnapshot(deps.paths, report);
				},
			},
		},
		subagents: {
			field: RESOURCES.subagents.field,
			impl: {
				// Guarded like `scheduler`, `secrets` and `memory` because it is optional in `deps` the same way
				// they are — and it has to stay optional: `tests/server/resources-server.test.ts` builds this whole
				// table with only `paths` and `reloadExtensions`, so a required dep would fail that test for a
				// reason that looks nothing like this resource.
				available: () => deps.subagents !== undefined,
				unavailable: {
					read: "this flypi process has no subagent fleet to read — `flypi start` serves the conversations that have one",
					write: "this flypi process has no subagent fleet to read — `flypi start` serves the conversations that have one",
				},
				// The asking conversation's own fleet: `src/server/index.ts` hands the whole parsed command to
				// `run`, so `conversationId` is the routing and dropping it is not a smaller read, it is a
				// different — wrong — conversation.
				read: (command) => deps.subagents!(command.conversationId),
			},
		},
		subagentTranscript: {
			field: RESOURCES.subagentTranscript.field,
			impl: {
				// Guarded for the same reason `subagents` is: optional in `deps`, so a process with no conversations
				// refuses in a sentence rather than answering an empty transcript — which would be indistinguishable
				// from a child that said nothing.
				available: () => deps.subagentTranscript !== undefined,
				unavailable: {
					read: "this flypi process has no subagent transcripts to read — `flypi start` serves the conversations that have one",
					write: "this flypi process has no subagent transcripts to read — `flypi start` serves the conversations that have one",
				},
				// Both halves of the address come from the command, and only those two — and nothing else can, because
				// the command's schema is `additionalProperties: false` (T46.6.5): a frame that adds a `sessionFile` of
				// its own is refused by `parseClientCommand` and never reaches this handler. That closure, not intent, is
				// why a client cannot name a file to be opened; `tests/server/resources-server.ts` additionally pins that
				// the reader is handed the pair alone whatever the command object it was given happens to carry. The
				// outcome — entries or one of three reasons — is the answer itself, not a guard: a row with no
				// transcript is a fact about the child, not about this process.
				read: (command) => {
					const asked = command as CommandOf<"subagentTranscript">;
					return deps.subagentTranscript!(asked.conversationId, asked.agentId);
				},
			},
		},
		// Not a resource in `src/shared/resources.ts`: it has no read, and its answer is an outcome rather than a
		// snapshot. The dispatcher still routes it — a `writes` list is a `writes` list — which is what keeps
		// `src/server/index.ts` free of a routing arm for the first control pair on the protocol.
		subagentControl: {
			field: "subagentControl",
			writes: ["subagentStop", "subagentSteer"],
			impl: {
				// Optional in `deps` for the same reason the two reads above are: the command-coverage test builds
				// this table with `paths` and `reloadExtensions` alone. A process with no conversations refuses in a
				// sentence rather than waiting 20 s for an extension it never had.
				available: () => deps.subagentControl !== undefined,
				unavailable: {
					read: "this flypi process has no subagents to control — `flypi start` serves the conversations that have one",
					write: "this flypi process has no subagents to control — `flypi start` serves the conversations that have one",
				},
				// One entry for both verbs, so the address they carry cannot drift; only the message differs, and it
				// is present because the schema of the command that arrived says so.
				apply: (command) => {
					const asked = command as CommandOf<"subagentStop"> | CommandOf<"subagentSteer">;
					return deps.subagentControl!(
						asked.type === "subagentSteer"
							? { verb: "steer", conversationId: asked.conversationId, agentId: asked.agentId, message: asked.message }
							: { verb: "stop", conversationId: asked.conversationId, agentId: asked.agentId },
					);
				},
			},
		},
	};
}

/**
 * One lookup for every resource command: the shared table's read/write commands plus whatever a
 * resource declares beyond them. Later entries win, so `startFlypiServer` merges the built-ins under
 * the `resources` option and a test can register its own resource without touching `index.ts`.
 */
export function commandTargets(resources: Record<string, ResourceEntry>): Map<string, ResourceTarget> {
	const target = (entry: ResourceEntry, direction: ResourceDirection): ResourceTarget => ({
		field: entry.field,
		direction,
		impl: entry.impl,
		run: (direction === "write" ? entry.impl.apply : direction === "check" ? entry.impl.check : entry.impl.read)!,
	});
	const targets = new Map<string, ResourceTarget>();
	for (const [command, name] of COMMAND_TO_RESOURCE) {
		// The merge only ever replaces or extends a built-in, so every table name has an entry here — and when it
		// does not, that is a resource added to `RESOURCES` and not to `resourceEntries`, which used to arrive as
		// `TypeError: Cannot read properties of undefined (reading 'field')` from inside `target`: it named no
		// resource, and it took every other server test down with it. A table row is a promise about a handler.
		const entry = resources[name];
		if (!entry) throw new Error(`resource '${name}' has no entry in resourceEntries (src/server/resources-server.ts)`);
		targets.set(command, target(entry, RESOURCES[name].write === command ? "write" : "read"));
	}
	for (const entry of Object.values(resources)) {
		for (const command of entry.reads ?? []) targets.set(command, target(entry, "read"));
		for (const command of entry.checks ?? []) targets.set(command, target(entry, "check"));
		for (const command of entry.writes ?? []) targets.set(command, target(entry, "write"));
	}
	return targets;
}

/** Narrow a dispatched command to the shape its type's schema guarantees. */
export type CommandOf<T extends ClientCommand["type"]> = Extract<ClientCommand, { type: T }>;
