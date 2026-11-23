/**
 * The WS wire protocol (docs/protocol.md). One JSON object per frame, in both directions.
 *
 * Commands are validated on the way in — this is the trust boundary. The pi event payloads
 * carried by `event` frames are passed through unchanged, so a reassembled transcript is
 * identical to what the session emitted (that equality is Phase 1's feature, not a
 * nice-to-have). The frame around them is what this file owns: `seq`, `conversationId`,
 * `requestId`.
 */
import { Type, type Static, type TSchema } from "typebox";
import { Check, Errors } from "typebox/value";
import { MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES } from "../shared/attachments.ts";

export const PROTOCOL_VERSION = 1;

const Id = Type.String({ minLength: 1, maxLength: 512 });
const RequestId = Type.String({ minLength: 1, maxLength: 100 });

/** `steer` interrupts the running turn, `followUp` waits for it. Required while streaming. */
const QueueMode = Type.Union([Type.Literal("steer"), Type.Literal("followUp")]);

/**
 * A pasted file (src/shared/attachments.ts). Bytes as base64, so the size limit is checked here as a
 * character count — the trust boundary cannot know what the bytes decode to.
 */
const Attachment = Type.Object({
	name: Type.String({ minLength: 1, maxLength: 200 }),
	mimeType: Type.String({ minLength: 1, maxLength: 100 }),
	data: Type.String({ minLength: 1, maxLength: Math.ceil(MAX_ATTACHMENT_BYTES * 4 / 3) }),
});

export const PromptCommand = Type.Object({
	type: Type.Literal("prompt"),
	conversationId: Id,
	/** Empty is allowed only with an attachment; the registry refuses a prompt that has neither. */
	text: Type.String(),
	attachments: Type.Optional(Type.Array(Attachment, { maxItems: MAX_ATTACHMENTS })),
	mode: Type.Optional(QueueMode),
	requestId: Type.Optional(RequestId),
});

export const AbortCommand = Type.Object({
	type: Type.Literal("abort"),
	conversationId: Id,
	requestId: Type.Optional(RequestId),
});

export const NewSessionCommand = Type.Object({
	type: Type.Literal("newSession"),
	cwd: Type.Optional(Id),
	requestId: Type.Optional(RequestId),
});

/**
 * Open an existing session file (the sidebar's "open") as its **own** conversation.
 *
 * Path-scoped, not conversation-scoped: every session file gets one conversation of its own, so opening a
 * session never rebinds or disposes whatever the client was looking at. The `result` names the conversation
 * that answers the file — the one already on it when there is one, otherwise a new one — and the client
 * resumes it. No `conversationId` is asked for, because a page recovering from a restart holds ids the
 * server has forgotten and still has to be able to open a session.
 */
export const SwitchSessionCommand = Type.Object({
	type: Type.Literal("switchSession"),
	sessionPath: Id,
	requestId: Type.Optional(RequestId),
});

/**
 * Branch the conversation at one of its answers, into a new conversation.
 *
 * The message is named by the `seq` of the `message_end` frame that carried it — the same number the
 * UI already holds for the message it is rendering. A position we each counted separately (nth answer,
 * nth rendered message) would have to agree across the wire by coincidence; the seq is the identity the
 * stream gave that message.
 */
export const ForkCommand = Type.Object({
	type: Type.Literal("fork"),
	conversationId: Id,
	messageSeq: Type.Integer({ minimum: 1 }),
	requestId: Type.Optional(RequestId),
});

export const SetModelCommand = Type.Object({
	type: Type.Literal("setModel"),
	conversationId: Id,
	provider: Id,
	modelId: Id,
	requestId: Type.Optional(RequestId),
});

export const SetThinkingLevelCommand = Type.Object({
	type: Type.Literal("setThinkingLevel"),
	conversationId: Id,
	level: Type.Union([
		Type.Literal("off"),
		Type.Literal("minimal"),
		Type.Literal("low"),
		Type.Literal("medium"),
		Type.Literal("high"),
		Type.Literal("xhigh"),
		Type.Literal("max"),
	]),
	requestId: Type.Optional(RequestId),
});

/**
 * The answer to an extension's question (`ctx.ui.select` / `confirm` / `input`, pushed as an
 * `extensionUi` frame). `value` is the option or the text; null is "cancelled", which is what pi's
 * own dialogs report when the user dismisses them.
 */
export const ExtensionReplyCommand = Type.Object({
	type: Type.Literal("extensionReply"),
	conversationId: Id,
	dialogId: Id,
	value: Type.Union([Type.String({ maxLength: 8000 }), Type.Null()]),
	requestId: Type.Optional(RequestId),
});

/** Reconnect: "send me everything after seq N". */
export const ResumeCommand = Type.Object({
	type: Type.Literal("resume"),
	conversationId: Id,
	afterSeq: Type.Integer({ minimum: 0 }),
	requestId: Type.Optional(RequestId),
});

/**
 * Stop streaming one conversation to this socket. A page holds every session it has opened, but only the
 * ones with a turn in flight (and the one on screen) need to keep their pi session attached: an idle
 * background conversation can be detached and then evicted by its own idle TTL, and a later `resume`
 * re-attaches it. Detaching is per socket, so another tab's subscription is untouched.
 */
export const UnsubscribeCommand = Type.Object({
	type: Type.Literal("unsubscribe"),
	conversationId: Id,
	requestId: Type.Optional(RequestId),
});

/** The sidebar's "open": the session files flypi owns. No conversation needed. */
export const ListSessionsCommand = Type.Object({
	type: Type.Literal("listSessions"),
	requestId: Type.Optional(RequestId),
});

/** Rename the current conversation's session (pi's own session name, not a flypi side-store). */
export const RenameSessionCommand = Type.Object({
	type: Type.Literal("renameSession"),
	conversationId: Id,
	name: Type.String({ minLength: 1, maxLength: 200 }),
	requestId: Type.Optional(RequestId),
});

/**
 * Delete one session file, permanently. Path-scoped like `listSessions`: the sidebar's rows are
 * keyed by path, and deleting is not something you can undo. The `result` carries the refreshed
 * `sessions` list, so the row that was deleted is gone from the screen as soon as it is gone from disk.
 */
export const DeleteSessionCommand = Type.Object({
	type: Type.Literal("deleteSession"),
	sessionPath: Id,
	requestId: Type.Optional(RequestId),
});

/**
 * What the debug panel shows, and what the sidebar's model/thinking selectors list.
 * `memoryBlock` is the block the last turn actually injected, or null when none was.
 */
export const DebugCommand = Type.Object({
	type: Type.Literal("debug"),
	conversationId: Id,
	requestId: Type.Optional(RequestId),
});

/**
 * The scheduler: what is queued, when it next runs, and what the last runs did
 * (docs/architecture.md Phase 4.5). Not conversation-scoped — the queue belongs to the daemon.
 */
export const SchedulerCommand = Type.Object({
	type: Type.Literal("scheduler"),
	requestId: Type.Optional(RequestId),
});

/**
 * What the settings panel reads and edits: provider endpoints in `.flypi/agent/models.json` and MCP
 * servers in `.flypi/agent/mcp.json`. Neither is conversation-scoped — they are the agent dir's config,
 * like `listSessions` is the session files. `getConfig` answers with the current files; `saveConfig`
 * applies edits and answers with the refreshed files, so the panel shows what is on disk after the write.
 *
 * An edit carries only the fields the user touched, and `models` only *adds* ids: the files hold far
 * more than the panel shows (`compat`, `cost`, extra headers), and flypi never rewrites what it does not
 * show. `remove: true` deletes one entry. `files` is the exception, and the way to reach what the forms do
 * not hold: it replaces `models.json` or `settings.json` with the text typed in, checked against the text
 * the editor was shown. See `src/agent/config-files.ts`.
 */
export const GetConfigCommand = Type.Object({
	type: Type.Literal("getConfig"),
	requestId: Type.Optional(RequestId),
});

/** Names become provider keys and `mcp__<server>__<tool>` tool names, so the server's own rule is checked here. */
const ConfigName = Type.String({ minLength: 1, maxLength: 100, pattern: "^[A-Za-z0-9][A-Za-z0-9_-]*$" });
const Text = Type.String({ maxLength: 500 });
/**
 * The OAuth fields the panel edits. pi's others (`clientName`, `clientRegistration`, `callbackPort`,
 * `authServerMetadataUrl`) are read field by field as well, so an entry that has them keeps them.
 */
const OAuthFields = Type.Object({
	clientId: Type.Optional(Text),
	clientSecret: Type.Optional(Text),
	callbackUrl: Type.Optional(Text),
	scope: Type.Optional(Text),
});

