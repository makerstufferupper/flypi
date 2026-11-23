import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Static } from "typebox";
import { type FleetRow, reduceFleet } from "../../src/agent/fleet.ts";
import {
	checkServerFrame,
	encodeFrame,
	FleetRowSchema,
	parseClientCommand,
	PROTOCOL_VERSION,
	SubagentStopCommand,
	SubagentSteerCommand,
	SubagentTranscriptEntry,
	SubagentsFrame,
	SubagentsSnapshot,
	type ClientCommand,
	type EventFrame,
	type SubagentTranscript,
} from "../../src/server/protocol.ts";
import { MAX_ATTACHMENTS, MAX_ATTACHMENT_BYTES } from "../../src/shared/attachments.ts";
import { renderMessage, type FlypiMessage, type RenderedMessage } from "../../src/shared/transcript.ts";

const commands: ClientCommand[] = [
	{ type: "prompt", conversationId: "c1", text: "hello" },
	{ type: "prompt", conversationId: "c1", text: "steer me", mode: "steer" },
	{ type: "prompt", conversationId: "c1", text: "later", mode: "followUp", requestId: "r2" },
	// A pasted image with no text at all is a prompt: the attachment is the question.
	{ type: "prompt", conversationId: "c1", text: "", attachments: [{ name: "shot.png", mimeType: "image/png", data: "aGVsbG8=" }] },
	{ type: "prompt", conversationId: "c1", text: "read this", attachments: [{ name: "report.pdf", mimeType: "application/pdf", data: "aGVsbG8=" }], mode: "steer" },
	{ type: "abort", conversationId: "c1", requestId: "r3" },
	{ type: "newSession", requestId: "r4" },
	{ type: "newSession", cwd: "/tmp/somewhere" },
	{ type: "switchSession", sessionPath: "/x/.flypi/sessions/a.jsonl" },
	{ type: "fork", conversationId: "c1", messageSeq: 4 },
	{ type: "setModel", conversationId: "c1", provider: "lmstudio", modelId: "qwen3" },
	{ type: "setThinkingLevel", conversationId: "c1", level: "high" },
	{ type: "resume", conversationId: "c1", afterSeq: 12 },
	// Letting go of one conversation's stream while others stay attached: the frame is conversation-scoped, so
	// a page with several open chats can stop following an idle one without touching the rest.
	{ type: "unsubscribe", conversationId: "c1" },
	{ type: "listSessions", requestId: "r11" },
	{ type: "renameSession", conversationId: "c1", name: "afternoon session" },
	{ type: "deleteSession", sessionPath: "/x/.flypi/sessions/a.jsonl", requestId: "r13" },
	{ type: "debug", conversationId: "c1", requestId: "r12" },
	// The settings view asks the servers what they are doing. No conversation is involved, and there is
	// nothing to name: what is asked for is whatever `mcp.json` holds right now.
	{ type: "mcpStatus", requestId: "r16" },
	// The settings panel: read the agent dir's config files, and edit them one entry at a time.
	{ type: "getConfig", requestId: "r14" },
	{
		type: "saveConfig",
		endpoints: [{ name: "chatgml", baseUrl: "https://chatgml.dev/v1", api: "openai-completions", apiKey: "$chatgml_API_KEY", models: ["gpt-4o-mini"] }],
		mcpServers: [
			{ name: "flypi-memory", url: "http://127.0.0.1:8790/mcp", authorization: "Bearer ${FLYPI_MEMORY_TOKEN}", exposure: "direct", description: "memory store", toolExposure: { memory_cite: "hidden", "read_*": "direct" }, oauth: { clientId: "cid", clientSecret: "${OAUTH_SECRET}" } },
			{ name: "fs", command: "npx", args: ["-y", "server-fs", "."], env: { KEEP: "1" }, cwd: "/srv/docs" },
			{ name: "old-one", remove: true },
		],
		// Which endpoint a new conversation starts on: both halves, because one endpoint can define several
		// models (src/agent/runtime.ts reads `defaultProvider` and `defaultModel`).
		defaults: { provider: "chatgml", model: "gpt-4o-mini" },
		requestId: "r15",
	},
	// The Secrets tab (docs/secrets.md Phase 5.5): the list never carries a value; only a reveal does.
	{ type: "secrets", requestId: "r17" },
	{
		type: "saveSecrets",
		secrets: [
			{ name: "github_token", kind: "password", value: "ghp_x" },
			{ name: "old_key", kind: "yaml", value: "sk-new-value" },
			{ name: "gone", remove: true },
			{ name: "mistake", restore: true },
		],
		requestId: "r18",
	},
	{ type: "revealSecret", name: "github_token", requestId: "r19" },
	// The MCP sign-in (docs/architecture.md Phase 5, risk 5): the request stays open while the browser is
	// opened, and the redirect comes back as a paste — an empty one cancels.
	{ type: "mcpSignIn", name: "sentry", requestId: "r20" },
	{ type: "mcpRedirect", name: "sentry", url: "http://127.0.0.1:4123/callback?code=x&state=y" },
	{ type: "mcpRedirect", name: "sentry", url: "", requestId: "r21" },
	// The agent types the subagent extension can spawn, and the one import that fills flypi's dir from
	// `~/.pi/agent/agents`. Neither names a field beyond `requestId`: the read takes a root the process already
	// holds and the write takes no options, which is what keeps the panel's Import a button rather than a form.
	{ type: "subagentAgents", requestId: "r22" },
	{ type: "importSubagentAgents", requestId: "r23" },
	// The fleet snapshot is the first resource whose answer belongs to a conversation rather than to the
	// process, so the command names the conversation it asks about, as `prompt`/`resume`/`renameSession` do.
	{ type: "subagents", conversationId: "c1", requestId: "r24" },
	// The drilldown read (T46.6.1): one agent's own transcript, addressed by the pair that identifies the row.
	// **No path is on this command** — the server resolves the agent id to the file, so a client cannot name one.
	{ type: "subagentTranscript", conversationId: "c1", agentId: "agent-1", requestId: "r25" },
	// The two controls (T46.6.3): the same pair that identifies the row, and nothing else. Both mutate, which is
	// why a steer carries a message and a stop carries nothing beyond the address.
	{ type: "subagentStop", conversationId: "c1", agentId: "agent-1", requestId: "r26" },
	{ type: "subagentSteer", conversationId: "c1", agentId: "agent-1", message: "the failure is in the fixture, not your change", requestId: "r27" },
];

