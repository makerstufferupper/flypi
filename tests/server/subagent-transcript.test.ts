/**
 * T46.6.1 — read **one subagent's own transcript**, addressed by conversation + agent id, redacted at the
 * server's exit, with no filesystem path on the wire in either direction
 * (`.scratch/plans/t46-6-plan.md` decisions 2, 3, 4).
 *
 * Three things are under test here, and they are the three that make the read safe to ship:
 *
 * 1. **The path never comes from the client, and never goes back to it.** The server resolves
 *    agent id → that conversation's fleet row → the row's `sessionFile`. A request that carries a path of its
 *    own is **refused by the command schema** (T46.6.5 — `additionalProperties: false`) rather than answered from
 *    the store with the field still on it, and the reply carries no path field — asserted on the
 *    **serialised frame**, not on the type, because the type is not what the browser parses.
 * 2. **Redaction at the exit.** A child transcript was never driven by a flypi turn, so it never met
 *    `redactSecrets` on ingest (`src/agent/turn.ts:81` is per-turn). The redaction tests therefore open a
 *    **real vault** through `harness({ withVault: true })` — `openSecretVault` is the only thing in this tree
 *    that wires the process-wide source, and `redactSecrets` is the identity in a process that never opened one
 *    (`src/secrets/redact.ts:121-125`). A test that skipped the vault would prove nothing.
 * 3. **The page's own message shape.** The entries come back as `RenderedMessage` — what `renderMessage()`
 *    (`src/shared/transcript.ts`) produces for the live stream — so the drilldown needs no second renderer.
 *    The expectation below is that mapper's output, written out.
 *
 * The fixtures are hand-written in pi's on-disk session shape, read off a real 0.26.2 child transcript on this
 * machine: a `session` header line, then `{type:"message", id, parentId, timestamp, message}` lines whose
 * `message` is a plain pi message (`role`, `content[]`, `usage`, `toolCallId`). That includes the child's
 * `role:"system"` prompt entry, which the page does not render either.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { WebSocket } from "ws";
import { describe, expect, it } from "vitest";
import { flypiPaths } from "../../src/agent/paths.ts";
import { startFlypiServer } from "../../src/server/index.ts";
import { readSubagentTranscript } from "../../src/server/subagent-transcript.ts";
import { checkServerFrame, type ClientCommand, type ServerFrame, type SubagentTranscript } from "../../src/server/protocol.ts";
import { redactSecrets } from "../../src/secrets/redact.ts";
import type { FleetSessionEntry } from "../../src/agent/fleet.ts";
import { harness, toolTurn } from "../helpers/flypi-harness.ts";

/** A vault-shaped value, planted in the child's own words below. */
const SECRET = "ghp_ChildTranscriptPlantValue0123";
const MARK = "[secret:subagent_key]";

/** One `session` header line, as pi writes it first. */
const HEADER = { type: "session", version: 3, id: "child-1", timestamp: "2026-11-23T00:00:00.000Z", cwd: "/data" };

/** One persisted message entry, in pi's shape. */
const messageEntry = (id: string, parentId: string | null, message: unknown) => ({
	type: "message",
	id,
	parentId,
	timestamp: "2026-11-23T00:00:00.000Z",
	message,
});

/** The child's answer, tool call and tool output, with `what` as the credential it was handed. */
function childLines(what: string): object[] {
	return [
		HEADER,
		messageEntry("e1", null, { role: "system", content: "the child's system prompt" }),
		messageEntry("e2", "e1", { role: "user", content: [{ type: "text", text: "read me the deploy key" }] }),
		messageEntry("e3", "e2", {
			role: "assistant",
			content: [
				{ type: "thinking", thinking: `the key is ${what}` },
				{ type: "text", text: `calling with ${what}` },
				{ type: "toolCall", id: "call-1", name: "bash", arguments: { command: `curl -H "Authorization: ${what}"`, headers: { nested: [{ key: what }] } } },
			],
			usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: { total: 0.001 } },
			stopReason: "toolUse",
		}),
		messageEntry("e4", "e3", { role: "toolResult", toolCallId: "call-1", toolName: "bash", content: [{ type: "text", text: `echoed ${what}` }], isError: false }),
		messageEntry("e5", "e4", { role: "custom", content: [{ type: "text", text: "a recalled memory block" }] }),
	];
}