/** pi's own tool-reach settings for a server (docs/mcp.md "Control tool exposure"). */
const McpExposure = Type.Union([
	Type.Literal("direct"),
	Type.Literal("deferred"),
	Type.Literal("codemode"),
	Type.Literal("hidden"),
]);

export const EndpointEdit = Type.Object({
	name: ConfigName,
	baseUrl: Type.Optional(Text),
	api: Type.Optional(Type.String({ maxLength: 100 })),
	/** May be a literal, `${ENV_VAR}` or `!command` — passed through exactly as pi reads it. */
	apiKey: Type.Optional(Text),
	models: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 200 }), { maxItems: 100 })),
	remove: Type.Optional(Type.Literal(true)),
});

export const McpEdit = Type.Object({
	name: ConfigName,
	url: Type.Optional(Text),
	command: Type.Optional(Text),
	args: Type.Optional(Type.Array(Text, { maxItems: 100 })),
	/** Written as `headers.Authorization`; the other headers of an entry are never touched. */
	authorization: Type.Optional(Text),
	/** Written as the whole `env` map (a row carries every entry the file has); an empty value removes that key. */
	env: Type.Optional(Type.Record(Type.String(), Text)),
	cwd: Type.Optional(Text),
	description: Type.Optional(Text),
	exposure: Type.Optional(McpExposure),
	/** Per-tool overrides of `exposure`, keyed as pi reads them: an offered tool name or a `*` pattern. */
	toolExposure: Type.Optional(Type.Record(Type.String(), McpExposure)),
	oauth: Type.Optional(OAuthFields),
	enabled: Type.Optional(Type.Boolean()),
	remove: Type.Optional(Type.Literal(true)),
});

/**
 * Which endpoint a new conversation starts on — `defaultProvider` and `defaultModel` in
 * `.flypi/agent/settings.json`, the pair `resolveConfiguredModel()` reads (src/agent/runtime.ts).
 * The model is named as well as the provider because one endpoint can define several.
 */
export const DefaultsEdit = Type.Object({
	provider: ConfigName,
	model: Type.String({ minLength: 1, maxLength: 200 }),
});

/** The same pair as read from the file: plain strings, because settings.json may not name one yet. */
export const DefaultsRow = Type.Object({
	provider: Type.String(),
	model: Type.String(),
});

/**
 * The two files the settings view offers as text — everything its forms do not hold (`compat`, cost,
 * `contextWindow`, a model's `input`, settings.json's thinking level, tool list and `permissions`).
 * `mcp.json` is not one of them: its form already covers every field the daemon reads.
 */
const ConfigFileName = Type.Union([Type.Literal("models"), Type.Literal("settings")]);

/** One of those files, exactly as it is on disk — `""` when it does not exist yet. */
export const ConfigFileRow = Type.Object({
	name: ConfigFileName,
	text: Type.String(),
});

/**
 * Replace one of those files wholesale. `base` is the text the editor was loaded with: a file that has
 * moved since then is refused rather than overwritten, because these files hold credentials and the
 * panel's own lists write them too. The text has to parse as a JSON object — see `applyConfigEdits`.
 */
export const ConfigFileEdit = Type.Object({
	name: ConfigFileName,
	text: Type.String({ maxLength: 200_000 }),
	base: Type.Optional(Type.String({ maxLength: 200_000 })),
});

export const SaveConfigCommand = Type.Object({
	type: Type.Literal("saveConfig"),
	endpoints: Type.Optional(Type.Array(EndpointEdit, { maxItems: 50 })),
	mcpServers: Type.Optional(Type.Array(McpEdit, { maxItems: 50 })),
	/** Sets the default. Omitted means settings.json is not touched at all. */
	defaults: Type.Optional(DefaultsEdit),
	/** Replaces one of the two files with the text typed in the raw editor. */
	files: Type.Optional(Type.Array(ConfigFileEdit, { maxItems: 2 })),
	requestId: Type.Optional(RequestId),
});

/**
 * Are the configured MCP servers reachable? Asked for when the settings view is opened, never polled: a
 * probe spawns an stdio server and opens an HTTP connection, which is not something to do on a timer.
 * Answers with `mcpStatus` — flypi's own connections to those servers, not the ones a running conversation
 * happens to hold (src/agent/mcp-status.ts).
 */
export const McpStatusCommand = Type.Object({
	type: Type.Literal("mcpStatus"),
	requestId: Type.Optional(RequestId),
});

/**
 * Sign one configured MCP server in through the browser (docs/architecture.md Phase 5, risk 5). The request
 * stays open until the sign-in ends: the URL to open arrives as an `mcpAuth` frame, and the ack is the
 * refreshed `mcpStatus` — the row the user was looking at, now answering. A server this cannot sign in to
 * (a stdio entry, one with its own `Authorization` header) is an `error` frame for the `requestId`.
 */
export const McpSignInCommand = Type.Object({
	type: Type.Literal("mcpSignIn"),
	name: ConfigName,
	requestId: Type.Optional(RequestId),
});

/**
 * The address the browser was redirected to, pasted back for the sign-in named `name` — the answer to its
 * `mcpAuth` frame, so no `requestId` of its own. Empty cancels. Nothing else answers a sign-in: when the
 * browser can reach this machine, the loopback callback finishes it and no frame is needed.
 */
export const McpRedirectCommand = Type.Object({
	type: Type.Literal("mcpRedirect"),
	name: ConfigName,
	url: Type.String({ maxLength: 4096 }),
	requestId: Type.Optional(RequestId),
});

/**
 * One extension package: pi's own source string, kept exactly as `.flypi/agent/settings.json` holds it — an
 * npm spec, a git URL or a path (pi's docs/packages.md). No name pattern: a URL and a path are both legal.
 */
const PackageSource = Type.String({ minLength: 1, maxLength: 500 });

/**
 * What the settings view lists for `packages`. `installed` is false when the entry names something the code
 * is not on disk for yet; `update` is the daemon's daily answer (src/agent/packages.ts), never a live check —
 * asking the registries and every git remote is not something to do when a panel opens.
 */
export const PackageRow = Type.Object({
	source: Type.String({ minLength: 1 }),
	scope: Type.Union([Type.Literal("user"), Type.Literal("project")]),
	installed: Type.Boolean(),
	path: Type.String(),
	/** The version the installed code's own `package.json` says. A source that names a version is pinned,
	 *  and this is what tells the reader which version that is (docs/pi-upgrades.md). */
	version: Type.Optional(Type.String()),
	update: Type.Optional(Type.Boolean()),
	/** The npm package an `npm:` source names, version stripped. Absent for a git URL or a path, and its
	 *  presence next to a source that is not `npm:<name>` is what reads as pinned. */
	name: Type.Optional(Type.String()),
	/** Published releases, oldest first, from the same daily stamp — what "install this version" offers. */
	versions: Type.Optional(Type.Array(Type.String())),
	/** The newest published release newer than what is installed. */
	available: Type.Optional(Type.String()),
});

export const PackagesSnapshot = Type.Object({
	packages: Type.Array(PackageRow),
	/** When the daemon last asked the registries; absent until it has. */
	checkedAt: Type.Optional(Type.String()),
	/** A `settings.json` pi could not read — said, rather than shown as "no packages". */
	errors: Type.Array(Type.String()),
});

/**
 * The extension packages the agent loads, as `.flypi/agent/settings.json` declares them. Asked when the
 * settings view opens; reaches no network (src/agent/packages.ts).
 */
export const PackagesCommand = Type.Object({
	type: Type.Literal("packages"),
	requestId: Type.Optional(RequestId),
});

/**
 * Install, remove or update packages. pi's own package manager does it, so its source forms and its rules
 * apply: a source naming a version or a git ref is pinned and `update` leaves it where it is. The install
 * runs npm or git, which takes seconds — the page shows a busy state rather than polling. The `result` carries
 * the refreshed list; a source pi could not install is an `error` frame, and edits earlier in the same request
 * have already been applied.
 */
export const SavePackagesCommand = Type.Object({
	type: Type.Literal("savePackages"),
	install: Type.Optional(Type.Array(PackageSource, { maxItems: 10 })),
	remove: Type.Optional(Type.Array(PackageSource, { maxItems: 10 })),
	update: Type.Optional(Type.Array(PackageSource, { maxItems: 10 })),
	requestId: Type.Optional(RequestId),
});

/**
 * One agent file plus what flypi can say about the model a run of it would land on.
 *
 * `runsOn` and `resolvable` are optional because a row must be able to claim nothing: a root whose
 * `settings.json` never configured a default model has no conversation model to name, and a runtime that could
 * not be built leaves every row with the file's own facts and no model answer (src/agent/subagent-agents.ts,
 * `readAgentTypes`). What the answer was computed over — the available set, 402 entries on a root with two
 * credentialed providers — is deliberately **not** on the wire; a row carries only its own answer.
 */