describe("protocol: client commands round-trip through the schemas", () => {
	it("parses every documented command back to the same object", () => {
		for (const command of commands) {
			const parsed = parseClientCommand(JSON.stringify(command));
			expect(parsed.ok, JSON.stringify(parsed)).toBe(true);
			if (parsed.ok) expect(parsed.command).toEqual(command);
		}
	});

	it("rejects non-JSON with a message, not a throw", () => {
		const parsed = parseClientCommand("{not json");
		expect(parsed.ok).toBe(false);
		if (!parsed.ok) expect(parsed.message).toContain("not JSON");
	});

	it("rejects unknown commands and missing fields", () => {
		for (const raw of ['{"type":"nope"}', '{"type":"prompt"}', '{"type":"resume","conversationId":"c1"}', '{"type":"fork","conversationId":"c1"}', '"a string"', "{}"]) {
			expect(parseClientCommand(raw).ok, raw).toBe(false);
		}
	});

	it("rejects an unknown queue mode instead of guessing it", () => {
		expect(parseClientCommand('{"type":"prompt","conversationId":"c1","text":"x","mode":"yolo"}').ok).toBe(false);
	});

	it("rejects a config edit it cannot apply — no name, no model id, an unknown exposure", () => {
		// `models` and `exposure` are what an entry needs to be worth writing; a name with a dot or a space
		// would break `mcp__<server>__<tool>`, so it is refused rather than escaped.
		for (const raw of [
			'{"type":"saveConfig","endpoints":[{"baseUrl":"https://chatgml.dev/v1"}]}',
			'{"type":"saveConfig","endpoints":[{"name":"chatgml","models":[""]}]}',
			'{"type":"saveConfig","mcpServers":[{"name":"flypi memory","url":"http://127.0.0.1:8790/mcp"}]}',
			'{"type":"saveConfig","mcpServers":[{"name":"memory","exposure":"everything"}]}',
			// A per-tool exception is a level too: pi knows four, and a typo there is a server whose tools
			// quietly stop being offered.
			'{"type":"saveConfig","mcpServers":[{"name":"memory","toolExposure":{"memory_cite":"everywhere"}}]}',
			// An `env` value stays a reference; a number is not something the file holds.
			'{"type":"saveConfig","mcpServers":[{"name":"memory","env":{"TOKEN":7}}]}',
			// A default needs both halves and a name that could be a provider key: half a pair is a
			// `resolveConfiguredModel()` failure for the next conversation.
			'{"type":"saveConfig","defaults":{"provider":"chat gml","model":"gpt-4o-mini"}}',
			'{"type":"saveConfig","defaults":{"provider":"chatgml"}}',
			'{"type":"saveConfig","defaults":{"provider":"chatgml","model":""}}',
			// The raw editor takes one of the two files whole. `mcp.json` is not one of them — its form holds
			// every field — and a write with no text would empty a file that holds credentials.
			'{"type":"saveConfig","files":[{"name":"mcp","text":"{}"}]}',
			'{"type":"saveConfig","files":[{"name":"models"}]}',
			'{"type":"getConfig","requestId":{}}',
		]) {
			expect(parseClientCommand(raw).ok, raw).toBe(false);
		}
		// An empty edit list is the no-op it looks like, and a `{name, remove:true}` is a whole edit.
		expect(parseClientCommand('{"type":"saveConfig","endpoints":[]}').ok).toBe(true);
		// A raw write carries the whole file, and the text the editor was loaded with as its guard.
		expect(parseClientCommand('{"type":"saveConfig","files":[{"name":"models","text":"{}","base":"{}\\n"}]}').ok).toBe(true);
	});

	it("rejects an attachment over the size limit, and more attachments than the limit", () => {
		const oversized = { type: "prompt", conversationId: "c1", text: "x", attachments: [{ name: "big.png", mimeType: "image/png", data: "A".repeat(MAX_ATTACHMENT_BYTES * 2) }] };
		const tooMany = { type: "prompt", conversationId: "c1", text: "x", attachments: Array.from({ length: MAX_ATTACHMENTS + 1 }, (_, i) => ({ name: `f${i}`, mimeType: "image/png", data: "aGk=" })) };
		const unnamed = { type: "prompt", conversationId: "c1", text: "x", attachments: [{ name: "", mimeType: "image/png", data: "aGk=" }] };
		for (const command of [oversized, tooMany, unnamed]) expect(parseClientCommand(JSON.stringify(command)).ok, JSON.stringify(command).slice(0, 80)).toBe(false);
	});
});