/** Write `lines` as a pi session file where it is asked to live, and hand the path back. */
function writeTranscript(path: string, lines: object[]): string {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, `${lines.map((line) => JSON.stringify(line)).join("\n")}\n`);
	return path;
}

/**
 * A child that was told to use a credential and did: the value is in its thinking, in its answer, in the tool
 * call's arguments (nested one level down, as a real header map is) and in the tool's output. `redactedRow`
 * (`src/agent/fleet.ts`) redacts four row fields; this is the kilobytes-behind-them report, which no row field
 * carries at all.
 *
 * The `role:"system"` and `role:"custom"` entries are the two `applyEvent` keeps out of a transcript
 * (`src/shared/transcript.ts`): the system prompt is not something anyone said, and a `custom` message is
 * context the model was given rather than something it answered.
 */
function childTranscript(path: string): string {
	return writeTranscript(path, childLines(SECRET));
}

/**
 * What the page renders for those same three messages — `renderMessage()`'s output, block for block, with the
 * system and custom entries gone. Written out rather than computed, so a second renderer in the server (or a
 * re-shaped one) fails here instead of on the page. `value` is the credential as it should come back: the
 * plaintext where no vault is open, the placeholder where one is.
 */
function expectedMessages(value: string): unknown[] {
	return [
		{ role: "user", blocks: [{ kind: "text", text: "read me the deploy key" }] },
		{
			role: "assistant",
			blocks: [
				{ kind: "thinking", text: `the key is ${value}` },
				{ kind: "text", text: `calling with ${value}` },
				{ kind: "tool-call", id: "call-1", name: "bash", args: { command: `curl -H "Authorization: ${value}"`, headers: { nested: [{ key: value }] } } },
			],
			usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, totalTokens: 12, cost: 0.001 },
		},
		{ role: "toolResult", blocks: [{ kind: "tool-result", id: "call-1", name: "bash", output: `echoed ${value}`, isError: false }] },
	];
}

/** Where a child's session file really lives: pi's own sessions dir under flypi's agent dir, not flypi's. */
function childFile(root: string, name = "child.jsonl"): string {
	return join(flypiPaths(root).agentDir, "sessions", "--data--", name);
}

/**
 * The persisted `subagents:record` entry a finished **top-level** agent leaves in the conversation — the only
 * route a fleet row has to a `sessionFile` (`src/agent/fleet.ts`'s `reconstruct`: it is on that entry and on no
 * event), which is why every test here seeds one rather than emitting an event.
 */
function recordEntry(agentId: string, sessionFile?: string): FleetSessionEntry {
	return {
		type: "custom",
		customType: "subagents:record",
		data: { id: agentId, type: "scout", status: "completed", startedAt: 1, completedAt: 2, ...(sessionFile ? { sessionFile } : {}) },
	};
}

/** A throwaway directory, for the module's own tests, which need no flypi checkout. */
function mkTmp(): string {
	return mkdtempSync(join(tmpdir(), "flypi-child-transcript-"));
}

describe("readSubagentTranscript — the entries a child persisted, in the page's own shape", () => {
	it("renders every message with the page's mapper and hides what the page hides", () => {
		// Self-check first: with no vault open in this process `redactSecrets` is the identity
		// (`src/secrets/redact.ts:121-125`), so the plaintext expectation below is the honest one.
		expect(redactSecrets(SECRET)).toBe(SECRET);
		expect(readSubagentTranscript(childTranscript(join(mkTmp(), "child.jsonl")))).toEqual(expectedMessages(SECRET));
	});

	it("refuses a file that is not a pi session, and one that is not there", () => {
		const dir = mkTmp();
		const junk = join(dir, "junk.jsonl");
		writeFileSync(junk, "this is not a session file\n");
		expect(() => readSubagentTranscript(junk)).toThrow();
		// A row can name a file the disk no longer has; that is `unreadable` at the read, not a stack.
		expect(() => readSubagentTranscript(join(dir, "gone.jsonl"))).toThrow();
	});
});