export const SubagentAgentsRow = Type.Object({
	/** The type as the extension names it: the `name:` key, else the filename without `.md`. */
	type: Type.String(),
	/** The file itself, inside `<root>/.flypi/agent/agents`. */
	file: Type.String(),
	description: Type.Optional(Type.String()),
	/** The model the file asked for, spelled as the file spells it. */
	model: Type.Optional(Type.String()),
	/** The thinking level the file asked for, same. */
	thinking: Type.Optional(Type.String()),
	/** Why this file will not become a type. It still gets a row: silence is the failure this list exists for. */
	invalid: Type.Optional(Type.String()),
	/** `provider/modelId` the subagent will actually run on — the asked model, or the conversation's own. */
	runsOn: Type.Optional(Type.String()),
	/** False when the file named a model flypi cannot serve, which is the warning the panel shows. */
	resolvable: Type.Optional(Type.Boolean()),
	/** True when the model the run lands on cannot do the thinking level the file asked for. */
	thinkingUnsupported: Type.Optional(Type.Boolean()),
	/** True when the file asked for no model at all, so `runsOn` is the conversation's model, not its choice. */
	inherited: Type.Optional(Type.Boolean()),
});

/**
 * The agent types flypi's subagent extension can spawn (`<root>/.flypi/agent/agents/*.md`) and the directory an
 * import would read from. `source` is part of the snapshot rather than a refusal: a machine with no
 * `~/.pi/agent/agents` — the dev container, permanently — is a state the panel renders a reason from, not an error.
 */
export const SubagentAgentsSnapshot = Type.Object({
	rows: Type.Array(SubagentAgentsRow),
	source: Type.Object({ path: Type.String(), exists: Type.Boolean() }),
	/** One sentence per thing that left the rows only half answered — a `settings.json` that will not parse, say. */
	errors: Type.Array(Type.String()),
	// The three lists of the import that produced this snapshot, so `importSubagentAgents` answers with what it did
	// instead of with the list a plain read already gives. They are optional because only the write carries them: a
	// read has no import to report, and an empty `skipped` there would claim "nothing was already here" — the one
	// thing the operator most needs this answer to be honest about. Absent on a read, never empty.
	/** Destinations the import wrote, in the order it wrote them. */
	copied: Type.Optional(Type.Array(Type.String())),
	/** Types it left byte for byte as the operator had them — the list that proves nothing was overwritten. */
	skipped: Type.Optional(Type.Array(Type.String())),
	/** Entries that were no regular `.md`, so never became types. */
	ignored: Type.Optional(Type.Array(Type.String())),
});

/**
 * The agent types the fleet can spawn, and whether there is anywhere to import them from. Asked when the
 * settings view opens; the model answer reads this root's own catalog and reaches no network
 * (src/agent/subagent-agents.ts).
 */
export const SubagentAgentsCommand = Type.Object({
	type: Type.Literal("subagentAgents"),
	requestId: Type.Optional(RequestId),
});

/**
 * Copy the host `~/.pi/agent/agents/*.md` into flypi's own agents dir — the operator's one click, and the only
 * read flypi makes of the host tree (docs/risks.md risk 1). A name that is already there is left byte for byte as
 * the operator wrote it. The `result` carries the refreshed list *and* the report of the run — `copied`, `skipped`
 * (the names that were already there, kept) and `ignored` — because the refreshed list alone cannot tell the
 * operator what the click did. A source that is not there is an `error` frame naming the path it looked in.
 * Nothing reloads: the extension re-reads the dir on every spawn, but the
 * `Agent` tool's *description* lists the types from when the conversation started, so the new ones appear in new
 * conversations.
 */
export const ImportSubagentAgentsCommand = Type.Object({
	type: Type.Literal("importSubagentAgents"),
	requestId: Type.Optional(RequestId),
});

/**
 * What this conversation's subagents are, were and are doing — the read half of the fleet (§T46.4).
 *
 * The **first resource scoped to a conversation** rather than to the process, which is why it carries
 * `conversationId` like `prompt`/`resume`/`renameSession` do and not like `scheduler`, whose own comment says
 * its queue "belongs to the daemon, not to a conversation" (`src/server/resources-server.ts`). One daemon holds
 * many conversations and each spawned its own agents; a command that named none could only answer about the
 * wrong one, and nothing on the wire would say so.
 *
 * Asked once when the panel opens and kept current by the push frame (`SubagentsFrame` below) rather than
 * polled; a process with no conversations to read answers with a refusal rather than an empty fleet.
 */
export const SubagentsCommand = Type.Object({
	type: Type.Literal("subagents"),
	conversationId: Id,
	requestId: Type.Optional(RequestId),
});

/**
 * What a row says an agent is doing. The four terminal names are the split the extension emits
 * (`completed`/`error`/`stopped`/`aborted`); `running` is a live one, and `interrupted` is flypi's own word
 * for a row reconstructed from a persisted entry that carries neither a terminal status nor a completion time
 * (`.scratch/plans/t46-4-plan.md` decision 6 — 0.26.2's records never produce one, so this is the label that
 * stays unused rather than one the page can ignore).
 */
const FleetStatus = Type.Union([
	Type.Literal("running"),
	Type.Literal("completed"),
	Type.Literal("error"),
	Type.Literal("stopped"),
	Type.Literal("aborted"),
	Type.Literal("interrupted"),
]);

/**
 * One subagent of one conversation, as its events described it (`src/agent/fleet.ts`'s `reduceFleet`,
 * `.scratch/plans/t46-subagents-plan.md` §T46.4).
 *
 * This is `FleetRow` (`src/agent/fleet.ts`) written a second time on purpose: that module is the pure half
 * and must not import from `src/server/*`, so nothing is generated between the two. The pairing is pinned in
 * `tests/server/protocol.test.ts` — every key of the interface is declared here, and a row `reduceFleet`
 * actually produced off the recorded fixtures validates.
 *
 * Two fields are **absent here and present in the store**, for opposite reasons. There is **no `outputFile`**:
 * it is on no `subagents:*` payload and on no persisted entry, so a declared field would read `undefined` after
 * every reload and the page could never tell "no file" from "lost" (plan decision 2). There is **no
 * `sessionFile`** either, and that one is a field the store keeps rather than a field that was never there:
 * `src/agent/fleet.ts`'s row carries the agent's own persisted session path because `reconstruct` reads it off
 * the conversation's `subagents:record` entry and `subagentTranscript` resolves it **server-side** from a
 * conversation id plus an agent id (T46.6.1). The page therefore has no use for a host path, and
 * `wireFleet` (`src/server/session-registry.ts`) drops it where a row becomes wire bytes. Both absences bite
 * because the row is `additionalProperties: false`: a typebox object is open by default, so an open row would
 * pass an undeclared field through as though it were declared and a leaked path would ride out quietly instead
 * of **refusing the frame** — which is the guarantee this field is undeclared for, and a stronger one than the
 * panel refusing to render it. And `usage` is pi's own `Usage` kept verbatim, cost included, so it is
 * `Type.Unknown()` rather than a row of cost fields nobody computed the units of.
 */
export const FleetRowSchema = Type.Object({
	/** The extension's agent id, which is how the rows are keyed and how the drilldown asks. */
	id: Type.String({ minLength: 1, maxLength: 512 }),
	/** The agent type, `""` until an event names one — the same shape as `description` below. */
	type: Type.String(),
	description: Type.String(),
	status: FleetStatus,
	/** Nesting depth; a top-level agent is 1. */
	depth: Type.Number(),
	/** A nested child's parent; a workflow member carries `workflowId` and not this. */
	parentAgentId: Type.Optional(Type.String()),
	workflowId: Type.Optional(Type.String()),
	model: Type.Optional(Type.String()),
	thinking: Type.Optional(Type.String()),
	/** Only when pi clamped the level the caller asked for. */
	requestedThinking: Type.Optional(Type.String()),
	handle: Type.Optional(Type.String()),
	alias: Type.Optional(Type.String()),
	usage: Type.Optional(Type.Unknown()),
	/** Epoch ms. `startedAt`/`completedAt` are the payload's own when it carries one, else when flypi heard it. */
	startedAt: Type.Optional(Type.Number()),
	completedAt: Type.Optional(Type.Number()),
	durationMs: Type.Optional(Type.Number()),
	toolUses: Type.Optional(Type.Number()),
	result: Type.Optional(Type.String()),
	error: Type.Optional(Type.String()),
	/** When flypi *noticed* the steer: no `:steered` payload in any version carries a time. */
	steeredAt: Type.Optional(Type.Number()),
	isBackground: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });

export type FleetRow = Static<typeof FleetRowSchema>;