describe("protocol: server frames are checked before they are sent", () => {
	it("accepts an event frame carrying a real pi event payload", () => {
		const event = {
			type: "message_update",
				message: { role: "assistant", content: [], api: "faux", provider: "flypi-stub", usage: {}, stopReason: "stop", timestamp: 0 },
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "hi", partial: {} },
		};
		const frame: EventFrame = { type: "event", conversationId: "c1", seq: 7, event };
		expect(checkServerFrame(frame).ok).toBe(true);
		expect(JSON.parse(encodeFrame(frame))).toEqual(frame);
	});

	it("accepts hello, result and error frames", () => {
		expect(checkServerFrame({ type: "hello", protocolVersion: PROTOCOL_VERSION, serverVersion: "dev" }).ok).toBe(true);
		// `pi` is optional so an older server still parses, and present on every server from here on.
		expect(checkServerFrame({ type: "hello", protocolVersion: PROTOCOL_VERSION, serverVersion: "dev", pi: { version: "1.4.0", pinned: true, bundled: "1.0.4" } }).ok).toBe(true);
		expect(checkServerFrame({ type: "result", requestId: "r1", conversationId: "c1" }).ok).toBe(true);
		expect(checkServerFrame({ type: "error", message: "boom", code: "replay_gap" }).ok).toBe(true);
	});

	it("carries an MCP sign-in's URL, and refuses one with no URL or a name that is not a server key", () => {
		expect(checkServerFrame({ type: "mcpAuth", name: "sentry", url: "https://example.com/authorize?state=x" }).ok).toBe(true);
		// A name with a space could never be the key of an `mcp.json` entry, and an empty URL is a frame the
		// page would render as an empty link.
		for (const frame of [
			{ type: "mcpAuth", name: "sentry mcp", url: "https://example.com/authorize" },
			{ type: "mcpAuth", name: "sentry", url: "" },
		]) {
			expect(checkServerFrame(frame).ok, JSON.stringify(frame)).toBe(false);
		}
	});

	it("accepts the sidebar's and debug panel's result payloads", () => {
		expect(
			checkServerFrame({
				type: "result",
				requestId: "r11",
				sessions: [{ path: "/x/.flypi/agent/sessions/a.jsonl", name: "Fix the sort", modified: "2026-01-01T00:00:00.000Z", messageCount: 4, firstMessage: "fix the sort" }],
			}).ok,
		).toBe(true);
		// A session without a name is the normal case, so `name` really is optional.
		expect(
			checkServerFrame({ type: "result", requestId: "r11", sessions: [{ path: "/a.jsonl", modified: "2026-01-01T00:00:00.000Z", messageCount: 0, firstMessage: "" }] }).ok,
		).toBe(true);
		expect(
			checkServerFrame({
				type: "result",
				requestId: "r12",
				conversationId: "c1",
				debug: { systemPrompt: "you are flypi", activeTools: ["read"], commands: [], models: [], thinkingLevel: "off", memoryBlock: null },
			}).ok,
		).toBe(true);
		// A model row carries pi's own `input` list: it is what lets the chat say "this model cannot see what
		// you pasted" instead of letting the paste vanish. A row without it is a snapshot that cannot be trusted.
		expect(
			checkServerFrame({
				type: "result",
				requestId: "r12",
				debug: {
					systemPrompt: "p",
					activeTools: [],
					commands: [],
					models: [{ provider: "lmstudio", modelId: "qwen3", input: ["text", "image"] }],
					model: { provider: "lmstudio", modelId: "qwen3", input: ["text", "image"] },
					thinkingLevel: "off",
					memoryBlock: null,
				},
			}).ok,
		).toBe(true);
		expect(
			checkServerFrame({
				type: "result",
				requestId: "r12",
				debug: {
					systemPrompt: "p",
					activeTools: [],
					commands: [],
					models: [{ provider: "lmstudio", modelId: "qwen3" }],
					model: { provider: "lmstudio", modelId: "qwen3" },
					thinkingLevel: "off",
					memoryBlock: null,
				},
			}).ok,
		).toBe(false);
		// Phase 4 fills the same field with the block it injected; the schema already allows it.
		expect(
			checkServerFrame({
				type: "result",
				requestId: "r12",
				debug: { systemPrompt: "p", activeTools: [], commands: [], models: [], thinkingLevel: "off", memoryBlock: "<relevant_memories>…</relevant_memories>" },
			}).ok,
		).toBe(true);
		// The chat's context gauge. `tokens`/`percent` are null when pi cannot know yet — just after a
		// compaction — and the UI has to be able to tell "0%" from "unknown", so the null is on the wire.
		expect(
			checkServerFrame({
				type: "result",
				requestId: "r12",
				debug: { systemPrompt: "p", activeTools: [], commands: [], models: [], thinkingLevel: "off", memoryBlock: null, context: { tokens: 24_000, contextWindow: 200_000, percent: 12 } },
			}).ok,
		).toBe(true);
		expect(
			checkServerFrame({
				type: "result",
				requestId: "r12",
				debug: { systemPrompt: "p", activeTools: [], commands: [], models: [], thinkingLevel: "off", memoryBlock: null, context: { tokens: null, contextWindow: 200_000, percent: null } },
			}).ok,
		).toBe(true);
		expect(
			checkServerFrame({
				type: "result",
				requestId: "r12",
				debug: { systemPrompt: "p", activeTools: [], commands: [], models: [], thinkingLevel: "off", memoryBlock: null, context: { contextWindow: 200_000 } },
			}).ok,
		).toBe(false);
	});

	it("rejects a session row or debug snapshot missing a field", () => {
		expect(checkServerFrame({ type: "result", requestId: "r11", sessions: [{ path: "/a.jsonl" }] }).ok).toBe(false);
		expect(checkServerFrame({ type: "result", requestId: "r12", debug: { systemPrompt: "p" } }).ok).toBe(false);
	});

	it("accepts the settings panel's config snapshot", () => {
		// What readConfig answers: every row filled in, pi's defaults spelled out, and `errors` for a file
		// that will not parse — the panel shows those instead of an empty list.
		expect(
			checkServerFrame({
				type: "result",
				requestId: "r14",
				config: {
					endpoints: [{ name: "lmstudio", baseUrl: "http://127.0.0.1:8000/v1", api: "openai-completions", apiKey: "$MODEL_API_KEY", models: ["qwen3"] }],
					mcpServers: [
						{ name: "flypi-memory", url: "http://127.0.0.1:8790/mcp", command: "", args: [], authorization: "Bearer ${FLYPI_MEMORY_TOKEN}", env: { KEEP: "1" }, cwd: "/srv/docs", description: "", exposure: "direct", toolExposure: { memory_cite: "hidden" }, oauth: { clientId: "", clientSecret: "", callbackUrl: "", scope: "" }, enabled: true },
					],
					defaults: { provider: "lmstudio", model: "qwen3" },
					files: [{ name: "models", text: "{}\n" }, { name: "settings", text: "{}\n" }],
					errors: [],
				},
			}).ok,
		).toBe(true);
		// A row is complete or the snapshot is not trustworthy: `enabled` decides whether the panel says
		// "disabled", and `models` is the only thing that shows which endpoint can be picked.
		expect(checkServerFrame({ type: "result", requestId: "r14", config: { endpoints: [{ name: "a" }], mcpServers: [], errors: [] } }).ok).toBe(false);
		expect(checkServerFrame({ type: "result", requestId: "r14", config: { endpoints: [], mcpServers: [{ name: "a", enabled: "yes" }], errors: [] } }).ok).toBe(false);
		expect(checkServerFrame({ type: "result", requestId: "r14", config: { endpoints: [], mcpServers: [] } }).ok).toBe(false);
		// Half a default pair is not a snapshot either: the panel would show a default that cannot start.
		expect(checkServerFrame({ type: "result", requestId: "r14", config: { endpoints: [], mcpServers: [], errors: [], defaults: { provider: "a" } } }).ok).toBe(false);
		// Having no default at all is a real state — an agent dir with no settings.json — and it reads as
		// empty strings, which the panel spells out instead of pretending a model is set.
		expect(checkServerFrame({ type: "result", requestId: "r14", config: { endpoints: [], mcpServers: [], errors: [], defaults: { provider: "", model: "" }, files: [{ name: "models", text: "" }, { name: "settings", text: "{}" }] } }).ok).toBe(true);
	// The raw editor's boxes are filled from the snapshot, so one missing them — or offering a file it has no
	// business replacing — is not a snapshot the panel can render.
	expect(checkServerFrame({ type: "result", requestId: "r14", config: { endpoints: [], mcpServers: [], errors: [], defaults: { provider: "", model: "" } } }).ok).toBe(false);
	expect(checkServerFrame({ type: "result", requestId: "r14", config: { endpoints: [], mcpServers: [], errors: [], defaults: { provider: "", model: "" }, files: [{ name: "auth", text: "{}" }] } }).ok).toBe(false);
	});

	it("accepts what the MCP probe answers, and refuses a state it does not know", () => {
		expect(
			checkServerFrame({
				type: "result",
				requestId: "r16",
				mcpStatus: {
					servers: [
						{ name: "flypi-memory", state: "connected", transport: "http", tools: [{ name: "memory_search", destructive: false, openWorld: false }] },
						// "not reachable" carries the server's own words, because that is what a user pastes.
						{ name: "search", state: "failed", transport: "stdio", error: "spawn npx ENOENT", tools: [] },
						{ name: "sentry", state: "needs-auth", transport: "http", error: "HTTP 401", tools: [] },
						// Left off in the file — a state, not a failure.
						{ name: "old-one", state: "disabled", transport: "stdio", tools: [] },
					],
					log: "2026-01-01T00:00:00.000Z [search] spawn npx ENOENT",
				},
			}).ok,
		).toBe(true);
		// A state outside the four the panel can render is refused rather than shown as a blank badge, and a
		// tool that does not say whether it is destructive cannot be offered as a thing to gate.
		expect(checkServerFrame({ type: "result", requestId: "r16", mcpStatus: { servers: [{ name: "a", state: "shaky", transport: "http", tools: [] }], log: "" } }).ok).toBe(false);
		expect(checkServerFrame({ type: "result", requestId: "r16", mcpStatus: { servers: [{ name: "a", state: "connected", transport: "http", tools: [{ name: "t" }] }], log: "" } }).ok).toBe(false);
		// An answer with no log is a missing field, not "nothing logged" — the probe always sets it.
		expect(checkServerFrame({ type: "result", requestId: "r16", mcpStatus: { servers: [] } }).ok).toBe(false);
	});

	// The agents list (`.flypi/agent/agents/*.md`, src/agent/subagent-agents.ts). A row carries the file's own
	// facts plus the answer about its model, and `runsOn`/`resolvable` are optional because a root that configured
	// no default model, or could not build the catalog, has no claim to make — the snapshot's `errors` says why.
	// What the answer was computed over (the available set, 402 entries on a root with two credentialed providers)
	// is not in the schema at all, so a row that tried to send it is just a row the panel cannot render.
	it("accepts the agents snapshot, and refuses a row that does not say which file it is", () => {
		const scout = { type: "scout", file: "/x/.flypi/agent/agents/scout.md", description: "read the repo", model: "playred-lms/spark-x2.6-4b", thinking: "xhigh", invalid: "the name \"a:b\" contains a ':'", runsOn: "lmstudio/qwen3", resolvable: false, thinkingUnsupported: true, inherited: true };
		expect(checkServerFrame({ type: "result", requestId: "r24", subagentAgents: { rows: [scout], source: { path: "/h/.pi/agent/agents", exists: true }, errors: ["/x/.flypi/agent/models.json defines no model flypi can serve"] } }).ok).toBe(true);
		// A file that declares nothing but its own name is still a row, and a machine with nothing to import from is
		// a `source` rather than an error: the panel renders both, so neither may be missing.
		expect(checkServerFrame({ type: "result", requestId: "r24", subagentAgents: { rows: [{ type: "scout", file: "/x/.flypi/agent/agents/scout.md" }], source: { path: "/h/.pi/agent/agents", exists: false }, errors: [] } }).ok).toBe(true);
		// A row with no path is a row the panel cannot open, `exists` is the whole reason a button is disabled, and
		// an absent `errors` would read as "nothing went wrong" from a server that always answers with the list.
		const snapshot = { rows: [scout], source: { path: "/h/.pi/agent/agents", exists: true }, errors: [] };
		for (const subagentAgents of [
			{ ...snapshot, rows: [{ type: "scout" }] },
			{ ...snapshot, rows: [{ file: "/x/scout.md" }] },
			{ ...snapshot, rows: [{ ...scout, resolvable: "no" }] },
			{ ...snapshot, rows: "scout" },
			{ rows: snapshot.rows, errors: snapshot.errors },
			{ ...snapshot, source: { path: "/h/.pi/agent/agents" } },
			{ ...snapshot, source: { path: 7, exists: true } },
			{ ...snapshot, errors: "one sentence" },
		]) {
			expect(checkServerFrame({ type: "result", requestId: "r24", subagentAgents }).ok, JSON.stringify(subagentAgents)).toBe(false);
		}
	});

	it("rejects a malformed frame — a broken frame is our bug, not the client's", () => {
		expect(checkServerFrame({ type: "event", conversationId: "c1", seq: 0, event: {} }).ok).toBe(false);
		expect(checkServerFrame({ type: "event", conversationId: "c1", seq: 1 }).ok).toBe(false);
		expect(checkServerFrame({ type: "whatever" }).ok).toBe(false);
		expect(checkServerFrame(null).ok).toBe(false);
	});
});