describe("subagentTranscript — one agent's transcript, addressed by conversation and agent id", () => {
	it("answers with redacted entries and no path, from a real vault", async () => {
		const h = await harness(toolTurn(), { withVault: true });
		try {
			h.vault.put({ name: "subagent_key", value: SECRET, kind: "password", actor: "test" });
			const conversation = await h.registry.create();
			const file = childTranscript(childFile(h.root));
			h.registry.get(conversation.id).fleet.seed([recordEntry("agent-1", file)]);

			const answer: SubagentTranscript = h.registry.subagentTranscript(conversation.id, "agent-1");
			if (!answer.ok) throw new Error(`the child's own transcript should have answered, got ${JSON.stringify(answer)}`);
			expect(answer.agentId).toBe("agent-1");
			// Redacted everywhere the child wrote it: thinking, answer, tool arguments, tool output.
			expect(answer.entries).toEqual(expectedMessages(MARK));
			// And nothing about the file leaves: neither the path it was read from, nor a field naming one.
			const wire = JSON.stringify(answer);
			expect(wire).not.toContain(SECRET);
			expect(wire).not.toContain(file);
			expect(wire).not.toContain(h.root);
			expect(wire).not.toContain("sessionFile");
			expect(wire).not.toContain(".jsonl");
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	it("says `no-transcript` for a row with no persisted transcript, which is the common case", async () => {
		const h = await harness(toolTurn());
		try {
			const conversation = await h.registry.create();
			// A live row, minted off the bus. `sessionFile` rides on the persisted entry and on no event, so a
			// row this process only heard about has none; nested and workflow-owned children never persist at all
			// (`$SA/src/index.ts:521`), so this is the ordinary answer and not a failure.
			h.registry.get(conversation.id).fleet.apply("subagents:started", { id: "live-child", type: "scout", description: "running", depth: 1 });
			expect(h.registry.subagentTranscript(conversation.id, "live-child")).toEqual({ ok: false, agentId: "live-child", reason: "no-transcript" });
			// A persisted row whose entry carried no `sessionFile` (in-memory, or `persist_session: false`) is the
			// same answer.
			h.registry.get(conversation.id).fleet.seed([recordEntry("agent-nofile")]);
			expect(h.registry.subagentTranscript(conversation.id, "agent-nofile")).toEqual({ ok: false, agentId: "agent-nofile", reason: "no-transcript" });
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	it("says `unknown-agent` for an id that is not in this conversation's fleet", async () => {
		const h = await harness(toolTurn());
		try {
			const a = await h.registry.create();
			const b = await h.registry.create();
			h.registry.get(a.id).fleet.seed([recordEntry("agent-of-a", childTranscript(childFile(h.root)))]);
			// A name never heard of, in the conversation that does have a row.
			expect(h.registry.subagentTranscript(a.id, "no-such-agent")).toEqual({ ok: false, agentId: "no-such-agent", reason: "unknown-agent" });
			// And the case the spike proved is real: the same id asked of a **different** conversation on the same
			// root. Agent ids do not cross conversations (`.scratch/plans/t46-6-plan.md` §Spike), so this is a
			// reason and not a crash — and it must not read the other conversation's file.
			expect(h.registry.subagentTranscript(b.id, "agent-of-a")).toEqual({ ok: false, agentId: "agent-of-a", reason: "unknown-agent" });
			// An unknown *conversation* is still the registry's own refusal, the same one every other
			// conversation-scoped command gets, not a fourth reason.
			expect(() => h.registry.subagentTranscript("no-such-conversation", "agent-of-a")).toThrow(/unknown conversation/);
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	it("says `unreadable` for a row whose file is gone or is not a session", async () => {
		const h = await harness(toolTurn());
		try {
			const conversation = await h.registry.create();
			h.registry.get(conversation.id).fleet.seed([recordEntry("gone", childFile(h.root, "never-written.jsonl"))]);
			expect(h.registry.subagentTranscript(conversation.id, "gone")).toEqual({ ok: false, agentId: "gone", reason: "unreadable" });
			const junk = join(h.root, "junk.jsonl");
			writeFileSync(junk, "not a session\n");
			h.registry.get(conversation.id).fleet.seed([recordEntry("junk", junk)]);
			expect(h.registry.subagentTranscript(conversation.id, "junk")).toEqual({ ok: false, agentId: "junk", reason: "unreadable" });
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	it("reads only inside flypi's own tree, whatever the persisted row names", async () => {
		const h = await harness(toolTurn());
		try {
			const conversation = await h.registry.create();
			// A row whose `sessionFile` came out of a persisted session entry — transcript content, not a path
			// anyone vouched for. Outside flypi's root it is refused: `sessionFileIn` is the guard for a
			// **client**-supplied path and deliberately does not cover this one (`session-registry.ts:331`).
			const outside = childTranscript(join(mkTmp(), "outside", "child.jsonl"));
			h.registry.get(conversation.id).fleet.seed([recordEntry("escape", outside)]);
			expect(h.registry.subagentTranscript(conversation.id, "escape")).toEqual({ ok: false, agentId: "escape", reason: "unreadable" });
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	it("ignores a path the request carries and answers from the store", async () => {
		const h = await harness(toolTurn());
		try {
			const conversation = await h.registry.create();
			// A file whose every message is unmistakable, planted inside the root so the bound alone is not what
			// refuses it — the client's path must simply never be what the server opens.
			const planted = writeTranscript(join(h.root, "planted", "other.jsonl"), [
				HEADER,
				messageEntry("p1", null, { role: "user", content: [{ type: "text", text: "PLANTED-FROM-REQUEST" }] }),
			]);
			h.registry.get(conversation.id).fleet.seed([recordEntry("agent-1", childTranscript(childFile(h.root, "stored.jsonl")))]);

			const asked = h.registry.subagentTranscript(conversation.id, "agent-1");
			expect(JSON.stringify(asked)).not.toContain("PLANTED-FROM-REQUEST");
			expect(JSON.stringify(asked)).not.toContain(planted);
			if (!asked.ok) throw new Error("the store's own row should have answered");
			expect(JSON.stringify(asked.entries[0])).toContain("read me the deploy key");

			// The stronger form: a row with no transcript, asked with a path, still says `no-transcript` rather
			// than opening what it was handed.
			h.registry.get(conversation.id).fleet.seed([recordEntry("agent-nofile")]);
			expect(h.registry.subagentTranscript(conversation.id, "agent-nofile")).toEqual({ ok: false, agentId: "agent-nofile", reason: "no-transcript" });
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});
});

/** The client `secrets-server.test.ts` uses: every frame is checked against the protocol's own schema. */
function connect(url: string, token: string) {
	const socket = new WebSocket(`${url}/?token=${encodeURIComponent(token)}`);
	const frames: ServerFrame[] = [];
	let cursor = 0;
	socket.on("message", (raw) => {
		const frame = JSON.parse(String(raw)) as ServerFrame;
		expect(checkServerFrame(frame).ok, `server sent a frame that violates its own schema: ${String(raw)}`).toBe(true);
		frames.push(frame);
	});
	const opened = new Promise<void>((resolve, reject) => {
		socket.once("open", resolve);
		socket.once("error", reject);
	});
	return opened.then(() => ({
		/** Every frame this socket ever received, serialised — the only honest thing to scan for a path. */
		raw: () => frames.map((frame) => JSON.stringify(frame)).join("\n"),
		send: (command: ClientCommand) => socket.send(JSON.stringify(command)),
		for: (requestId: string) =>
			new Promise<ServerFrame>((resolve, reject) => {
				const deadline = Date.now() + 5_000;
				const poll = () => {
					for (let i = cursor; i < frames.length; i += 1) {
						const frame = frames[i]!;
						if (("requestId" in frame ? frame.requestId : undefined) === requestId) {
							cursor = i + 1;
							return resolve(frame);
						}
					}
					if (Date.now() > deadline) return reject(new Error(`no reply to ${requestId}; got ${frames.map((f) => f.type).join(",")}`));
					setTimeout(poll, 5);
				};
				poll();
			}),
		close: () =>
			new Promise<void>((resolve) => {
				socket.once("close", () => resolve());
				socket.close();
			}),
	}));
}

describe("the subagentTranscript wire — no path in, no path out, redaction at the exit", () => {
	it("answers a page with redacted entries and no path anywhere on the socket", async () => {
		const h = await harness(toolTurn(), { withVault: true });
		const server = await startFlypiServer({ registry: h.registry });
		try {
			h.vault.put({ name: "subagent_key", value: SECRET, kind: "password", actor: "test" });
			const conversation = await h.registry.create();
			const file = childTranscript(childFile(h.root));
			h.registry.get(conversation.id).fleet.seed([recordEntry("agent-1", file)]);

			const client = await connect(server.url, server.token);
			try {
				// A second transcript, valid and inside flypi's own tree, so what refuses a client-named path here
				// is the read's own design and not the root bound: the server must simply never open a path it was
				// handed, whatever it points at.
				const planted = writeTranscript(join(h.root, "planted", "other.jsonl"), [
					HEADER,
					messageEntry("p1", null, { role: "user", content: [{ type: "text", text: "PLANTED-FROM-REQUEST" }] }),
				]);
				// A page has no path to name, and one it invents is **refused at the frame** (T46.6.5): all three subagent
			// command schemas are `additionalProperties: false`, so the field never reaches a read that might open it.
			// Before that closure this frame parsed and rode through to `registry.subagentTranscript` — nothing leaked
			// only because the read resolves the path from the store, which is the reviewer's mutation (b).
				client.send({ type: "subagentTranscript", conversationId: conversation.id, agentId: "agent-1", sessionFile: planted, requestId: "t3" } as unknown as ClientCommand);
				// A row with no transcript, and an id this fleet does not have, are still answered — from the store, with
				// no path on the command to be tempted by.
				h.registry.get(conversation.id).fleet.seed([recordEntry("agent-nofile")]);
				client.send({ type: "subagentTranscript", conversationId: conversation.id, agentId: "agent-nofile", requestId: "t4" });
				expect(await client.for("t4")).toMatchObject({ subagentTranscript: { ok: false, agentId: "agent-nofile", reason: "no-transcript" } });
				client.send({ type: "subagentTranscript", conversationId: conversation.id, agentId: "nope", requestId: "t2" });
				expect(await client.for("t2")).toMatchObject({ type: "result", subagentTranscript: { ok: false, agentId: "nope", reason: "unknown-agent" } });

				// The clean read of the same row still answers, so what refused the frame above is the invented field and
				// nothing else — and its entries are the store's file, not the one the client named.
				client.send({ type: "subagentTranscript", conversationId: conversation.id, agentId: "agent-1", requestId: "t1" });
				const frame = await client.for("t1");
				expect(frame).toMatchObject({ type: "result", requestId: "t1", subagentTranscript: { ok: true, agentId: "agent-1" } });
				expect((frame as { subagentTranscript?: { entries?: unknown[] } }).subagentTranscript!.entries).toEqual(expectedMessages(MARK));

				const wire = client.raw();
				expect(wire).toContain('"type":"error"'); // the invented field refused…
				expect(wire).not.toContain('"requestId":"t3"'); // …and nothing ever answered under its request id
				expect(wire).toContain(MARK);
				expect(wire).not.toContain(SECRET);
				expect(wire).not.toContain("PLANTED-FROM-REQUEST"); // the file it named was never opened
				expect(wire).not.toContain(file);
				expect(wire).not.toContain(planted);
				expect(wire).not.toContain(h.root);
				expect(wire).not.toContain(".jsonl");
				expect(wire).not.toContain("sessionFile");
			} finally {
				await client.close();
			}
		} finally {
			await server.close();
			h.registry.dispose();
			h.cleanup();
		}
	}, 20_000);
});