/**
 * Whether pi-subagents answers on this conversation at all. `unknown` is the open question and stays on the
 * wire: a session that excludes the extension is indistinguishable from the extension not being installed, so
 * discovery has a timeout and expiry is "not available here" (`$SA/docs/rpc.md:374-376`, plan decision 7). A
 * page has to be able to tell those three apart, which is why the schema keeps all three.
 */
const FleetAvailability = Type.Union([Type.Literal("unknown"), Type.Literal("available"), Type.Literal("unavailable")]);

/** The fleet keyed by agent id — the same key the events used, so a page never re-keys what it already has. */
const FleetAgents = Type.Record(Type.String(), FleetRowSchema);

/**
 * One conversation's fleet: whether the extension answers here, and every agent its events named. It is what
 * the push frame spells out flat and what a snapshot answer carries whole under its own `subagents` field
 * (`SubagentsFrame` below, `SubagentsCommand` above). `src/agent/fleet.ts`'s `SubagentsSnapshot` is the same
 * shape declared a second time, for the same reason as `FleetRowSchema`.
 */
export const SubagentsSnapshot = Type.Object({
	availability: FleetAvailability,
	agents: FleetAgents,
}, { additionalProperties: false });

export type SubagentsSnapshot = Static<typeof SubagentsSnapshot>;

/**
 * One subagent's own transcript, read for the drilldown (T46.6.1).
 *
 * The **second resource addressed to a conversation's row** rather than to the process, and the reason it needs
 * a second one is that a child is not a conversation: `switchSession` refuses a child path on purpose
 * (`src/server/session-registry.ts:331`), so the page cannot open one the way it opens a chat.
 *
 * Two invariants are declared here rather than only observed:
 *
 * - **No path, in either direction.** The command names a conversation and an agent id; the server resolves
 *   that pair to the row's own `sessionFile` and answers with entries. No frame the browser can read carries a
 *   filesystem path field, and every object below is `additionalProperties: false` — typebox leaves an object
 *   open by default, so that is what makes a leaked `sessionFile` a refused frame instead of a passing one (the
 *   same reasoning as `FleetRowSchema`'s `outputFile`).
 * - **The page's own message shape.** `entries` is `RenderedMessage[]`, block for block what `renderMessage()`
 *   (`src/shared/transcript.ts`) produces for the live stream, declared a second time here the way
 *   `FleetRowSchema` re-declares `FleetRow` (nothing is generated between the two). The pairing is pinned in
 *   `tests/server/protocol.test.ts` by two assignments `npm run typecheck` reads, in both directions.
 */

/**
 * One rendered block — `RenderedBlock` (`src/shared/transcript.ts`) on the wire. `args` is a tool call's
 * arguments, arbitrary JSON, so it stays pi's own `unknown` rather than a shape nobody authored; every string
 * inside it has been through `redactSecrets` before it reaches here.
 */
const RenderedBlockSchema = Type.Union([
	Type.Object({ kind: Type.Literal("text"), text: Type.String() }, { additionalProperties: false }),
	Type.Object({ kind: Type.Literal("image"), data: Type.String(), mimeType: Type.String() }, { additionalProperties: false }),
	Type.Object({ kind: Type.Literal("thinking"), text: Type.String() }, { additionalProperties: false }),
	Type.Object({ kind: Type.Literal("tool-call"), id: Type.String(), name: Type.String(), args: Type.Unknown() }, { additionalProperties: false }),
	Type.Object({ kind: Type.Literal("tool-result"), id: Type.String(), name: Type.String(), output: Type.String(), isError: Type.Boolean() }, { additionalProperties: false }),
]);

/** `RenderedUsage`, flattened to the numbers a chat shows. `cost` is a number here, not pi's `cost` object. */
const RenderedUsageSchema = Type.Object(
	{ input: Type.Number(), output: Type.Number(), cacheRead: Type.Number(), cacheWrite: Type.Number(), totalTokens: Type.Number(), cost: Type.Number() },
	{ additionalProperties: false },
);

/** One message of a child's transcript. No `seq`: that belongs to a conversation's event log, and a child's file has none. */
export const SubagentTranscriptEntry = Type.Object(
	{
		role: Type.String(),
		blocks: Type.Array(RenderedBlockSchema),
		/** Absent for the messages that produced no model call — a user turn, a tool result. */
		usage: Type.Optional(RenderedUsageSchema),
	},
	{ additionalProperties: false },
);

/**
 * Why one agent's transcript could not be shown, as a closed union so the page renders each without parsing
 * prose. Exactly three, and the middle one is the **common case rather than an error**: nested and
 * workflow-owned children never persist a session at all (`$SA/src/index.ts:521` is top-level-only), so most
 * rows have nothing to open and the panel says so the way it already says a row cannot be steered.
 */
const SubagentTranscriptReason = Type.Union([
	/** No such id in *that* conversation's fleet. Agent ids do not cross conversations (§Spike), so a row from
	 *  another chat reads as this rather than as a crash or — worse — as that other chat's transcript. */
	Type.Literal("unknown-agent"),
	/** The row exists and has no persisted transcript. */
	Type.Literal("no-transcript"),
	/** A `sessionFile` exists and cannot be opened or parsed — including one outside flypi's own tree. */
	Type.Literal("unreadable"),
]);

/**
 * The answer: the entries, or one of the three reasons. A union rather than one object with optional halves,
 * so an answer cannot carry both and a refusal cannot carry a transcript.
 */
export const SubagentTranscript = Type.Union([
	Type.Object({ ok: Type.Literal(true), agentId: Id, entries: Type.Array(SubagentTranscriptEntry) }, { additionalProperties: false }),
	Type.Object({ ok: Type.Literal(false), agentId: Id, reason: SubagentTranscriptReason }, { additionalProperties: false }),
]);

export type SubagentTranscript = Static<typeof SubagentTranscript>;

/**
 * Ask for one subagent's transcript — read-only, redacted at the exit, and addressed by **conversation plus
 * agent id** and by nothing else.
 *
 * There is deliberately **no path field** on this command, and none on the answer either. The client could not
 * name a path it had been shown even if it tried: `sessionFile` is a field of the fleet **store** and not of the
 * frame (T46.6.1b — `FleetRowSchema` does not declare it, and `wireFleet` removes it from every row before the
 * frame or the snapshot answer is built), so `conversationId` plus `agentId` is the whole address and the server
 * resolves the pair to the row's own file.
 *
 * **`additionalProperties: false` is what makes that a refusal rather than a habit** (T46.6.5). Typebox leaves an
 * object open, so while this schema was open a client that invented `sessionFile` anyway had it parse, ride the
 * dispatcher and arrive on the handler — nothing leaked only because the read ignores it. That shape is exactly
 * what a later "resolve the path from the request" change would reach for, and a client-named path would read any
 * `.jsonl` under `paths.root`, i.e. another conversation's chat. Closed here, there is no accepted frame carrying
 * one for a handler to honor. `sessionFileIn` (`src/server/session-registry.ts`) stays where it is: it guards the
 * commands that do take a client path (`switchSession`, `deleteSession`), and it still refuses every child path.
 * The `agentId` is the same 1..512 string `FleetRowSchema.id` declares, because it is the row's own id.
 */
export const SubagentTranscriptCommand = Type.Object(
	{
		type: Type.Literal("subagentTranscript"),
		conversationId: Id,
		agentId: Id,
		requestId: Type.Optional(RequestId),
	},
	{ additionalProperties: false },
);

/**
 * Why the host refused to control one agent, as a closed union so the page renders each without parsing prose.
 *
 * Four of the five are `$SA` 0.26.2's own refusals, mapped from the sentence it answered with
 * (`src/server/subagent-control.ts` keeps the mapping beside the strings): `owned` is `Agent is owned by
 * another agent or workflow`, `not-found` is `Agent not found`, `not-running` is `Agent is not running`, and
 * `bad-request` is either validation string (`Steer message must be a non-empty string`, `settleTimeoutMs must
 * be a number of milliseconds`). The fifth is flypi's own: **nothing answered**, which is what an conversation
 * without the extension looks like (§Spike row 2: silence, not an error).
 *
 * `no-answer` is deliberately **not** a failure and `not-running` deliberately **not** a success — one says the
 * agent may have stopped anyway, the other that it had already finished. They are different codes because the
 * sentence each needs is different, and the words a page shows are `ui/lib/fleet-view.ts`'s.
 *
 * A refusal the extension authors tomorrow maps to `bad-request`, the one code whose text passes the host's own
 * `message` through: an unmapped sentence is then told as it was said rather than as a wrong specific reason.
 */
const SubagentControlCode = Type.Union([
	Type.Literal("owned"),
	Type.Literal("not-found"),
	Type.Literal("not-running"),
	Type.Literal("bad-request"),
	Type.Literal("no-answer"),
]);