/**
 * The fleet push frame (T46.4.4, `.scratch/plans/t46-4-plan.md` decisions 8 and 11): one conversation's
 * subagents, pushed when they change. It is `ExtensionUiFrame`'s sibling on the unseq'd channel — not a pi
 * event, so no `seq`, nothing in the `EventLog`, nothing replayed; a page that was not attached re-snapshots
 * (`src/server/index.ts:239-240`).
 *
 * No table row here: the table at the top of this file is client commands and this frame adds none, and
 * server frames have no table at all — they are accept/reject pairs, the pattern above.
 */
describe("protocol: the subagents push frame", () => {
	/** The recorded spawn, in the only four fields a row the reducer mints always has. */
	const row = { id: "1cccd36f-2429-475", type: "general-purpose", description: "read SPIKE.md", status: "running", depth: 1 };
	/**
	 * The same row with every field a **wire** row can carry filled at once — a shape no one run produces (a row
	 * is not `running` and `completedAt` together, a workflow member has no `parentAgentId`), but the only way one
	 * `checkServerFrame` call walks every field of the schema. `usage` is pi's own `Usage` kept verbatim.
	 *
	 * No `sessionFile`, and that is the T46.6.1b invariant rather than an oversight: the field is the store's
	 * (`src/agent/fleet.ts` keeps it, `subagentTranscript` resolves it server-side), it is undeclared on
	 * `FleetRowSchema`, and the refusal below is what says a row that still carries it cannot reach a page.
	 */
	const full = {
		...row,
		status: "completed",
		depth: 2,
		parentAgentId: "1cccd36f-2429-475",
		workflowId: "wf-7",
		model: "lmstudio/qwen3",
		thinking: "high",
		requestedThinking: "max",
		handle: "@scout",
		alias: "scout-2",
		usage: { input: 5_100, output: 240, cacheRead: 0, totalTokens: 5_340, cost: { input: 0, output: 0, total: 0 } },
		startedAt: 1_764_000_000_000,
		completedAt: 1_764_000_012_000,
		durationMs: 12_000,
		toolUses: 6,
		result: "SPIKE.md names three files",
		error: "aborted by the user",
		steeredAt: 1_764_000_005_000,
		isBackground: true,
	};
	const frame = { type: "subagents", conversationId: "fleet-1", availability: "available", agents: { [row.id]: row, [full.id]: full } };

	it("accepts an empty fleet and a whole one, and every availability", () => {
		// A conversation whose extension has not answered yet, with no agent on it: both halves are present,
		// one of them empty, and the page has to be able to render that rather than guess.
		expect(checkServerFrame({ type: "subagents", conversationId: "fleet-1", availability: "unknown", agents: {} }).ok).toBe(true);
		expect(checkServerFrame(frame).ok, JSON.stringify(frame)).toBe(true);
		for (const availability of ["unknown", "available", "unavailable"]) {
			expect(checkServerFrame({ ...frame, availability }).ok, availability).toBe(true);
		}
	});

	// Every status the six-arm union can hold, accepted. `interrupted` is the one worth naming: flypi's
	// `reconstruct` writes it for a persisted entry that settled neither (plan decision 6), and no recorded
	// fixture feeds it through this schema, so a union that quietly lost an arm would stay green otherwise.
	// The reject for a status outside the set (`queued`) stays in the test below.
	it("accepts every status a row can hold", () => {
		for (const status of ["running", "completed", "error", "stopped", "aborted", "interrupted"]) {
			expect(checkServerFrame({ ...frame, agents: { [row.id]: { ...row, status } } }).ok, status).toBe(true);
		}
	});

	// Every field of the row, one at a time, holding a value of the wrong type. The hand-written rejects below
	// wrong-type three fields by hand; this walks the other eighteen, and a constraint deleted from one of them
	// is precisely what coverage cannot flag: `Check` runs inside `node_modules/typebox`, outside
	// `coverage.include`, so a schema arm nobody exercises shows no uncovered line anywhere.
	it("refuses a row that puts a value of the wrong type in any one field", () => {
		// A wrong value per declared type, read off the schema rather than restated per field: a field added to
		// `FleetRowSchema` is covered here without a new case, and one whose type is not in this table fails
		// below with its own name on the message rather than going untested.
		const wrongByType: Record<string, unknown> = { string: 7, number: "7", boolean: "yes", anyOf: "queued" };
		const skipped: string[] = [];
		for (const [key, property] of Object.entries(FleetRowSchema.properties) as [string, { anyOf?: unknown; type?: string }][]) {
			const declared = property.anyOf !== undefined ? "anyOf" : String(property.type);
			// `usage` is `Type.Optional(Type.Unknown())` — in typebox 1.3.27 that is the empty schema, and no
			// value fails it. There is no reject to write for that field, so it is named here rather than given
			// an assertion that would pass whatever it were handed.
			if (declared === "undefined" || declared === "unknown") {
				skipped.push(key);
				continue;
			}
			const wrong = wrongByType[declared];
			expect(wrong, `no wrong-type fixture for ${key}, declared ${declared}`).toBeDefined();
			const agents = { [full.id]: { ...full, [key]: wrong } };
			expect(checkServerFrame({ ...frame, agents }).ok, `${key} := ${JSON.stringify(wrong)}`).toBe(false);
		}
		// Exactly one field is beyond a wrong type, and the list is what keeps that honest: a field whose
		// constraint is relaxed to `Type.Unknown()` walks into the skip above, and this row is what says so.
		expect(skipped).toEqual(["usage"]);
	});

	it("refuses a frame that does not say the whole fleet of one conversation", () => {
		for (const bad of [
			{ type: "subagents", conversationId: "fleet-1", availability: "available" },
			{ type: "subagents", conversationId: "fleet-1", agents: {} },
			{ type: "subagents", availability: "available", agents: {} },
			// The conversation is the whole routing of this frame — the fleet is per conversation, the only
			// per-conversation thing on this socket — and an empty id routes nowhere.
			{ ...frame, conversationId: "" },
			{ ...frame, availability: "maybe" },
			// `agents` is keyed by agent id, not a list: the page keys its rows by the same id the events used.
			{ ...frame, agents: [row] },
			{ ...frame, agents: "1cccd36f-2429-475" },
			{ ...frame, agents: { [row.id]: "1cccd36f-2429-475" } },
		]) {
			expect(checkServerFrame(bad).ok, JSON.stringify(bad)).toBe(false);
		}
	});

	it("refuses a row that is not the row the reducer writes", () => {
		for (const agents of [
			// The five fields `blankRow` always writes: a row missing one came from somewhere else.
			{ [row.id]: { type: "general-purpose", description: "", status: "running", depth: 1 } },
			{ [row.id]: { id: row.id, description: "", status: "running", depth: 1 } },
			{ [row.id]: { id: row.id, type: "general-purpose", description: "", depth: 1 } },
			// A status outside the six the row can hold — `queued` is the extension's live status that no event
			// ever carries, and `interrupted` is flypi's own word for a reconstructed entry that settled neither.
			{ [row.id]: { ...row, status: "queued" } },
			{ [row.id]: { ...row, depth: "1" } },
			{ [row.id]: { ...row, isBackground: "yes" } },
			{ [row.id]: { ...row, startedAt: "1764000000000" } },
			// Decision 2: `outputFile` is on no event payload and on no persisted entry, so a declared field
			// would read `undefined` after every reload and the page could never tell "no file" from "lost". It
			// is off the row by that decision, and the wire refuses to be where it quietly comes back.
			{ [row.id]: { ...row, outputFile: "/tmp/subagent-out.md" } },
		]) {
			expect(checkServerFrame({ ...frame, agents }).ok, JSON.stringify(agents)).toBe(false);
		}
	});

	// T46.6.1b: `sessionFile` is a **store** field, not a wire one. `87d190f` made the drilldown resolve it
	// server-side (`subagentTranscript {conversationId, agentId}`), so the page has no use for the path, and
	// `src/server/session-registry.ts` drops it where a fleet row becomes wire bytes. Undeclaring the field is
	// what makes a leak a **refused frame** rather than a silently-stripped one — a stronger guarantee than the
	// panel's own refusal to render it (`ui/fleet-panel.test.ts`, kept as defence in depth), which is why this
	// field is refused the way `outputFile` is.
	it("refuses a row that carries the store's sessionFile, so a leak is caught at the frame", () => {
		const leaked = { [full.id]: { ...full, sessionFile: "/home/operator/.pi/agent/sessions/--home-operator-ws-project--/2026-11-19T16-05-45-430Z_01a1f48e.jsonl" } };
		expect(checkServerFrame({ ...frame, agents: leaked }).ok, "the pushed frame carries a row's host path").toBe(false);
		// The snapshot answer carries the same rows under its own field, and refuses them the same way.
		expect(checkServerFrame({ type: "result", requestId: "r24", subagents: { availability: "available", agents: leaked } }).ok, "the snapshot answer carries a row's host path").toBe(false);
		// And the row the projection actually hands the wire — every field a wire row may hold, none of them a
		// path — still passes, so the refusal above is the path and not the row.
		expect(checkServerFrame({ ...frame, agents: { [full.id]: full } }).ok).toBe(true);
	});

	// `ExtensionUiFrame` is seqless by *absence*, and an absence is not a constraint: a typebox object with no
	// `additionalProperties` option accepts any extra key, so a `seq` would ride in unnoticed onto a channel
	// that has no log to dedupe it against and no replay that could answer for it (`src/server/index.ts:239-240`).
	// This frame declares `additionalProperties: false` for this one reason, and this is the assertion that
	// says so — the schema cannot grow a `seq` by accident while these rows stay green.
	it("is seqless, and refuses a frame that grew a seq", () => {
		expect(checkServerFrame(frame).ok).toBe(true);
		expect(checkServerFrame({ ...frame, seq: 3 }).ok).toBe(false);
		// And it is not a seq'd `event` frame with a new name on it, either.
		expect(checkServerFrame({ ...frame, seq: 3, event: {} }).ok).toBe(false);
	});

	// The plan's R11, and the assertion a reviewer looks for: this frame and the `subagents` **field** the
	// snapshot answer carries (`SubagentsSnapshot` above, the `subagents` resource in T46.4.5) are both named
	// `subagents`. They are told apart by `ResultFrame.type === "result"` versus `type: "subagents"`, and by
	// nothing else, so the field name is not what a client may switch on.
	it("is told apart from a result frame by its type, not by the word subagents", () => {
		// The push: the fleet spelled out flat on a frame whose `type` is `subagents`.
		expect(checkServerFrame(frame).ok).toBe(true);
		// A `result` frame carries none of these fields flat, whatever the fleet is called on the way: it needs
		// the `requestId` it answers, and this carries a fleet rather than an ack.
		expect(checkServerFrame({ ...frame, type: "result" }).ok).toBe(false);
		// And the push frame refuses the two things that belong to the *answer* instead of the push: a
		// `requestId`, and the snapshot wrapped in its own `subagents` name. Both refusals are the frame's own —
		// it is `additionalProperties: false`, which is the same option that keeps a `seq` out. A `result` frame
		// is open, so nothing about the push can be read off what a `result` happens to accept.
		expect(checkServerFrame({ ...frame, requestId: "r25" }).ok).toBe(false);
		expect(checkServerFrame({ type: "subagents", conversationId: "fleet-1", subagents: { availability: frame.availability, agents: frame.agents } }).ok).toBe(false);
	});
});