/**
 * What a control did: it was accepted, or the host refused it.
 *
 * `settled` is **not** a success flag. A stop's reply waits for the agent's own tree to quiesce (`$SA`'s
 * `waitForSettled`, 5 s default, 60 s clamp; the spike measured 628 ms for a child that had to unwind), and
 * `settled: false` on a success means the bound passed with something still running — asked, not yet stopped.
 * A steer has nothing to settle, so it answers `false` and is a success all the same (`{"success":true}` with
 * no `data`, `cross-extension-rpc.ts:151-161`).
 *
 * `message` is the refusal as the extension worded it, kept **verbatim** — an operator needs the real reason, and
 * the five sentences differ in what to do next. It can never be a stack: `$SA` answers `error: err?.message`
 * (`cross-extension-rpc.ts:68`), so there is one string here and it is the host's sentence. Like
 * `SubagentTranscript`, both arms are `additionalProperties: false`, so a half outcome (a success with no
 * `settled`, a refusal with no `code`) is a refused frame rather than a page guessing at one.
 */
export const SubagentControl = Type.Union([
	Type.Object({ ok: Type.Literal(true), agentId: Id, settled: Type.Boolean() }, { additionalProperties: false }),
	Type.Object({ ok: Type.Literal(false), agentId: Id, code: SubagentControlCode, message: Type.String() }, { additionalProperties: false }),
]);

export type SubagentControl = Static<typeof SubagentControl>;
/** The five refusal codes, derived from the answer rather than declared a third time. */
export type SubagentControlCode = Extract<SubagentControl, { ok: false }>["code"];

/**
 * Stop one subagent, and steer it with one message. **Commands, not reads** — they mutate an agent that is
 * running — and answered with one `subagentControl` frame either way.
 *
 * The address is the same pair the drilldown read uses, and the same rule applies to both: agent ids do not
 * cross conversations (§Spike: conversation B answers A's id with `Agent not found`), so `conversationId` is
 * routing and must be the row's own, never the conversation the page happens to be looking at. There is no path
 * field on either command and none is read: the pair is the whole address, and `sessionFile` is store-only since
 * T46.6.1b.
 *
 * A steer's `message` is bounded but **not** required to be non-blank. `$SA` is the one that decides what counts
 * as empty (`Steer message must be a non-empty string`), and a page that refused a whitespace message locally
 * would be substituting its own guess for the host's answer. The panel disables Send while the box is empty
 * anyway; what reaches here is answered by the host.
 *
 * Neither carries `settleTimeoutMs`: flypi lets the extension use its own default and sizes its own wait above
 * it (`src/server/subagent-control.ts`), so there is no value here for a client to get wrong.
 *
 * Both are `additionalProperties: false` for the same reason the read above is (T46.6.5): a control mutates a
 * running agent, and an open object would let a frame carry fields these commands never declared — including a
 * path, which is only ever resolved from the store.
 */
export const SubagentStopCommand = Type.Object(
	{
		type: Type.Literal("subagentStop"),
		conversationId: Id,
		agentId: Id,
		requestId: Type.Optional(RequestId),
	},
	{ additionalProperties: false },
);

export const SubagentSteerCommand = Type.Object(
	{
		type: Type.Literal("subagentSteer"),
		conversationId: Id,
		agentId: Id,
		/** One line, going to a running agent's context — the same bound a memory body carries. */
		message: Type.String({ minLength: 1, maxLength: 8_000 }),
		requestId: Type.Optional(RequestId),
	},
	{ additionalProperties: false },
);

/**
 * Which pi answers, what is on disk to move to, and what the daemon's daily registry answer said (Phase 8.4,
 * docs/pi-upgrades.md). `latest`/`next` are absent until the daemon has asked — the request itself reaches no
 * network, the same rule `packages` follows.
 */
export const PiVersions = Type.Object({
	/** The version this process loaded. */
	running: Type.String(),
	pinned: Type.Boolean(),
	/** What the tree flypi was installed with holds, when that is not what is running. */
	bundled: Type.Optional(Type.String()),
	/** The pi versions with a tree on disk — what "switch back" can offer. */
	trees: Type.Array(Type.String()),
	next: Type.Optional(Type.String()),
	latest: Type.Optional(Type.String()),
	checkedAt: Type.Optional(Type.String()),
});

export type PiVersions = Static<typeof PiVersions>;

/** Ask what pi this flypi runs and what it could move to. Reaches no network. */
export const PiVersionsCommand = Type.Object({
	type: Type.Literal("piVersions"),
	requestId: Type.Optional(RequestId),
});

/**
 * Ask the registry for pi now instead of on the daemon's daily rhythm. The reply is a fresh `piVersions`, so
 * the page needs no new frame; nothing moves by itself either way.
 */
export const PiCheckCommand = Type.Object({
	type: Type.Literal("piCheck"),
	requestId: Type.Optional(RequestId),
});

/**
 * Move to a published pi version. The daemon flips the pointer and hands the restart to the CLI — the same
 * path `installUpdate` takes — and the ack goes out before the restart closes this socket. The switch is
 * provisional: if the new process does not answer reporting that version, the pointer goes back on its own
 * (docs/risks.md risk 13), so the page comes back and says which version it is on.
 */
export const UsePiCommand = Type.Object({
	type: Type.Literal("usePi"),
	version: Type.String({ minLength: 1 }),
	requestId: Type.Optional(RequestId),
});

/** The same call with an older version — only offered for the trees still on disk. */
export const RollbackPiCommand = Type.Object({
	type: Type.Literal("rollbackPi"),
	version: Type.String({ minLength: 1 }),
	requestId: Type.Optional(RequestId),
});

/** What kind of secret a row claims to be — the same list the vault's schema allows (src/secrets/crypto.ts). */
export const SecretKind = Type.Union([
	Type.Literal("password"),
	Type.Literal("ssh_private_key"),
	Type.Literal("ssh_public_key"),
	Type.Literal("yaml"),
	Type.Literal("generic"),
]);

/**
 * The vault (docs/secrets.md Phase 5.5). Asked for when the Secrets tab is opened, like the config files are:
 * nothing here is polled, and a snapshot never carries a value — only masks, counters and key state. The
 * plaintext comes from `revealSecret`, one name at a time, and the page forgets it again after a few seconds.
 */
export const SecretsCommand = Type.Object({
	type: Type.Literal("secrets"),
	requestId: Type.Optional(RequestId),
});

/**
 * Install the update the daemon has already downloaded, now rather than at the idle moment
 * (docs/architecture.md Phase 7). The install replaces the files the daemon runs from, so it restarts and
 * this socket drops with it — the page re-reads its token and reconnects (ui/lib/client.ts). A process that
 * does not manage its own updates (a checkout, a headless server, nothing downloaded) answers an error frame.
 */
export const InstallUpdateCommand = Type.Object({
	type: Type.Literal("installUpdate"),
	requestId: Type.Optional(RequestId),
});
/**
 * One edit to one secret. `value` means put (or rotate, when the name is already there); `remove` is a
 * tombstone; `restore` is the undo that tombstone makes possible without the page ever holding the value.
 */
export const SecretEdit = Type.Object({
	name: Type.String({ minLength: 1, maxLength: 120 }),
	kind: Type.Optional(SecretKind),
	value: Type.Optional(Type.String({ maxLength: 65_536 })),
	/** Non-secret by convention (host, username, the path of an SSH key). Omitted means "leave what is stored". */
	meta: Type.Optional(Type.Record(Type.String(), Type.String())),
	remove: Type.Optional(Type.Boolean()),
	restore: Type.Optional(Type.Boolean()),
});

export const SaveSecretsCommand = Type.Object({
	type: Type.Literal("saveSecrets"),
	secrets: Type.Array(SecretEdit, { maxItems: 20 }),
	requestId: Type.Optional(RequestId),
});

/** Ask for one value, once. This is the only frame in the protocol that carries a secret in plaintext. */
export const RevealSecretCommand = Type.Object({
	type: Type.Literal("revealSecret"),
	name: Type.String({ minLength: 1, maxLength: 120 }),
	requestId: Type.Optional(RequestId),
});

/**
 * The memory browser (docs/memory.md Phase 6). Asked when the Memory view opens, like the vault is: nothing
 * here is polled. The snapshot is the store as it stands — every row in every status (so a superseded chain
 * and a tombstone are both visible), the turns that say what recall was shown and what an answer cited, the
 * wiki as it was last rendered, and the hit-rate numbers.
 *
 * It is a **read of the store**, not a search: the browser filters what it was given, so a row that a search
 * would rank last is still listed. And it is answered only by the process that owns the memory database —
 * `flypi start` writes it, the dev server reads it, and a process with neither says so in an error frame
 * rather than showing an empty store.
 */
export const MemoryCommand = Type.Object({
	type: Type.Literal("memory"),
	requestId: Type.Optional(RequestId),
});

/** One change to one memory. Editing is the browser's, and it is the only place a memory is edited at all —
 *  no automatic pass edits a body, and nothing here can set provenance. */
export const MemoryEdit = Type.Object({
	id: Type.Integer({ minimum: 1 }),
	body: Type.Optional(Type.String({ minLength: 1, maxLength: 8000 })),
	kind: Type.Optional(Type.String({ minLength: 1, maxLength: 60 })),
	tags: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 60 }), { maxItems: 20 })),
	/** A tombstone, never a removal: `status='deleted'` takes a user action and stays undoable. */
	remove: Type.Optional(Type.Boolean()),
	/** Reverse one audited change — the undo for anything a sweep did, and for a delete. */
	undoAudit: Type.Optional(Type.Integer({ minimum: 1 })),
});

export const SaveMemoryCommand = Type.Object({
	type: Type.Literal("saveMemory"),
	memories: Type.Array(MemoryEdit, { maxItems: 20 }),
	requestId: Type.Optional(RequestId),
});

/** One audited change to a memory, oldest first. `preImage` is the stored JSON text, shown rather than
 *  re-rendered: it is what the row looked like before, and the page has no business guessing at columns. */
export const MemoryAuditRow = Type.Object({
	id: Type.Integer(),
	action: Type.String(),
	actor: Type.String(),
	reason: Type.String(),
	createdAt: Type.String(),
	preImage: Type.String(),
});

export const MemoryEntryRow = Type.Object({
	id: Type.Integer(),
	kind: Type.String(),
	body: Type.String(),
	tags: Type.Array(Type.String()),
	status: Type.Union([Type.Literal("active"), Type.Literal("superseded"), Type.Literal("deleted")]),
	/** Authority, set by code at write time and never by the body: the browser shows it because a reader
	 *  cannot use authority it cannot see. */
	originClass: Type.Union([Type.Literal("owner"), Type.Literal("agent"), Type.Literal("untrusted"), Type.Literal("system")]),
	sessionKind: Type.String(),
	strength: Type.Number(),
	useCount: Type.Integer(),
	citedCount: Type.Integer(),
	createdAt: Type.String(),
	lastVerifiedAt: Type.Union([Type.String(), Type.Null()]),
	/** The supersede chain, in both directions, so a merged row can be traced to what replaced it. */
	supersedes: Type.Union([Type.Integer(), Type.Null()]),
	supersededBy: Type.Union([Type.Integer(), Type.Null()]),
	mergedFrom: Type.Array(Type.Integer()),
	history: Type.Array(MemoryAuditRow),
});

/**
 * One recorded turn: the question, which rows recall fetched for it, which ones the answer cited, and what
 * the fetched rows would have cost in prompt tokens. That last number is what makes "why was this injected"
 * answerable in cost rather than in feelings, and it is an estimate (`estimateTokens`) because the store
 * keeps text, not a tokenizer.
 */
export const MemoryTurnRow = Type.Object({
	id: Type.Integer(),
	conversationId: Type.String(),
	createdAt: Type.String(),
	userText: Type.String(),
	retrieved: Type.Array(Type.Integer()),
	cited: Type.Array(Type.Integer()),
	injectedTokens: Type.Integer(),
});

export const WikiSectionRow = Type.Object({
	heading: Type.String(),
	body: Type.String(),
	claimIds: Type.Array(Type.Integer()),
});

export const WikiPageRow = Type.Object({
	slug: Type.String(),
	title: Type.String(),
	topicKey: Type.String(),
	body: Type.String(),
	claimIds: Type.Array(Type.Integer()),
	/** Null while the prose is the template's rather than a model's (src/memory/wiki.ts). */
	model: Type.Union([Type.String(), Type.Null()]),
	generatedAt: Type.String(),
	sections: Type.Array(WikiSectionRow),
});

export const MemoryStats = Type.Object({
	turns: Type.Integer(),
	turnsShownMemories: Type.Integer(),
	turnsCiting: Type.Integer(),
	memoriesRetrieved: Type.Integer(),
	memoriesCited: Type.Integer(),
	rate: Type.Number(),
	/** The embedding index: how many active rows have a vector, and how many of them are from another model. */
	indexRows: Type.Integer(),
	indexStale: Type.Integer(),
	embedModel: Type.Union([Type.String(), Type.Null()]),
});

export const MemorySnapshot = Type.Object({
	memories: Type.Array(MemoryEntryRow),
	turns: Type.Array(MemoryTurnRow),
	wiki: Type.Array(WikiPageRow),
	stats: MemoryStats,
});

export const ClientCommandSchema = Type.Union([
	PromptCommand,
	AbortCommand,
	NewSessionCommand,
	SwitchSessionCommand,
	ForkCommand,
	SetModelCommand,
	SetThinkingLevelCommand,
	ResumeCommand,
	UnsubscribeCommand,
	ExtensionReplyCommand,
	ListSessionsCommand,
	RenameSessionCommand,
	DeleteSessionCommand,
	DebugCommand,
	SchedulerCommand,
	GetConfigCommand,
	SaveConfigCommand,
	McpStatusCommand,
	McpSignInCommand,
	McpRedirectCommand,
	PackagesCommand,
	SavePackagesCommand,
	SubagentAgentsCommand,
	ImportSubagentAgentsCommand,
	SubagentsCommand,
	SubagentTranscriptCommand,
	SubagentStopCommand,
	SubagentSteerCommand,
	PiVersionsCommand,
	PiCheckCommand,
	UsePiCommand,
	RollbackPiCommand,
	SecretsCommand,
	SaveSecretsCommand,
	RevealSecretCommand,
	MemoryCommand,
	SaveMemoryCommand,
	InstallUpdateCommand,
]);
export type ClientCommand = Static<typeof ClientCommandSchema>;

/** A pi session event, passed through verbatim. Only the discriminator is checked here. */
export const SessionEventFrameBody = Type.Object({ type: Type.String() }, { additionalProperties: true });

/** Which pi answers (docs/pi-upgrades.md Phase 8.1): the version loaded, and what chose it. */
export const PiInfoFrame = Type.Object({
	version: Type.String(),
	pinned: Type.Boolean(),
	/** What the tree flypi was installed with holds, when that is not what is running. */
	bundled: Type.Optional(Type.String()),
});

export const HelloFrame = Type.Object({
	type: Type.Literal("hello"),
	protocolVersion: Type.Integer(),
	serverVersion: Type.String(),
	/**
	 * The server's clock at handshake, in epoch ms. Event frames are stamped with that same clock, so a
	 * page on another machine can measure a streaming response against it instead of against a skewed
	 * local clock. Optional: a server that does not send it is assumed to share this one's clock.
	 */
	now: Type.Optional(Type.Integer()),
	/** Optional so an older server still parses; every flypi server from here on sends it. */
	pi: Type.Optional(PiInfoFrame),
});

export const EventFrame = Type.Object({
	type: Type.Literal("event"),
	conversationId: Id,
	seq: Type.Integer({ minimum: 1 }),
	/**
	 * When the **backend** first saw this event, in epoch milliseconds. It rides on replays too, so the
	 * same event carries the same clock whenever it arrives — which is what lets a client that attaches
	 * late (a reconnect, or opening a session it was not holding) measure the response's real window
	 * instead of the burst the replay arrived in. Optional: a client without it falls back to arrival.
	 */
	at: Type.Optional(Type.Integer({ minimum: 0 })),
	event: SessionEventFrameBody,
	/**
	 * True when this frame is history the page never saw — a refresh or reconnect resuming from a cursor — rather
	 * than a turn that just happened, so the page does not announce it as one. That also drops the late notices
	 * this used to produce: a settle reached only as replay (the socket was down, or the page had let that chat
	 * go) no longer notifies. Optional, so an older client is unaffected.
	 */
	replay: Type.Optional(Type.Boolean()),
});

/** A row in the sidebar. `firstMessage` is pi's own excerpt, so flypi stores nothing extra. */
export const SessionSummary = Type.Object({
	path: Id,
	name: Type.Optional(Type.String()),
	modified: Type.String(),
	messageCount: Type.Integer(),
	firstMessage: Type.String(),
	/**
	 * Is a turn running in this session right now, in this process? The sidebar needs it as its own fact:
	 * sessions keep running with nobody looking, so the only place a background turn is visible before it
	 * lands is this flag — and it says nothing about a turn a previous process was cut short on.
	 */
	running: Type.Optional(Type.Boolean()),
});

/**
 * pi's own context estimate for the session (`AgentSession.getContextUsage()`): what the next request
 * would carry, against the model's window. `tokens`/`percent` are null when pi cannot know yet — right
 * after a compaction, before the next LLM response.
 */