/**
 * The read half of the fleet: the `subagents` command and the `subagents` field of the answer (T46.4.5).
 *
 * `scheduler`'s own comment says its queue "belongs to the daemon, not to a conversation"
 * (`src/server/resources-server.ts`), and that is the shape this resource deliberately does **not** copy: one
 * daemon holds many conversations and each has its own subagents. So the command carries `conversationId`,
 * and a schema that lost it would not be a smaller command — it would be the same command asking the wrong
 * thing, silently, because `ClientCommandSchema`'s arms are open objects: an extra `conversationId` on the
 * wire would parse fine against a schema that stopped declaring it. That is what the reject below is for.
 */
describe("protocol: the subagents snapshot command and the result field", () => {
	/** The smallest row a snapshot can carry — the four fields `blankRow` always writes. */
	const row = { id: "agent-1", type: "general-purpose", description: "read SPIKE.md", status: "running", depth: 1 };

	it("asks for one conversation's fleet, and refuses a command that names none", () => {
		expect(parseClientCommand('{"type":"subagents","conversationId":"c1","requestId":"r24"}').ok).toBe(true);
		// No conversation, and the degenerate one: `agents` is keyed per conversation, so there is no "the
		// fleet" for a daemon holding two, and an empty id routes nowhere.
		for (const raw of ['{"type":"subagents"}', '{"type":"subagents","conversationId":""}', '{"type":"subagents","conversationId":7}']) {
			expect(parseClientCommand(raw).ok, raw).toBe(false);
		}
	});

	it("answers on the `subagents` field with the whole snapshot", () => {
		// The same two fields the push frame spells out flat (plan risk R11): a page that took a snapshot on
		// attach and a late frame say the same thing about the same fleet.
		const subagents = { availability: "available", agents: { [row.id]: row } };
		expect(checkServerFrame({ type: "result", requestId: "r24", conversationId: "c1", subagents }).ok).toBe(true);
		// A conversation with no agent on it is a real answer: both halves present, one of them empty.
		expect(checkServerFrame({ type: "result", requestId: "r24", subagents: { availability: "unknown", agents: {} } }).ok).toBe(true);
		// Half a snapshot is not. A page cannot tell "this fleet is empty" from "the read went wrong", and the
		// whole reason `availability` is on the wire is that those two are different answers.
		expect(checkServerFrame({ type: "result", requestId: "r24", subagents: { availability: "available" } }).ok).toBe(false);
		expect(checkServerFrame({ type: "result", requestId: "r24", subagents: { agents: {} } }).ok).toBe(false);
		expect(checkServerFrame({ type: "result", requestId: "r24", subagents: { availability: "maybe", agents: {} } }).ok).toBe(false);
		// `SubagentsSnapshot` is `additionalProperties: false`, so the one field that belongs to the *push*
		// rather than to the answer — the conversation it was routed to — cannot ride in inside the snapshot.
		expect(checkServerFrame({ type: "result", requestId: "r24", subagents: { ...subagents, conversationId: "c1" } }).ok).toBe(false);
	});
});