export const ContextUsage = Type.Object({
	tokens: Type.Union([Type.Number(), Type.Null()]),
	contextWindow: Type.Number(),
	percent: Type.Union([Type.Number(), Type.Null()]),
});

export const ModelEntry = Type.Object({
	provider: Id,
	modelId: Type.String(),
	/**
	 * pi's own capability list (`["text"]`, `["text", "image"]`, …), passed through rather than translated:
	 * it is the field pi-ai itself uses to decide whether an image reaches the provider, so it is the only
	 * honest way to say "this model cannot see what you pasted". Empty means the model declares nothing.
	 */
	input: Type.Array(Type.String()),
});

/**
 * One slash command the session answers to, as the chat's `/` list shows it. `name` is what has to be
 * typed: pi's own invocation name, so a command whose name collides with a built-in one arrives as
 * `name:2` rather than being unreachable.
 */
export const CommandRow = Type.Object({
	name: Type.String({ minLength: 1 }),
	description: Type.String(),
	source: Type.Union([Type.Literal("extension"), Type.Literal("prompt")]),
});

export const DebugInfo = Type.Object({
	systemPrompt: Type.String(),
	activeTools: Type.Array(Type.String()),
	/** Every slash command this conversation has: extensions first, then prompt templates. */
	commands: Type.Array(CommandRow),
	models: Type.Array(ModelEntry),
	model: Type.Optional(ModelEntry),
	thinkingLevel: Type.String(),
	sessionName: Type.Optional(Type.String()),
	/**
	 * The `<relevant_memories>` block the last turn actually injected, or null when none was — the
	 * provenance for automatic recall (docs/memory.md Phase 4). It is not what a recall *would* return
	 * now, and it is cleared when a new turn starts. The block is never in the session file or an export,
	 * so this snapshot is the only place it is visible.
	 */
	memoryBlock: Type.Optional(Type.Union([Type.String(), Type.Null()])),
	/** The chat's context gauge. Absent only when the session has no usable model window. */
	context: Type.Optional(ContextUsage),
});

/**
 * One row of a config file, as the panel shows it. Names are plain strings here: a file the user edited
 * by hand may hold something the panel did not write, and showing it beats refusing the whole snapshot.
 */
export const EndpointRow = Type.Object({
	name: Type.String({ minLength: 1 }),
	baseUrl: Type.String(),
	api: Type.String(),
	apiKey: Type.String(),
	models: Type.Array(Type.String()),
});

export const McpRow = Type.Object({
	name: Type.String({ minLength: 1 }),
	url: Type.String(),
	command: Type.String(),
	args: Type.Array(Type.String()),
	authorization: Type.String(),
	env: Type.Record(Type.String(), Type.String()),
	cwd: Type.String(),
	description: Type.String(),
	exposure: McpExposure,
	toolExposure: Type.Record(Type.String(), McpExposure),
	oauth: Type.Object({ clientId: Type.String(), clientSecret: Type.String(), callbackUrl: Type.String(), scope: Type.String() }),
	enabled: Type.Boolean(),
});

export const ConfigSnapshot = Type.Object({
	endpoints: Type.Array(EndpointRow),
	mcpServers: Type.Array(McpRow),
	/** What a new conversation would start on; empty strings when settings.json does not say. */
	defaults: DefaultsRow,
	/** `models.json` and `settings.json` as their exact bytes, for the raw editor. */
	files: Type.Array(ConfigFileRow),
	/** A config file that will not parse — the panel says so instead of listing an empty config. */
	errors: Type.Array(Type.String()),
});

/**
 * One server as the status panel shows it. `tools` is what the server announced when it answered — the two
 * flags are its own annotations (`destructiveHint`, `openWorldHint`), never flypi's guess, and a tool that
 * announced nothing reads as `false`/`false`. This is what a user reads to decide which names belong on
 * `permissions.askBeforeUse` (src/agent/permission-gate.ts), because that gate only ever sees a tool name.
 */
export const McpToolRow = Type.Object({
	name: Type.String({ minLength: 1 }),
	destructive: Type.Boolean(),
	openWorld: Type.Boolean(),
});

export const McpStatusRow = Type.Object({
	name: Type.String({ minLength: 1 }),
	/** "not answering" is a state of its own: a server that hangs is not the same as one that refused. */
	state: Type.Union([Type.Literal("connected"), Type.Literal("disabled"), Type.Literal("failed"), Type.Literal("needs-auth")]),
	transport: Type.Union([Type.Literal("http"), Type.Literal("stdio")]),
	/** The server's own words, for `failed` and `needs-auth`. */
	error: Type.Optional(Type.String()),
	tools: Type.Array(McpToolRow),
});

export const McpStatusSnapshot = Type.Object({
	servers: Type.Array(McpStatusRow),
	/** The tail of what pi's MCP extension logged for the connections a session really made. Empty when nothing was logged. */
	log: Type.String(),
});

/**
 * One secret as the vault reports it. There is no value field, by construction: the mask is what a list, a
 * debug frame and this page are allowed to hold. `fingerprint` is a hash, so it identifies a value without
 * showing it — which is how a user tells two rows with the same mask apart.
 */
export const SecretRow = Type.Object({
	id: Type.Integer(),
	name: Type.String(),
	kind: SecretKind,
	mask: Type.String(),
	meta: Type.Record(Type.String(), Type.String()),
	status: Type.Union([Type.Literal("active"), Type.Literal("deleted")]),
	createdAt: Type.String(),
	updatedAt: Type.Optional(Type.String()),
	lastUsedAt: Type.Optional(Type.String()),
	useCount: Type.Integer(),
	keyVersion: Type.Integer(),
	fingerprint: Type.String(),
});

/**
 * A config entry that points at a vault name (`!flypi secret print NAME`). This is the "used by" half: a
 * secret cannot be deleted safely without knowing which auth.json or mcp.json entry would stop working, and
 * the vault itself cannot know — the files are the only place that relationship is written down.
 */
export const SecretReferenceRow = Type.Object({
	file: Type.String(),
	path: Type.String(),
	name: Type.String(),
});

export const KeyState = Type.Object({
	provider: Type.String(),
	currentVersion: Type.Integer(),
	rows: Type.Integer(),
	/** Rows still sealed under an older key: the drift the status panel surfaces (docs/secrets.md). */
	stale: Type.Integer(),
	reencryptQueued: Type.Boolean(),
});

export const SecretsSnapshot = Type.Object({
	secrets: Type.Array(SecretRow),
	references: Type.Array(SecretReferenceRow),
	key: KeyState,
	/** A secret too short to redact from a memory or a transcript (src/secrets/redact.ts). Shown, not hidden. */
	tooShortToRedact: Type.Array(Type.String()),
	/** A vault this process could not open, in the panel's words rather than an empty list. */
	error: Type.Optional(Type.String()),
});

/** One revealed value. Transient on both sides: the page drops it after a few seconds. */
export const RevealedSecret = Type.Object({
	name: Type.String(),
	value: Type.String(),
});

/**
 * One row of the daemon's job queue, and one recorded attempt. `detail` is what the job reported —
 * for `memory.reembed`, which ids it re-embedded — and the reason it failed when it failed.
 */
export const JobRow = Type.Object({
	kind: Type.String(),
	nextRunAt: Type.String(),
	running: Type.Boolean(),
});

export const JobRunRow = Type.Object({
	kind: Type.String(),
	status: Type.Union([Type.Literal("running"), Type.Literal("ok"), Type.Literal("failed")]),
	startedAt: Type.String(),
	finishedAt: Type.Optional(Type.String()),
	detail: Type.Optional(Type.String()),
});

export const SchedulerSnapshot = Type.Object({
	jobs: Type.Array(JobRow),
	jobRuns: Type.Array(JobRunRow),
});

/**
 * A turn the daemon found half-finished when it started (its row was still `running`). The chat says
 * so when it opens that session rather than letting the missing answer look like a bug (Phase 4.5).
 */
export const InterruptedRun = Type.Object({
	at: Type.String(),
});

export const ResultFrame = Type.Object({
	type: Type.Literal("result"),
	requestId: RequestId,
	conversationId: Type.Optional(Id),
	sessionPath: Type.Optional(Id),
	sessions: Type.Optional(Type.Array(SessionSummary)),
	debug: Type.Optional(DebugInfo),
	mcpStatus: Type.Optional(McpStatusSnapshot),
	config: Type.Optional(ConfigSnapshot),
	packages: Type.Optional(PackagesSnapshot),
	subagentAgents: Type.Optional(SubagentAgentsSnapshot),
	subagents: Type.Optional(SubagentsSnapshot),
	subagentTranscript: Type.Optional(SubagentTranscript),
	/** The answer to a control: what the host did, or the reason it gave for not doing it. */
	subagentControl: Type.Optional(SubagentControl),
	pi: Type.Optional(PiVersions),
	scheduler: Type.Optional(SchedulerSnapshot),
	secrets: Type.Optional(SecretsSnapshot),
	revealed: Type.Optional(RevealedSecret),
	memory: Type.Optional(MemorySnapshot),
	interrupted: Type.Optional(InterruptedRun),
});

/**
 * The URL a sign-in needs opened (src/agent/mcp-signin.ts). Pushed while the `mcpSignIn` request is still
 * open, and the only frame of its kind: it belongs to a sign-in the page started, not to a request it is
 * waiting on. The page shows it as a link and a paste box.
 */
export const McpAuthFrame = Type.Object({
	type: Type.Literal("mcpAuth"),
	name: ConfigName,
	url: Type.String({ minLength: 1, maxLength: 4096 }),
});

/**
 * An extension spoke to the user (`src/server/extension-ui.ts`). `notify` needs no answer; `select`,
 * `confirm` and `input` carry a `dialogId` the page answers with an `extensionReply` command, and the
 * extension's handler waits for it. Nothing else on pi's extension UI surface has a browser equivalent,
 * so those calls stay no-ops.
 */
export const ExtensionUiFrame = Type.Object({
	type: Type.Literal("extensionUi"),
	conversationId: Id,
	kind: Type.Union([
		Type.Literal("notify"),
		Type.Literal("select"),
		Type.Literal("confirm"),
		Type.Literal("input"),
	]),
	message: Type.String(),
	title: Type.Optional(Type.String()),
	/** The choices for a `select`. */
	options: Type.Optional(Type.Array(Type.String())),
	level: Type.Optional(Type.Union([Type.Literal("info"), Type.Literal("warning"), Type.Literal("error")])),
	dialogId: Type.Optional(Id),
});

/**
 * The conversation's fleet changed, so every page following it re-renders (`src/agent/fleet.ts`,
 * `.scratch/plans/t46-4-plan.md` decisions 8 and 11).
 *
 * `ExtensionUiFrame`'s sibling on the unseq'd channel: this is not a pi event, so it has no `seq` to dedupe
 * against, nothing in the `EventLog` and nothing to replay — a page that was not attached re-snapshots
 * (`src/server/index.ts:239-240`). `additionalProperties: false` is what keeps it seqless rather than merely
 * seqless today: typebox leaves an object open by default, so a `seq` would otherwise ride in unnoticed onto
 * a channel that cannot answer for one. The tests hold the assertion that refuses a frame carrying one.
 *
 * The fields are the snapshot's two, flat — the same object a snapshot answer puts under its `subagents`
 * field, which is how a page reconciles a late frame with the snapshot it took on attach. Told apart from
 * that answer by `type`: `"subagents"` here, `"result"` there (plan risk R11; `tests/server/protocol.test.ts`
 * pins it in a test named for it).
 *
 * The sender coalesces: at most one frame per 250 ms, and none at all when the event changed nothing, because
 * `subagents:usage` arrives once per assistant message per agent.
 *
 * The row's three free-text fields (`description`, `result`, `error`) arrive redacted against this process's
 * vault — `src/agent/fleet.ts`'s `snapshot()` is where, which is why the frame and the snapshot answer cannot
 * disagree about it, and why a value in an id, a `type` or a model slug does not arrive redacted.
 */
export const SubagentsFrame = Type.Object({
	type: Type.Literal("subagents"),
	conversationId: Id,
	availability: FleetAvailability,
	agents: FleetAgents,
}, { additionalProperties: false });

export const ErrorFrame = Type.Object({
	type: Type.Literal("error"),
	message: Type.String(),
	/** Stable reason for clients: `replay_gap` means some events were already evicted. */
	code: Type.Optional(Type.String()),
	conversationId: Type.Optional(Id),
	requestId: Type.Optional(RequestId),
});

export const ServerFrameSchema = Type.Union([HelloFrame, EventFrame, ResultFrame, McpAuthFrame, ExtensionUiFrame, SubagentsFrame, ErrorFrame]);
export type HelloFrame = Static<typeof HelloFrame>;
export type EventFrame = Static<typeof EventFrame>;
export type ResultFrame = Static<typeof ResultFrame>;
export type ErrorFrame = Static<typeof ErrorFrame>;
export type McpAuthFrame = Static<typeof McpAuthFrame>;
export type ExtensionUiFrame = Static<typeof ExtensionUiFrame>;
export type SubagentsFrame = Static<typeof SubagentsFrame>;
export type CommandRow = Static<typeof CommandRow>;
export type ServerFrame = Static<typeof ServerFrameSchema>;
export type SessionSummary = Static<typeof SessionSummary>;
export type DebugInfo = Static<typeof DebugInfo>;
export type ConfigSnapshot = Static<typeof ConfigSnapshot>;
export type SchedulerSnapshot = Static<typeof SchedulerSnapshot>;
export type JobRow = Static<typeof JobRow>;
export type JobRunRow = Static<typeof JobRunRow>;
export type InterruptedRun = Static<typeof InterruptedRun>;
export type DefaultsEdit = Static<typeof DefaultsEdit>;
export type DefaultsRow = Static<typeof DefaultsRow>;
export type ConfigFileRow = Static<typeof ConfigFileRow>;
export type ConfigFileEdit = Static<typeof ConfigFileEdit>;
export type EndpointRow = Static<typeof EndpointRow>;
export type McpRow = Static<typeof McpRow>;
export type McpStatusRow = Static<typeof McpStatusRow>;
export type McpToolRow = Static<typeof McpToolRow>;
export type McpStatusSnapshot = Static<typeof McpStatusSnapshot>;
export type EndpointEdit = Static<typeof EndpointEdit>;
export type McpEdit = Static<typeof McpEdit>;
export type McpExposure = Static<typeof McpExposure>;
export type McpOAuth = Static<typeof OAuthFields>;
export type PackageRow = Static<typeof PackageRow>;
export type PackagesSnapshot = Static<typeof PackagesSnapshot>;
export type SubagentAgentsRow = Static<typeof SubagentAgentsRow>;
export type SubagentAgentsSnapshot = Static<typeof SubagentAgentsSnapshot>;
export type SecretKind = Static<typeof SecretKind>;
export type SecretRow = Static<typeof SecretRow>;
export type SecretReferenceRow = Static<typeof SecretReferenceRow>;
export type SecretsSnapshot = Static<typeof SecretsSnapshot>;
export type RevealedSecret = Static<typeof RevealedSecret>;
export type KeyState = Static<typeof KeyState>;
export type SecretEdit = Static<typeof SecretEdit>;
export type MemoryEdit = Static<typeof MemoryEdit>;
export type MemoryEntryRow = Static<typeof MemoryEntryRow>;
export type MemoryAuditRow = Static<typeof MemoryAuditRow>;
export type MemoryTurnRow = Static<typeof MemoryTurnRow>;
export type MemoryStats = Static<typeof MemoryStats>;
export type MemorySnapshot = Static<typeof MemorySnapshot>;
export type WikiPageRow = Static<typeof WikiPageRow>;
export type WikiSectionRow = Static<typeof WikiSectionRow>;
export type ModelEntry = Static<typeof ModelEntry>;
export type ContextUsage = Static<typeof ContextUsage>;

/**
 * Parse a client frame. Never throws: a bad frame is an error message, not a stack trace.
 * `schema` is the closed union by default; a server hosting a test's extra resource commands passes
 * a union over it (src/server/index.ts `clientCommandSchema`), which is how the resource dispatcher's
 * seam is driven without a protocol version bump.
 */
export function parseClientCommand(raw: string, schema: TSchema = ClientCommandSchema): { ok: true; command: ClientCommand } | { ok: false; message: string } {
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch (error) {
		return { ok: false, message: `not JSON: ${(error as Error).message}` };
	}
	if (Check(schema, value)) return { ok: true, command: value as ClientCommand };
	return { ok: false, message: `not a flypi command: ${describe(schema, value)}` };
}

export function encodeFrame(frame: ServerFrame): string {
	return JSON.stringify(frame);
}

/** Validate a frame before sending it. Used by the tests; a malformed frame is our bug. */
export function checkServerFrame(frame: unknown): { ok: true } | { ok: false; message: string } {
	if (Check(ServerFrameSchema, frame)) return { ok: true };
	return { ok: false, message: describe(ServerFrameSchema, frame) };
}

// `Errors` reports a reason for every `Check` failure, so the joined list is never empty.
function describe(schema: unknown, value: unknown): string {
	return Errors(schema as never, value)
		.slice(0, 3)
		.map((error) => `${error.instancePath} ${error.keyword}`)
		.join("; ");
}