/**
 * The drilldown read (T46.6.1): the `subagentTranscript` command, and the field of the same name that answers it.
 *
 * Two invariants are pinned here because they are properties of the **frame**, not of the server: **no path in
 * either direction** (the command names a conversation and an agent; the answer carries entries) and **the
 * page's own message shape** (`entries` is `RenderedMessage[]`, what `renderMessage()` produces, so the
 * drilldown needs no second renderer). Both objects under the answer are `additionalProperties: false`, which is
 * what turns "we do not send paths" from a habit into something the protocol refuses — typebox leaves an object
 * open by default, the same exposure `FleetRowSchema`'s note describes.
 */
describe("protocol: the subagentTranscript command and its result field", () => {
	/** One entry per `RenderedBlock` kind, at once: no single child message has all five, and one
	 *  `checkServerFrame` call should walk the whole union. */
	const entry = {
		role: "assistant",
		blocks: [
			{ kind: "text", text: "listed the files" },
			{ kind: "thinking", text: "a listing was asked for" },
			{ kind: "image", data: "aGVsbG8=", mimeType: "image/png" },
			{ kind: "tool-call", id: "call-1", name: "bash", args: { command: "ls" } },
			{ kind: "tool-result", id: "call-1", name: "bash", output: "README.md", isError: false },
		],
		usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: 0.001 },
	};
	const result = (subagentTranscript: unknown) => ({ type: "result", requestId: "r25", subagentTranscript });
	const answer = { ok: true, agentId: "agent-1", entries: [entry] };

	it("asks for one agent of one conversation, and refuses a command that names neither", () => {
		expect(parseClientCommand('{"type":"subagentTranscript","conversationId":"c1","agentId":"agent-1","requestId":"r25"}').ok).toBe(true);
		for (const raw of [
			'{"type":"subagentTranscript"}',
			// The agent id is half the address: without it there is nothing to resolve.
			'{"type":"subagentTranscript","conversationId":"c1"}',
			// And so is the conversation — an agent id alone belongs to no fleet (`§Spike`: ids do not cross).
			'{"type":"subagentTranscript","agentId":"agent-1"}',
			'{"type":"subagentTranscript","conversationId":"c1","agentId":""}',
			'{"type":"subagentTranscript","conversationId":"c1","agentId":7}',
			// T46.6.5: a path a client invents is **refused**, not carried to the handler. The schema used to be open
			// (typebox objects are), so this frame parsed and reached `subagentTranscript` with the field on it — the
			// only reason nothing leaked was that the read resolves the path from the store. Close the schema and the
			// field cannot arrive at all, which is what the comment in `src/server/resources-server.ts` now points at.
			'{"type":"subagentTranscript","conversationId":"c1","agentId":"agent-1","sessionFile":"/home/operator/.flypi/sessions/somebody-else.jsonl"}',
		]) {
			expect(parseClientCommand(raw).ok, raw).toBe(false);
		}
	});

	it("answers on the `subagentTranscript` field with the page's own message shape", () => {
		expect(checkServerFrame(result(answer)).ok).toBe(true);
		// A child that said nothing yet is an empty transcript, not a missing field.
		expect(checkServerFrame(result({ ok: true, agentId: "agent-1", entries: [] })).ok).toBe(true);
		// `usage` is the one optional field a rendered message has — a user turn carries none.
		const { usage: _usage, ...noUsage } = entry;
		expect(checkServerFrame(result({ ok: true, agentId: "agent-1", entries: [noUsage] })).ok).toBe(true);
		// Half an answer is not: a page cannot tell an empty transcript from a read that lost its entries.
		expect(checkServerFrame(result({ ok: true, agentId: "agent-1" })).ok).toBe(false);
		// A block of a kind the mapper cannot produce, and a block missing its text.
		expect(checkServerFrame(result({ ok: true, agentId: "agent-1", entries: [{ role: "assistant", blocks: [{ kind: "html", html: "<b>" }] }] })).ok).toBe(false);
		expect(checkServerFrame(result({ ok: true, agentId: "agent-1", entries: [{ role: "assistant", blocks: [{ kind: "text" }] }] })).ok).toBe(false);
	});

	it("names one of exactly three reasons, and no prose", () => {
		for (const reason of ["unknown-agent", "no-transcript", "unreadable"]) {
			expect(checkServerFrame(result({ ok: false, agentId: "agent-1", reason })).ok, reason).toBe(true);
		}
		// A fourth reason is one the page's `switch` has no branch for, and a sentence is worse: the page must
		// render each outcome without parsing prose (`tests/server/subagent-transcript.test.ts` asserts them all).
		for (const reason of ["permission-denied", "the file was not readable"]) {
			expect(checkServerFrame(result({ ok: false, agentId: "agent-1", reason })).ok, reason).toBe(false);
		}
		// A refusal cannot carry entries, and an answer cannot carry a reason.
		expect(checkServerFrame(result({ ok: false, agentId: "agent-1", reason: "unreadable", entries: [] })).ok).toBe(false);
		expect(checkServerFrame(result({ ok: true, agentId: "agent-1", entries: [], reason: "no-transcript" })).ok).toBe(false);
		expect(checkServerFrame(result({ ok: false, agentId: "agent-1" })).ok).toBe(false);
	});

	it("refuses a frame that puts a host path on the wire", () => {
		// The field the fleet row carries, the same field on an entry, a path under another name, and a path on a
		// block: all four are refused rather than passed through, because nothing under the answer declares one.
		expect(checkServerFrame(result({ ...answer, sessionFile: "/h/.flypi/agent/sessions/child.jsonl" })).ok).toBe(false);
		expect(checkServerFrame(result({ ...answer, entries: [{ ...entry, sessionFile: "/h/x.jsonl" }] })).ok).toBe(false);
		expect(checkServerFrame(result({ ...answer, entries: [{ ...entry, path: "/h/x.jsonl" }] })).ok).toBe(false);
		expect(checkServerFrame(result({ ok: true, agentId: "agent-1", entries: [{ role: "user", blocks: [{ kind: "text", text: "x", file: "/h/x.jsonl" }] }] })).ok).toBe(false);
		// And the answer's own shape still holds without it.
		expect(checkServerFrame(result(answer)).ok).toBe(true);
	});

	it("is the same shape the page already renders, in both directions", () => {
		// These two assignments are the assertion, and `npm run typecheck` is what runs them — the pin
		// `FleetRow`/`FleetRowSchema` has, for a pair nothing generates between.
		// The mapper's output has to be a legal entry (this is what the server returns)…
		const rendered: RenderedMessage = renderMessage({ role: "user", content: [{ type: "text", text: "hi" }], timestamp: 0 } as FlypiMessage);
		const onTheWire: Static<typeof SubagentTranscriptEntry> = rendered;
		// …and an entry the schema accepts has to be something the page's existing renderer already takes.
		const backOnThePage: RenderedMessage = onTheWire;
		const whole: SubagentTranscript = { ok: true, agentId: "agent-1", entries: [backOnThePage] };
		expect(whole.ok).toBe(true);
	});
});

/**
 * The two controls (T46.6.3): `subagentStop` and `subagentSteer`, answered on the `subagentControl` field.
 *
 * What is pinned here is the frame, not the bus round trip (`tests/server/subagent-control.test.ts` owns that):
 * the address is the **same pair** the drilldown read uses — a conversation plus a row of it, with no path on
 * either command (`sessionFile` is store-only since T46.6.1b, and `FleetRowSchema` refuses it on the way out) —
 * and the outcome is one of exactly two shapes with a closed union of five reasons on the refusing one. The
 * `message` on a refusal is the host's own sentence (`Agent is owned by another agent or workflow`), which is
 * why it is a string the page shows rather than one more code: an operator needs the reason the extension
 * actually gave, and `src/server/subagent-control.ts` keeps it verbatim.
 */
describe("protocol: stopping and steering one subagent", () => {
	const result = (subagentControl: unknown) => ({ type: "result", requestId: "r26", subagentControl });
	const codes = ["owned", "not-found", "not-running", "bad-request", "no-answer"] as const;

	it("addresses a control by conversation and agent id, and refuses a command that names neither", () => {
		expect(parseClientCommand('{"type":"subagentStop","conversationId":"c1","agentId":"a-1","requestId":"r26"}').ok).toBe(true);
		for (const raw of [
			'{"type":"subagentStop"}',
			// Half an address is the wrong conversation or the wrong agent, and `emitTo` cannot guess which.
			'{"type":"subagentStop","conversationId":"c1"}',
			'{"type":"subagentStop","agentId":"a-1"}',
			'{"type":"subagentStop","conversationId":"","agentId":"a-1"}',
			'{"type":"subagentStop","conversationId":"c1","agentId":7}',
			// A steer without its message is a control that mutates nothing, said as a success.
			'{"type":"subagentSteer","conversationId":"c1","agentId":"a-1"}',
			'{"type":"subagentSteer","conversationId":"c1","agentId":"a-1","message":""}',
			`{"type":"subagentSteer","conversationId":"c1","agentId":"a-1","message":"${"x".repeat(8_001)}"}`,
		]) {
			expect(parseClientCommand(raw).ok, raw).toBe(false);
		}
		// Whitespace is not empty *here*: `$SA` is the one that decides what counts as a message
		// (`Steer message must be a non-empty string`), and the operator reads its words rather than flypi's guess.
		expect(parseClientCommand('{"type":"subagentSteer","conversationId":"c1","agentId":"a-1","message":"   "}').ok).toBe(true);
	});

	it("declares no path field on either command, and refuses one a client invents", () => {
		// The whole declared list, so a path field cannot be added to one of them without this row failing.
		expect(Object.keys(SubagentStopCommand.properties).sort()).toEqual(["agentId", "conversationId", "requestId", "type"]);
		expect(Object.keys(SubagentSteerCommand.properties).sort()).toEqual(["agentId", "conversationId", "message", "requestId", "type"]);
		// And a client that invents a path anyway is **refused** (T46.6.5). This assertion used to pin the opposite —
		// that the field *survived* parsing — because the two control schemas and the transcript read were the three
		// in this file left open, and `additionalProperties: false` is what makes a field that is undeclared also
		// unacceptable. Refusing it is the whole defence: the address is the pair, `sessionFile` is store-only since
		// T46.6.1b, and a handler that ever read a path off its command would then have no accepted frame to read it
		// from (reviewer mutation (b)).
		for (const raw of [
			'{"type":"subagentStop","conversationId":"c1","agentId":"a-1","sessionFile":"/home/operator/.flypi/sessions/child.jsonl"}',
			'{"type":"subagentSteer","conversationId":"c1","agentId":"a-1","message":"read my transcript","sessionFile":"/home/operator/.flypi/sessions/child.jsonl"}',
			// The closure is not about one field name: any undeclared field is a refused frame now.
			'{"type":"subagentStop","conversationId":"c1","agentId":"a-1","path":"/home/operator/child.jsonl"}',
			'{"type":"subagentSteer","conversationId":"c1","agentId":"a-1","message":"x","settleTimeoutMs":1}',
		]) {
			expect(parseClientCommand(raw).ok, raw).toBe(false);
		}
		// And the plain commands still parse, so the refusals above are the extra fields and nothing else.
		expect(parseClientCommand('{"type":"subagentStop","conversationId":"c1","agentId":"a-1"}').ok).toBe(true);
	});

	it("answers a control with the agent it was addressed to and whether it settled", () => {
		for (const settled of [true, false]) {
			expect(checkServerFrame(result({ ok: true, agentId: "a-1", settled })).ok, `settled: ${settled}`).toBe(true);
		}
		// Half an outcome is not an outcome: without `settled` the page cannot tell "stopped" from "asked, still
		// unwinding", and it must never guess the first.
		expect(checkServerFrame(result({ ok: true, agentId: "a-1" })).ok).toBe(false);
		expect(checkServerFrame(result({ ok: true })).ok).toBe(false);
		// A success cannot carry a refusal's fields, and a refusal cannot carry `settled`.
		expect(checkServerFrame(result({ ok: true, agentId: "a-1", settled: true, code: "not-running", message: "" })).ok).toBe(false);
		expect(checkServerFrame(result({ ok: false, agentId: "a-1", code: "not-running", message: "x", settled: false })).ok).toBe(false);
	});

	it("refuses with one of exactly five codes and the host's own words", () => {
		for (const code of codes) {
			expect(checkServerFrame(result({ ok: false, agentId: "a-1", code, message: "Agent is owned by another agent or workflow" })).ok, code).toBe(true);
		}
		// A sixth code is one the page has no sentence for; the host's sentence alone is worse, because the page
		// would have to parse prose to know which outcome it is rendering.
		for (const code of ["permission-denied", "Agent not found", "unknown"]) {
			expect(checkServerFrame(result({ ok: false, agentId: "a-1", code, message: "x" })).ok, code).toBe(false);
		}
		expect(checkServerFrame(result({ ok: false, agentId: "a-1", code: "no-answer" })).ok).toBe(false);
		// The `message` is what the operator reads, so a refusal with no reason says nothing; the empty string is
		// reserved for a reply that carried none (`src/server/subagent-control.ts`).
		expect(checkServerFrame(result({ ok: false, agentId: "a-1", message: "x" })).ok).toBe(false);
	});

	it("keeps the refusal sentence out of the success arm, and a stack out of both", () => {
		const refused = { ok: false, agentId: "a-1", code: "owned", message: "Agent is owned by another agent or workflow" };
		expect(checkServerFrame(result(refused)).ok).toBe(true);
		// A stack is not refused by the schema — it is a string — so what holds is the smaller claim: the frame has
		// one field for the reason, and `tests/server/subagent-control.test.ts` pins that it is the host's sentence.
		expect(Object.keys(refused).sort()).toEqual(["agentId", "code", "message", "ok"]);
	});
});

/**
 * `FleetRow` (`src/agent/fleet.ts`) and `FleetRowSchema` (`src/server/protocol.ts`) are two hand-maintained
 * definitions of one shape, and this is the pin that keeps them one shape — **minus the fields the store keeps
 * for itself**, which is the deliberate gap `storeOnlyKeys` names below (T46.6.1b took `sessionFile` into it).
 * Nothing else checks it:
 * `fleet.ts` must not import from `src/server/*` — it is the pure half, tested without a server — so nothing
 * is generated between the two, and outgoing frames are never validated (`send` only encodes,
 * `src/server/index.ts:201`, and `src/server/index.ts` holds no `Value.*` call at all). That is the same
 * exposure T46.3 wrote down at `tests/server/resources-server.test.ts:442`, where the note names the cheap
 * fix as exactly this pair of rows.
 *
 * Three reads, each caught the way it can be. **The type's keys** are checked by `tsc`, not by
 * `Object.keys`: the literal below is annotated `Record<keyof FleetRow, true>`, so a field added to the
 * interface and not to the literal — or a field the literal names that the interface dropped — is a compile
 * error. That covers the blind spot T46.3's note calls out ("`tsc`'s excess-property check only refuses keys
 * the fixture sets that the type lacks — it never asks the fixture to set a key the type has"), because
 * `Record` requires every key. **The schema's keys** are a runtime read: `properties` is data no compiler
 * compares to an interface — and `properties` is not the whole of it, since on typebox 1.3.27 an optional
 * field stays a declared property and only `required` drops it, so **which fields are mandatory** is a third
 * runtime read, on that array. And **the rows the reducer actually wrote**, off the recorded fixtures, have to
 * validate — the two above can only agree about a shape somebody produces if this says so too.
 */
describe("protocol: FleetRow and FleetRowSchema are one shape", () => {
	/** The clock the reducer stamps with; the fixtures carry no timestamps of their own. */
	const NOW = 1_764_000_000_000;
	/** The recorded events, byte for byte as `tests/agent/fleet.test.ts` reads them. */
	const fixture = JSON.parse(readFileSync(join(import.meta.dirname, "..", "fixtures", "subagents", "events.json"), "utf8")) as {
		backgroundAgent: { channel: string; data: Record<string, unknown> }[];
		usageOnlyChildren: { channel: string; data: Record<string, unknown> }[];
	};

	/**
	 * Compile-time exhaustiveness: drop a key from `FleetRow` or add one to it, and `npm run typecheck` fails
	 * here. This is the **store's** key list, so `sessionFile` stays on it (T46.6.1b took it off the frame, not
	 * off the row) and the schema is compared against it one assertion down.
	 */
	const fleetRowKeys: Record<keyof FleetRow, true> = {
		id: true,
		type: true,
		description: true,
		status: true,
		depth: true,
		parentAgentId: true,
		workflowId: true,
		model: true,
		thinking: true,
		requestedThinking: true,
		handle: true,
		alias: true,
		sessionFile: true,
		usage: true,
		startedAt: true,
		completedAt: true,
		durationMs: true,
		toolUses: true,
		result: true,
		error: true,
		steeredAt: true,
		isBackground: true,
	};

	/**
	 * The store's fields that never reach a frame, and the reason each one stays behind: `sessionFile` is read
	 * server-side by `subagentTranscript` and removed by `wireFleet` (`src/server/session-registry.ts`). The gap
	 * assertion below is what keeps this list honest in both directions.
	 */
	const storeOnlyKeys = ["sessionFile"];

	it("declares every FleetRow key but the store-only ones, and no more", () => {
		expect(Object.keys(FleetRowSchema.properties).sort()).toEqual(
			Object.keys(fleetRowKeys).filter((key) => !storeOnlyKeys.includes(key)).sort(),
		);
		// And the gap between the row and the schema **is** that list: a store field that is undeclared and
		// unnamed here is one that would reach the wire by accident, and a name here the row no longer has is a
		// list that outlived its reason.
		expect(Object.keys(fleetRowKeys).filter((key) => !(key in FleetRowSchema.properties)).sort()).toEqual(storeOnlyKeys);
		// Optionality is a second axis the key list cannot see: on typebox 1.3.27 an optional field stays a
		// declared entry in `properties`, and only `required` drops it. So an edit could drop `Type.Optional`
		// from a field every fixture row carries (`startedAt`) — mandatory on the wire while `FleetRow` still
		// calls it optional — and the key comparison above would not move. `required` does.
		expect([...(FleetRowSchema.required ?? [])].sort()).toEqual(["depth", "description", "id", "status", "type"]);
		// The snapshot is the two fields the frame carries flat, and the frame is those two plus a `type` and
		// the conversation it routes to. Read together: the snapshot answer and the push say the same thing.
		expect(Object.keys(SubagentsSnapshot.properties).sort()).toEqual(["agents", "availability"]);
		expect(Object.keys(SubagentsFrame.properties).sort()).toEqual(["agents", "availability", "conversationId", "type"]);
	});

	it("accepts the fleet the recorded events actually produce", () => {
		let rows: Record<string, FleetRow> = {};
		for (const event of [...fixture.backgroundAgent, ...fixture.usageOnlyChildren]) rows = reduceFleet(rows, event.channel, event.data, NOW);
		// The recorded spawn and the two children that reached that run's bus in `:usage` alone.
		expect(Object.keys(rows)).toHaveLength(3);
		// No `sessionFile` on any of them: no `subagents:*` payload carries one, so a reducer's row is a legal
		// wire row as it stands. A row off `reconstruct` is not — it carries the path, and `wireFleet` is what
		// takes it back off before the frame goes out (`src/server/session-registry.ts`).
		// Each row on its own, so a failure names the row rather than the whole fleet.
		for (const [id, single] of Object.entries(rows)) {
			expect(checkServerFrame({ type: "subagents", conversationId: "fleet-1", availability: "available", agents: { [id]: single } }).ok, id).toBe(true);
		}
		expect(checkServerFrame({ type: "subagents", conversationId: "fleet-1", availability: "available", agents: rows }).ok).toBe(true);
	});
});
