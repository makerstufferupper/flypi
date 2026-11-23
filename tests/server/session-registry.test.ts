import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { flypiEventBus } from "../../src/agent/bus.ts";
import { closeFleet, openFleet } from "../../src/agent/fleet.ts";
import type { FlypiSession } from "../../src/agent/runtime.ts";
import { checkServerFrame, type SubagentsFrame } from "../../src/server/protocol.ts";
import { SessionRegistry, type CreateSession } from "../../src/server/session-registry.ts";
import { startMemoryServer } from "../../src/memory/mcp.ts";
import { setDigest } from "../../src/memory/recall.ts";
import { MemoryStore } from "../../src/memory/store.ts";
import { createTempFlypiRoot, sessionFiles, withProviderConfig } from "../helpers/flypi-root.ts";
import { firstEvent, harness, settled, stubCreateSession, toolTurn } from "../helpers/flypi-harness.ts";
import { openTestDb, wordEmbedder } from "../helpers/memory-db.ts";
import { tempConnectedVault } from "../helpers/secret-vault.ts";
import { fauxAssistantMessage, fauxText } from "../helpers/stub-model.ts";

describe("session registry", () => {
	it("creates conversations with ids and session files inside .flypi/sessions (risk 1)", async () => {
		const h = await harness(toolTurn());
		try {
			const a = await h.registry.create();
			const b = await h.registry.create();
			expect(a.id).not.toBe(b.id);
			expect(h.registry.size).toBe(2);
			for (const conversation of [a, b]) {
				expect(conversation.session.sessionFile!.startsWith(join(h.root, ".flypi", "sessions", "/"))).toBe(true);
			}

			// pi writes the file on the first flush, so check it on disk only after a turn.
			void h.registry.prompt(a.id, "go");
			await settled(a.id, h.registry);
			expect(sessionFiles(h.root)).toEqual([a.session.sessionFile!.split("/").pop()!]);

			h.registry.dispose();
			expect(h.disposeCount()).toBe(2);
		} finally {
			h.cleanup();
		}
	});

	it("records every event in the log and fans it out to attached listeners", async () => {
		const h = await harness(toolTurn());
		try {
			const conversation = await h.registry.create();
			const live: { seq: number; type: string }[] = [];
			h.registry.attach(conversation.id, (seq, event) => live.push({ seq, type: event.type }));

			void h.registry.prompt(conversation.id, "go");
			await settled(conversation.id, h.registry);

			const recorded = h.registry.log(conversation.id).replayAfter(0).events.map((entry) => ({ seq: entry.seq, type: (entry.event as { type: string }).type }));
			expect(live.length).toBe(recorded.length);
			// Seqs are assigned once, in order, with no holes — that is what makes resume correct.
			expect(recorded.map((entry) => entry.seq)).toEqual(recorded.map((_entry, index) => index + 1));
			expect(recorded.map((entry) => entry.type)).toContain("tool_execution_end");
			expect(recorded.map((entry) => entry.type)).toContain("agent_settled");
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	it("never evicts a conversation whose turn is still running, and disposes an idle one exactly once", async () => {
		const clock = { now: 0 };
		const h = await harness(toolTurn(), { idleTtlMs: 1000, now: () => clock.now });
		try {
			const conversation = await h.registry.create();
			clock.now = 10_000; // long past the TTL: only "is it running?" can save it now
			const running = h.registry.prompt(conversation.id, "go");
			await firstEvent(conversation.id, h.registry);

			expect(h.sessions[0]!.session.isStreaming).toBe(true);
			expect(h.registry.evictIdle()).toEqual([]);
			expect(h.registry.size).toBe(1);

			await running;
			clock.now = 20_000; // the idle clock restarts at agent_settled, so this is genuinely stale now
			expect(h.registry.evictIdle()).toEqual([conversation.id]);
			expect(h.registry.size).toBe(0);
			expect(h.disposeCount()).toBe(1);

			// Nothing left to dispose, and a second dispose() must not double-fire.
			expect(h.registry.evictIdle()).toEqual([]);
			h.registry.dispose();
			h.registry.dispose();
			expect(h.disposeCount()).toBe(1);
		} finally {
			h.cleanup();
		}
	});

	it("keeps a running session alive with zero clients attached, and evicts only after it settles", async () => {
		const clock = { now: 0 };
		const h = await harness(toolTurn(), { idleTtlMs: 0, now: () => clock.now });
		try {
			const conversation = await h.registry.create();
			// Do not await: this is the "close the tab, the work continues" case.
			const running = h.registry.prompt(conversation.id, "go");
			await new Promise((resolve) => setTimeout(resolve, 5));

			expect(h.sessions[0]!.session.isStreaming).toBe(true);
			expect(h.registry.evictIdle()).toEqual([]);
			expect(h.registry.size).toBe(1);

			await running;
			expect(h.registry.evictIdle()).toEqual([conversation.id]);
			expect(h.disposeCount()).toBe(1);
		} finally {
			h.cleanup();
		}
	});

	it("records that a turn is in flight, and how it ended, for the daemon's run table", async () => {
		const seen: { status: string; seq: number; sessionFile: boolean }[] = [];
		const h = await harness(toolTurn(), {
			onRunStatus: (_id, status, info) => seen.push({ status, seq: info.seq, sessionFile: info.sessionFile !== undefined }),
		});
		try {
			const conversation = await h.registry.create();
			const running = h.registry.prompt(conversation.id, "go");
			await new Promise((resolve) => setTimeout(resolve, 5));
			// Before any of it could reach a client, the record says a turn is in flight: that row is what a
			// process that dies here will come back as `interrupted`.
			expect(seen.map((entry) => entry.status)).toEqual(["running"]);

			await running;
			expect(seen.map((entry) => entry.status)).toEqual(["running", "idle"]);
			// The settling write carries the conversation's own numbering, turn events included — a record of how
			// the turn ended, not a cursor to resume from (see the note in src/server/run-store.ts); and the
			// session file is what maps the record back to a chat the UI can open.
			expect(seen[1]!.seq).toBeGreaterThan(0);
			expect(seen.every((entry) => entry.sessionFile)).toBe(true);
		} finally {
			h.cleanup();
		}
	});

	it("records an abort as the reason a turn stopped", async () => {
		const seen: string[] = [];
		// Slow enough that the abort lands mid-turn rather than after it.
		const h = await harness(toolTurn("this took a while"), { tokensPerSecond: 40, onRunStatus: (_id, status) => seen.push(status) });
		try {
			const conversation = await h.registry.create();
			const running = h.registry.prompt(conversation.id, "go");
			await new Promise((resolve) => setTimeout(resolve, 30));
			await h.registry.abort(conversation.id);
			await running;

			// `aborted` first, and it is the part that survives the settle: the store keeps the reason the turn
			// stopped rather than the blank `idle` that follows it (tests/daemon/runs.test.ts).
			expect(seen).toEqual(["running", "aborted", "idle"]);
		} finally {
			h.cleanup();
		}
	});

	// The settle is written *before* `agent_settled` is pushed, so the row's seq is the last event of the turn
	// and not the settle frame itself. A listener can only see the settle after the push, so the one-seq gap
	// between the two numbers is the whole ordering, and a `markRun` that moved into the listener would erase it.
	it("writes the settle run row one seq before the settle event is recorded", async () => {
		let settleSeq = -1;
		const h = await harness(toolTurn(), {
			onRunStatus: (_id, status, info) => {
				if (status === "idle") settleSeq = info.seq;
			},
		});
		try {
			const conversation = await h.registry.create();
			let settledSeq = 0;
			h.registry.attach(conversation.id, (seq, event) => {
				if (event.type === "agent_settled") settledSeq = seq;
			});
			void h.registry.prompt(conversation.id, "go");
			await settled(conversation.id, h.registry);

			expect(settledSeq).toBeGreaterThan(0);
			expect(settleSeq).toBe(settledSeq - 1);
		} finally {
			h.cleanup();
		}
	});

	it("queues a follow-up instead of interrupting the running turn", async () => {
		// Two long answers: the first is still streaming when the follow-up arrives.
		const h = await harness(
			() => [
				fauxAssistantMessage([fauxText("the first answer streams on for a while")], { timestamp: 0 }),
				fauxAssistantMessage([fauxText("and then the follow-up answer")], { timestamp: 0 }),
			],
			{ tokensPerSecond: 40 },
		);
		try {
			const conversation = await h.registry.create();
			const running = h.registry.prompt(conversation.id, "first");
			await firstEvent(conversation.id, h.registry);

			// No interruption: this resolves once the queued message has been answered.
			await h.registry.prompt(conversation.id, "and then", "followUp");
			await running;

			const text = h.sessions[0]!.session
				.messages.filter((message) => message.role === "assistant")
				.map((message) => (message as { content: { type: string; text?: string }[] }).content.filter((block) => block.type === "text").map((block) => block.text).join(""))
				.join("\n");
			expect(text).toContain("the first answer streams on for a while");
			expect(text).toContain("and then the follow-up answer");
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	it("takes a pasted image to the model and puts a pasted file where the agent can read it", async () => {
		const h = await harness(() => [fauxAssistantMessage([fauxText("seen")], { timestamp: 0 })]);
		try {
			const conversation = await h.registry.create();
			await h.registry.prompt(conversation.id, "what is in these?", "steer", [
				// pi normalizes pasted images (it reads them), so the fixture is a real 1x1 PNG.
				{ name: "shot.png", mimeType: "image/png", data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==" },
				// A pasted file's name is the user's, slashes and all — it must not choose the directory.
				{ name: "../notes.txt", mimeType: "text/plain", data: Buffer.from("the report").toString("base64") },
			]);

			const user = h.sessions[0]!.session.messages.find((message) => message.role === "user") as {
				content: { type: string; text?: string; mimeType?: string }[];
			};
			// Images are the model's input, so they arrive as pi image content next to the text.
			expect(user.content.some((block) => block.type === "image" && block.mimeType === "image/png")).toBe(true);

			// Everything else is written to .flypi/uploads and named by path, so the agent opens it itself.
			const uploads = readdirSync(join(h.root, ".flypi", "uploads"));
			expect(uploads).toHaveLength(1);
			expect(uploads[0]!.endsWith("_notes.txt")).toBe(true);
			const saved = join(h.root, ".flypi", "uploads", uploads[0]!);
			expect(readFileSync(saved, "utf8")).toBe("the report");
			const text = user.content.filter((block) => block.type === "text").map((block) => block.text).join("\n");
			expect(text).toContain("what is in these?");
			expect(text).toContain(`[attached file: ${saved}]`);
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	it("refuses a prompt with neither text nor an attachment", async () => {
		const h = await harness(toolTurn());
		try {
			const conversation = await h.registry.create();
			expect(() => h.registry.prompt(conversation.id, "   ")).toThrow(/needs text or an attachment/);
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	it("does not evict a session that has only just settled", async () => {
		const clock = { now: 1_000 };
		const h = await harness(toolTurn(), { idleTtlMs: 5_000, now: () => clock.now });
		try {
			const conversation = await h.registry.create();
			void h.registry.prompt(conversation.id, "go");
			await settled(conversation.id, h.registry);
			expect(h.registry.evictIdle()).toEqual([]); // settled moments ago: still warm
			expect(h.registry.size).toBe(1);

			clock.now = 6_000;
			expect(h.registry.evictIdle()).toEqual([conversation.id]);
		} finally {
			h.cleanup();
		}
	});

	it("does not evict a conversation that still has a client attached", async () => {
		const h = await harness(toolTurn(), { idleTtlMs: 0, now: () => 1_000_000 });
		try {
			const conversation = await h.registry.create();
			const detach = h.registry.attach(conversation.id, () => {});
			expect(h.registry.evictIdle()).toEqual([]);
			detach();
			expect(h.registry.evictIdle()).toEqual([conversation.id]);
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});
});

describe("session registry: sessions, switching and forks", () => {
	// One session file, one conversation — the mapping the whole UI rests on. A client asking for a session
	// nobody is answering gets a conversation bound to it, and the caller's own conversation is not the price.
	it("opens a session as its own conversation and leaves the one that asked alone", async () => {
		const h = await harness(toolTurn(), { idleTtlMs: 0 });
		try {
			const first = await h.registry.create();
			const target = first.session.sessionFile!;
			// Rebinding is for a session nobody is answering: with the file's own conversation swept, a new
			// conversation is opened for it.
			h.registry.evictIdle();
			const second = await h.registry.create();
			const opened = await h.registry.switchSession(target);

			expect(opened.id).not.toBe(second.id);
			expect(opened.session.sessionFile).toBe(target);
			// And the conversation that asked is still there, untouched, with the session it had.
			expect(h.registry.get(second.id).session.sessionFile).toBe(second.session.sessionFile);
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	// A session another conversation is already answering **is** that conversation. Opening the file again
	// would be a second writer on it, and a transcript frozen at the moment of the switch — the answer on its
	// way would never reach the page that just asked for that session.
	it("hands back the conversation already answering a session, without cutting its turn short", async () => {
		const h = await harness(toolTurn("the answer"), { tokensPerSecond: 20 });
		try {
			const answering = await h.registry.create();
			void h.registry.prompt(answering.id, "a question");
			const other = await h.registry.create();

			const opened = await h.registry.switchSession(answering.session.sessionFile!);
			expect(opened.id).toBe(answering.id);
			expect(answering.session.isIdle).toBe(false); // still mid-turn
			expect(h.disposeCount()).toBe(0); // and nothing was torn down to say so
			// The other conversation is not the one that got disposed either: it keeps its own session.
			expect(h.registry.get(other.id).session.sessionFile).toBe(other.session.sessionFile);

			// Its answer lands in its own log, which is what the page resumes and renders.
			await settled(answering.id, h.registry);
			expect(h.registry.log(answering.id).replayAfter(0).events.some(({ event }) => JSON.stringify(event).includes("the answer"))).toBe(true);
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	// Opening the same file twice must not make a second conversation for it: two would be two writers on one
	// transcript, which is exactly what the exclusive mapping exists to prevent.
	it("opens a session once, however many times it is asked for", async () => {
		const h = await harness(toolTurn());
		try {
			const conversation = await h.registry.create();
			const target = conversation.session.sessionFile!;
			expect((await h.registry.switchSession(target)).id).toBe(conversation.id);
			expect((await h.registry.switchSession(target)).id).toBe(conversation.id);
			expect(h.registry.size).toBe(1);
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	// A turn keeps running with nobody looking, and the sidebar is where that has to be visible: pi's own list
	// cannot say it, so `listSessions` adds the one fact this process knows — whether a conversation here is
	// mid-turn on that file. The stub answers too fast to hold a turn open deterministically, so the live
	// session's own `isIdle` is what is pinned: the mapping from that to the row is the thing under test.
	it("tells the sidebar which sessions have a turn running", async () => {
		const h = await harness(toolTurn());
		try {
			const conversation = await h.registry.create();
			void h.registry.prompt(conversation.id, "go");
			await settled(conversation.id, h.registry);
			const file = conversation.session.sessionFile!;

			Object.defineProperty(conversation.session, "isIdle", { value: false, configurable: true });
			expect((await h.registry.listSessions()).find((session) => session.path === file)?.running).toBe(true);

			Object.defineProperty(conversation.session, "isIdle", { value: true, configurable: true });
			expect((await h.registry.listSessions()).find((session) => session.path === file)?.running).toBe(false);
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	// The address bar names a session by its file name alone (`/sessions/<id>`, ui/lib/route.ts), so the
	// registry resolves a bare name inside its own dir — and `..` in one still stops at the same wall.
	it("opens a session named by file name alone, and refuses one that climbs out of the sessions dir", async () => {
		const h = await harness(toolTurn());
		try {
			const conversation = await h.registry.create();
			const file = conversation.session.sessionFile!;
			expect((await h.registry.switchSession(file.split("/").pop()!)).session.sessionFile).toBe(file);
			await expect(h.registry.switchSession("../elsewhere.jsonl")).rejects.toThrow(/not inside/);
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	it("refuses a session path outside .flypi/sessions", async () => {
		const h = await harness(toolTurn());
		try {
			await expect(h.registry.switchSession(join(h.root, "elsewhere.jsonl"))).rejects.toThrow(/not inside/);
			await expect(h.registry.deleteSession(join(h.root, "elsewhere.jsonl"))).rejects.toThrow(/not inside/);
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	it("deletes a session file, forgets only the conversation that was showing it, and leaves the others running", async () => {
		const h = await harness(toolTurn());
		try {
			const target = await h.registry.create();
			const other = await h.registry.create();
			const path = target.session.sessionFile!;
			void h.registry.prompt(target.id, "go");
			await settled(target.id, h.registry);
			// pi writes on the first flush, so the file only exists after a turn — that is the one being deleted.
			expect(existsSync(path)).toBe(true);

			await h.registry.deleteSession(path);
			expect(existsSync(path)).toBe(false);
			expect(h.registry.size).toBe(1);
			expect(h.disposeCount()).toBe(1); // exactly once, and only for the conversation that held it
			expect(() => h.registry.get(target.id)).toThrow(/unknown conversation/);
			expect(h.registry.get(other.id)).toBeTruthy();
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	it("refuses to delete a session whose turn is still running, rather than losing the work", async () => {
		const h = await harness(toolTurn());
		try {
			const conversation = await h.registry.create();
			const path = conversation.session.sessionFile!;
			const running = h.registry.prompt(conversation.id, "go");
			await firstEvent(conversation.id, h.registry);

			await expect(h.registry.deleteSession(path)).rejects.toThrow(/mid-turn/);
			await running;
			expect(existsSync(path)).toBe(true);
			expect(h.registry.get(conversation.id)).toBeTruthy();
			// Once the turn is over, the same call works.
			await h.registry.deleteSession(path);
			expect(existsSync(path)).toBe(false);
			expect(h.disposeCount()).toBe(1);
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	it("a session file that is already gone is an error, not a silent success", async () => {
		const h = await harness(toolTurn());
		try {
			await expect(h.registry.deleteSession(join(h.root, ".flypi", "sessions", "gone.jsonl"))).rejects.toThrow(/ENOENT/);
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	it("a chat enters the list when its first message is sent, not before", async () => {
		const h = await harness(toolTurn());
		try {
			const conversation = await h.registry.create();
			const path = conversation.session.sessionFile!;
			// pi writes a session on its first entry: a chat you have only started has nothing to list.
			expect(await h.registry.listSessions()).toEqual([]);
			// The first message is what the client uses as its cue to ask again, so by the time that event
			// reaches a listener the file has to be there.
			const firstUserMessage = new Promise<void>((resolve) => {
				const detach = h.registry.attach(conversation.id, (_seq, event) => {
					if (event.type === "message_end" && event.message.role === "user") {
						detach();
						resolve();
					}
				});
			});
			void h.registry.prompt(conversation.id, "go");
			await firstUserMessage;
			const listed = await h.registry.listSessions();
			expect(listed.map((session) => session.path)).toEqual([path]);
			const row = listed.find((session) => session.path === path)!;
			expect(row.firstMessage).toBe("go");
			expect(row.messageCount).toBeGreaterThan(0);
			await settled(conversation.id, h.registry);
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	it("forks a conversation at one of its answers, and carries nothing after it", async () => {
		const h = await harness(toolTurn("first answer"));
		try {
			const source = await h.registry.create();
			// What the UI holds for each answer: the seq its message_end arrived on. That is the only
			// handle it has, and fork() has to resolve it back to the right message.
			const answers = new Map<string, number>();
			h.registry.attach(source.id, (seq, event) => {
				if (event.type !== "message_end" || event.message.role !== "assistant") return;
				const [text] = spokenText([event.message]);
				if (text) answers.set(text, seq);
			});

			void h.registry.prompt(source.id, "first");
			await settled(source.id, h.registry);
			h.sessions[0]!.stub.append(toolTurn("second answer")());
			void h.registry.prompt(source.id, "second");
			await settled(source.id, h.registry);
			const firstAnswer = answers.get("first answer");
			expect(firstAnswer, "the first answer never reached a listener").toBeTruthy();

			const forked = await h.registry.fork(source.id, firstAnswer!);
			expect(forked.id).not.toBe(source.id);
			expect(forked.session.sessionFile).not.toBe(source.session.sessionFile);
			// The fork ends at the answer it was forked from; the second prompt never happened in it.
			expect(spokenText(forked.session.messages)).toEqual(["first", "first answer"]);
			// …and the source is untouched: still its own file, still its whole transcript.
			expect(spokenText(h.registry.get(source.id).session.messages)).toEqual(["first", "first answer", "second", "second answer"]);
			expect(h.registry.get(source.id).session.sessionFile).toBe(source.session.sessionFile);
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	it("refuses to fork from a prompt, or from a seq that carried no message", async () => {
		const h = await harness(toolTurn());
		try {
			const source = await h.registry.create();
			let promptSeq = 0;
			h.registry.attach(source.id, (seq, event) => {
				if (event.type === "message_end" && event.message.role === "user") promptSeq = seq;
			});
			void h.registry.prompt(source.id, "go");
			await settled(source.id, h.registry);

			await expect(h.registry.fork(source.id, promptSeq)).rejects.toThrow(/starts from an answer/);
			await expect(h.registry.fork(source.id, 999)).rejects.toThrow(/no message at seq 999/);
			expect(h.registry.size).toBe(1); // neither attempt opened a conversation
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});

	/** user + assistant text in transcript order — what a fork is expected to carry. */
	function spokenText(messages: readonly unknown[]): string[] {
		return (messages as { role?: string; content?: unknown }[])
			.filter((message) => message.role === "user" || message.role === "assistant")
			.map((message) =>
				(Array.isArray(message.content) ? message.content : [])
					.filter((part: { type?: string }) => part?.type === "text")
					.map((part: { text?: string }) => part.text ?? "")
					.join(""),
			)
			.filter(Boolean);
	}

	it("without an injected model it uses .flypi/agent config and the real pi runtime", async () => {
		// The production wiring: credential from the isolated auth.json, model from models.json.
		const root = withProviderConfig(createTempFlypiRoot(), undefined, { lmstudio: { type: "api_key", key: "local" } });
		const registry = new SessionRegistry({ root });
		try {
			const conversation = await registry.create();
			expect(conversation.session.model).toMatchObject({ provider: "lmstudio", id: "qwen3" });
		} finally {
			registry.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	});

	// The sidebar's model selector asks for this, so it decides whether the UI offers 1 model or 1.5k.
	it("lists only the models whose provider has a credential", async () => {
		const root = createTempFlypiRoot();
		writeFileSync(join(root, ".flypi", "agent", "settings.json"), JSON.stringify({ defaultProvider: "configured", defaultModel: "has-a-key" }));
		writeFileSync(
			join(root, ".flypi", "agent", "models.json"),
			JSON.stringify({
				providers: {
					configured: { baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", apiKey: "sk-local", models: [{ id: "has-a-key", input: ["text", "image"] }] },
					"no-credential": { baseUrl: "http://127.0.0.1:1/v1", api: "openai-completions", models: [{ id: "needs-a-key" }] },
				},
			}),
		);
		const registry = new SessionRegistry({ root });
		try {
			const conversation = await registry.create();
			const debug = await registry.debugInfo(conversation.id);
			// `input` rides through unchanged: it is the field pi-ai itself uses to decide whether an image
			// reaches the provider, and the chat needs it to warn about a paste the model will never see.
			expect(debug.models).toEqual(expect.arrayContaining([{ provider: "configured", modelId: "has-a-key", input: ["text", "image"] }]));
			expect(debug.models.some((model) => model.provider === "no-credential")).toBe(false);
			// The current model is reported whether or not its provider is available, so the selector can
			// still show what the session is actually running.
			expect(debug.model).toEqual({ provider: "configured", modelId: "has-a-key", input: ["text", "image"] });
		} finally {
			registry.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	});

	// The Phase 4 gate asks for the injected block to be visible in the debug panel (docs/memory.md).
	// Everything here is real: a live memory server, flypi's own recall extension, the registry's debug
	// snapshot. Since C2 the block is a session entry of its own, so the panel is not the only place it can
	// appear — but it is the only place the *visible* conversation can show what was recalled at all.
	it("shows the memory block the turn actually injected", async () => {
		const store = new MemoryStore(openTestDb(), wordEmbedder());
		await store.addMemory({ kind: "preference", body: "the package manager is pnpm, never npm", origin_class: "owner", session_kind: "interactive", actor: "test" });
		const memory = await startMemoryServer({ store, token: "registry-debug-token" });
		const h = await harness(() => [fauxAssistantMessage([fauxText("pnpm")], { timestamp: 0 })], {
			memoryMcp: { url: memory.url, token: "registry-debug-token" },
		});
		try {
			const conversation = await h.registry.create();
			expect((await h.registry.debugInfo(conversation.id)).memoryBlock).toBeNull();

			void h.registry.prompt(conversation.id, "which package manager do we use?");
			await settled(conversation.id, h.registry);
			const block = (await h.registry.debugInfo(conversation.id)).memoryBlock;
			expect(block).toContain("<relevant_memories>");
			expect(block).toContain("#1 (preference): the package manager is pnpm, never npm");

			// C2 (docs/prompt-cache.md Phase 4.7): the block is in the session file now — that is what lets a
			// later turn replay its bytes instead of re-paying them at the turn boundary. It is an entry of its
			// own, tagged and `display: false`, so it is findable as what it is and never mistaken for speech.
			const file = readFileSync(conversation.session.sessionFile!, "utf8");
			const entry = JSON.parse(file.split("\n").find((line) => line.includes("flypi-memory-block"))!);
			// `details.digest` is in the file too, and the reopen gate reads it: a reopened session that lost its
			// details would re-inject a set this conversation already paid for, quietly. Pinned to the digest of
			// the one row that turn retrieved, so a pi change that stops persisting `details` fails here.
			expect(entry).toMatchObject({
				type: "custom_message",
				customType: "flypi-memory-block",
				display: false,
				details: { digest: setDigest([1]) },
			});

			// Opening another session is a different conversation: no leftover block from the one before, and
			// the conversation that produced the first block keeps its own. The new session's extension must
			// not quietly disarm recall either: the panel fills up with the block this turn really injected.
			const other = await h.registry.switchSession(join(h.root, ".flypi", "sessions", "nobody-holds-this.jsonl"));
			expect(other.id).not.toBe(conversation.id);
			expect((await h.registry.debugInfo(other.id)).memoryBlock).toBeNull();
			// And the first conversation is untouched by the second being opened.
			expect((await h.registry.debugInfo(conversation.id)).memoryBlock).toContain("<relevant_memories>");

			// Rebinding the session must not quietly disarm recall: the new session's extension reports
			// again, and the panel fills up with the block this turn really injected.
			void h.registry.prompt(other.id, "which package manager do we use?");
			await settled(other.id, h.registry);
			expect((await h.registry.debugInfo(other.id)).memoryBlock).toContain("<relevant_memories>");
		} finally {
			h.registry.dispose();
			h.cleanup();
			await memory.close();
		}
	});

	it("an unknown conversation id is an error, not a silent no-op", () => {
		const registry = new SessionRegistry({ root: createTempFlypiRoot() });
		expect(() => registry.get("nope")).toThrow(/unknown conversation/);
		expect(() => registry.setThinkingLevel("nope", "low")).toThrow(/unknown conversation/);
	});

	it("setModel and setThinkingLevel apply to the conversation's session", async () => {
		const h = await harness(toolTurn());
		try {
			const conversation = await h.registry.create();
			await h.registry.setModel(conversation.id, "flypi-stub", "stub");
			expect(conversation.session.model?.id).toBe("stub");
			await expect(h.registry.setModel(conversation.id, "flypi-stub", "nope")).rejects.toThrow(/is not available/);
			h.registry.setThinkingLevel(conversation.id, "low");
			expect(conversation.session.thinkingLevel).toBe("low");
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});
});

/**
 * The conversation's fleet store (T46.4.5): when it opens, what it is seeded from, and when it stops routing.
 *
 * The order is the substance of this section. `subagents:ready` is emitted inside the first `session_start`
 * (`$SA/src/index.ts:847`), and `session_start` is emitted while the session is being created — so a store
 * opened *after* `createSession` misses the only announcement that conversation ever makes, and availability
 * resolves to `unavailable` for a conversation that **does** have the extension. Nothing downstream notices:
 * the panel would just say the fleet cannot be read here.
 */
describe("the conversation's fleet store", () => {
	/**
	 * The stub `createSession` with one thing added: this conversation emits `subagents:ready` on its own bus
	 * view **while its session is being created**, which is where `@tintinweb/pi-subagents` emits it — inside
	 * the first `session_start` (`$SA/src/index.ts:847`), which `createFlypiSession` fires from
	 * `bindExtensions` (`src/agent/runtime.ts:277`). `after` is the hook for a test that wants to hand back a
	 * session missing something a real one has, or to stamp something onto it; it is handed the conversation id
	 * too, which is the only way a stub can emit on this conversation's own bus view.
	 */
	function announcing(root: string, authPath: string, after: (session: FlypiSession, conversationId: string) => void = () => {}): CreateSession {
		const inner = stubCreateSession(root, () => [fauxAssistantMessage([fauxText("done")], { timestamp: 0 })], { authPath });
		return async (options) => {
			flypiEventBus().view(options.conversationId).emit("subagents:ready", {});
			const session = await inner(options);
			after(session, options.conversationId);
			return session;
		};
	}

	/** A checkout with the credentials isolated the way `harness()` isolates them (risk 1). */
	function isolatedRoot(): string {
		const root = createTempFlypiRoot();
		writeFileSync(join(root, ".flypi", "agent", "auth.json"), "{}\n");
		return root;
	}

	// The race this sub-task exists for. A store opened after `createSession` is a store that was not listening
	// for the one announcement this conversation makes, and the answer it gives afterwards is not “I do not
	// know” but “there is no extension here” — for a conversation that has it.
	it("is open before the session is created, so the `:ready` of `session_start` is not lost", async () => {
		const root = isolatedRoot();
		const registry = new SessionRegistry({ root, createSession: announcing(root, join(root, ".flypi", "agent", "auth.json")) });
		try {
			const conversation = await registry.create();
			expect(registry.fleetSnapshot(conversation.id).availability).toBe("available");
		} finally {
			registry.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	}, 20_000);

	it("reopens a session holding the fleet its own persisted entries recorded", async () => {
		const h = await harness(toolTurn());
		try {
			const first = await h.registry.create();
			// A turn first: pi writes the session file on its first message, so a conversation that never spoke
			// has no file to reopen (`listSessions` says the same thing about a chat you have only started).
			void h.registry.prompt(first.id, "go");
			await settled(first.id, h.registry);
			// What the extension leaves behind for a finished top-level agent, verbatim bar the ids
			// (`$SA/src/agent-record-entry.ts:25-45`), written into this conversation's own session.
			first.session.sessionManager.appendCustomEntry("subagents:record", {
				id: "agent-finished",
				type: "general-purpose",
				description: "read SPIKE.md",
				status: "completed",
				result: "SPIKE.md names three files",
				startedAt: 1_764_000_000_000,
				completedAt: 1_764_000_012_000,
				handle: "@scout",
			});
			const file = first.session.sessionFile!;
			h.registry.dispose();

			// A conversation that has a history is a conversation whose fleet is already written down: the rows
			// come from `reconstruct`, because no `:started` is going to re-arrive for an agent that finished in
			// the previous process.
			const reopened = await h.registry.switchSession(file);
			expect(reopened.id).not.toBe(first.id);
			expect(h.registry.fleetSnapshot(reopened.id).agents["agent-finished"]).toMatchObject({
				status: "completed",
				description: "read SPIKE.md",
				result: "SPIKE.md names three files",
				handle: "@scout",
			});
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	}, 20_000);

	it("opens a fleet for a session with no session manager to reconstruct from", async () => {
		// A stub session that never had a `SessionManager` on it: seeding is then a no-op rather than a TypeError
		// taken while the conversation is being built, which is the only moment where nothing could catch it.
		// The real manager goes back as soon as the conversation exists, so the session underneath is still
		// disposable — pi's own `dispose()` reads its `SessionManager`.
		let restore: (() => void) | undefined;
		const root = isolatedRoot();
		const registry = new SessionRegistry({
			root,
			createSession: announcing(root, join(root, ".flypi", "agent", "auth.json"), (session) => {
				const manager = session.sessionManager;
				Object.defineProperty(session, "sessionManager", { value: undefined, configurable: true });
				restore = () => Object.defineProperty(session, "sessionManager", { value: manager, configurable: true });
			}),
		});
		try {
			const conversation = await registry.create();
			restore!();
			// The `:ready` still counted — the store was open — and the fleet it reconstructs is simply empty.
			expect(registry.fleetSnapshot(conversation.id)).toEqual({ availability: "available", agents: {} });
		} finally {
			restore?.();
			registry.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	}, 20_000);

	it("stops routing the fleet once the conversation is torn down", async () => {
		const h = await harness(toolTurn());
		try {
			const conversation = await h.registry.create();
			const frames: unknown[] = [];
			h.registry.attachUi(conversation.id, (frame) => frames.push(frame));
			h.registry.dispose();

			// After teardown an emit for that conversation routes nowhere: nothing throws, no row is folded in,
			// and no push window is armed — so nothing arrives behind it either.
			expect(() => flypiEventBus().view(conversation.id).emit("subagents:started", { id: "late", type: "general-purpose", description: "after teardown" })).not.toThrow();
			flypiEventBus().view(conversation.id).emit("subagents:ready", {});
			await new Promise((resolve) => setTimeout(resolve, 400)); // past the 250 ms window a changed row arms
			expect(frames).toEqual([]);
			expect(() => h.registry.fleetSnapshot(conversation.id)).toThrow(/unknown conversation/);
		} finally {
			h.cleanup();
		}
	}, 20_000);

	// A `createSession` that throws is a conversation that never was: it never reaches the map, so no teardown
	// will ever reach `closeFleet` for it. The store `bind` opened before the create is then the one thing left
	// routing an id nothing answers, and every retry of the failed `newSession`/`switchSession`/`fork` — a bad
	// model, a missing credential — leaves another one for the life of the process.
	it("drops the fleet store when the session it was opened for was never created", async () => {
		const root = isolatedRoot();
		let orphaned: string | undefined;
		const registry = new SessionRegistry({
			root,
			createSession: async (options) => {
				orphaned = options.conversationId;
				// What the extension would say for a conversation whose session is about to fail. The row it
				// mints is the marker that shows whether the store behind this id outlived the throw.
				flypiEventBus().view(options.conversationId).emit("subagents:started", { id: "orphan", type: "general-purpose", description: "the create threw" });
				throw new Error("no credential for the model you asked for");
			},
		});
		try {
			await expect(registry.create()).rejects.toThrow(/no credential/);
			expect(registry.size).toBe(0);
			expect(() => registry.fleetSnapshot(orphaned!)).toThrow(/unknown conversation/);
			// And the store itself is gone rather than merely unreadable through the registry: what `openFleet`
			// hands back for that id now is a fresh one, so the row above is nobody's fleet.
			const fresh = openFleet(orphaned!, { push: () => {} });
			expect(fresh.snapshot()).toEqual({ availability: "unknown", agents: {} });
			closeFleet(orphaned!);
		} finally {
			registry.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	}, 20_000);

	it("re-arms availability when the extensions are reloaded", async () => {
		const h = await harness(toolTurn());
		try {
			const conversation = await h.registry.create();
			flypiEventBus().view(conversation.id).emit("subagents:ready", {});
			expect(h.registry.fleetSnapshot(conversation.id).availability).toBe("available");

			// A reload re-binds the extensions (`reloadExtensions`' own comment), which re-emits `session_start`
			// and so re-arrives at `:ready`. The store has to ask the question again rather than hold the old
			// answer through a reload that could have taken the extension away — or brought it.
			await h.registry.reloadExtensions();
			expect(h.registry.fleetSnapshot(conversation.id).availability).toBe("unknown");

			// And the window it just opened is a live one: the announcement that follows the rebind answers it.
			flypiEventBus().view(conversation.id).emit("subagents:ready", {});
			expect(h.registry.fleetSnapshot(conversation.id).availability).toBe("available");
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	}, 20_000);

	// The order inside `reloadExtensions`, and the only test that tells the two orders apart. A real reload
	// re-binds the extensions, and the `session_start` that re-emits is what re-arrives at `subagents:ready`
	// (`$SA/src/index.ts:847`) — so the announcement lands **during** the awaits, and the store has to have
	// reopened its window before them. Rearm afterwards and the answer is already behind the store: availability
	// is `unknown` when the reload returns and `unavailable` 5 s later, about a conversation that reloaded fine.
	it("re-arms availability **before** the reload that re-announces the extension", async () => {
		const root = isolatedRoot();
		const registry = new SessionRegistry({
			root,
			createSession: announcing(root, join(root, ".flypi", "agent", "auth.json"), (session, conversationId) => {
				// The re-announcement a rebind actually produces, stamped onto both calls so it arrives whichever
				// half of the reload emits it. The real methods still run underneath.
				const announce = () => flypiEventBus().view(conversationId).emit("subagents:ready", {});
				const reload = session.reload.bind(session);
				const bindExtensions = session.bindExtensions.bind(session);
				Object.defineProperty(session, "reload", {
					value: async () => {
						announce();
						return reload();
					},
					configurable: true,
				});
				Object.defineProperty(session, "bindExtensions", {
					value: async (bindOptions: Parameters<FlypiSession["bindExtensions"]>[0]) => {
						announce();
						return bindExtensions(bindOptions);
					},
					configurable: true,
				});
			}),
		});
		try {
			const conversation = await registry.create();
			expect(registry.fleetSnapshot(conversation.id).availability).toBe("available");
			await registry.reloadExtensions();
			expect(registry.fleetSnapshot(conversation.id).availability).toBe("available");
		} finally {
			registry.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	}, 20_000);

	// A conversation with no page on it is the common case — every tab-backgrounded chat, and ten of them means
	// ten frames per `reloadExtensions()` arriving with nobody attached. The frame is invisible when there is no
	// listener (that is the guard), so what is counted here is the one thing the push closure does before it has
	// anything to hand over: it re-reads the store's snapshot. Zero reads is "no frame was built for nobody".
	it("pushes a fleet frame only to a conversation somebody is watching", async () => {
		const h = await harness(toolTurn());
		try {
			const conversation = await h.registry.create();
			const reads = vi.spyOn(conversation.fleet, "snapshot");
			const frames: SubagentsFrame[] = [];
			expect(conversation.uiListeners.size).toBe(0);

			flypiEventBus().view(conversation.id).emit("subagents:started", { id: "unwatched", type: "general-purpose", description: "nobody is attached" });
			await new Promise((resolve) => setTimeout(resolve, 400)); // past the 250 ms window a changed row arms
			expect(reads).not.toHaveBeenCalled();
			expect(frames).toEqual([]);

			// The same push, with a socket on the channel: the frame carries the fleet it read.
			const detach = h.registry.attachUi(conversation.id, (frame) => {
				if (frame.type === "subagents") frames.push(frame);
			});
			flypiEventBus().view(conversation.id).emit("subagents:started", { id: "watched", type: "general-purpose", description: "a page is attached" });
			await new Promise((resolve) => setTimeout(resolve, 400));
			detach();
			reads.mockRestore();
			expect(frames).toHaveLength(1);
			expect(frames[0]).toMatchObject({ type: "subagents", conversationId: conversation.id, agents: { watched: { description: "a page is attached" } } });
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	}, 20_000);

	// The reason the redaction lives in `snapshot()` rather than at either exit (T46.4.6): there are two of
	// them. The resource answers with `fleetSnapshot`, and the push closure re-reads the store rather than
	// carrying rows of its own, so one call covers both — and one assertion each is what says so. A
	// redaction bolted to the frame builder would answer the resource in plaintext, and one bolted to the
	// reader would push plaintext to every page following the fleet.
	it("hands the redacted text to both exits, the snapshot read and the pushed frame", async () => {
		// The vault is opened the way the daemon opens its own (`src/daemon/index.ts:156`, before the
		// registry exists), because `redactSecrets` pulls its values from that wiring and from nothing else
		// (`src/secrets/vault.ts:394`). No wiring, no redaction — plan D12 and risk R2.
		const held = tempConnectedVault();
		const secret = "sk-fleet-4f9c21ab7d30";
		held.vault.put({ name: "fleet_api_key", value: secret, kind: "password", actor: "test" });
		const h = await harness(toolTurn());
		let detach: (() => void) | undefined;
		try {
			const conversation = await h.registry.create();
			const frames: SubagentsFrame[] = [];
			detach = h.registry.attachUi(conversation.id, (frame) => {
				if (frame.type === "subagents") frames.push(frame);
			});
			flypiEventBus().view(conversation.id).emit("subagents:started", { id: "quoting", type: "general-purpose", description: `read the deploy log for ${secret}` });
			await new Promise((resolve) => setTimeout(resolve, 400)); // past the 250 ms window a changed row arms
			const said = "read the deploy log for [secret:fleet_api_key]";
			expect(frames).toHaveLength(1);
			expect(frames[0]!.agents["quoting"]!.description).toBe(said);
			expect(h.registry.fleetSnapshot(conversation.id).agents["quoting"]!.description).toBe(said);
			expect(JSON.stringify(frames[0])).not.toContain(secret);
			expect(JSON.stringify(h.registry.fleetSnapshot(conversation.id))).not.toContain(secret);
		} finally {
			detach?.();
			h.registry.dispose();
			h.cleanup();
			held.dispose();
		}
	}, 20_000);

	// T46.6.1b: the row's `sessionFile` is a store field. `subagentTranscript` resolves conversation + agent id
	// → row → path **server-side** (`87d190f`), so the page has no use for it and one projection drops it where a
	// row becomes wire bytes. Both exits are asserted because both reach a browser, and the store is asserted
	// because the transcript read still opens the file the row names.
	it("keeps a row's sessionFile in the store and off the snapshot answer and the pushed frame", async () => {
		const h = await harness(toolTurn());
		let detach: (() => void) | undefined;
		try {
			const conversation = await h.registry.create();
			const hostPath = "/home/operator/.pi/agent/sessions/--home-operator-ws-project--/2026-11-19T16-05-45-430Z_01a1f48e.jsonl";
			// The one route a row has to a path: a persisted `subagents:record` entry (`reconstruct`, no event carries one).
			conversation.fleet.seed([{ type: "custom", customType: "subagents:record", data: { id: "pathed", type: "scout", status: "completed", startedAt: 1, completedAt: 2, sessionFile: hostPath } }]);
			// The store keeps it — `subagentTranscript` opens exactly this string.
			expect(conversation.fleet.snapshot().agents["pathed"]!.sessionFile).toBe(hostPath);
			// The snapshot answer does not carry it.
			const answer = JSON.stringify(h.registry.fleetSnapshot(conversation.id));
			expect(answer).toContain("pathed"); // control: the row is on the wire, the path is not
			expect(answer).not.toContain(hostPath);
			expect(answer).not.toContain("sessionFile");
			// Nor does the pushed frame: the same rows out of the same store, a different route to the page.
			const frames: SubagentsFrame[] = [];
			detach = h.registry.attachUi(conversation.id, (frame) => {
				if (frame.type === "subagents") frames.push(frame);
			});
			flypiEventBus().view(conversation.id).emit("subagents:started", { id: "later", type: "general-purpose", description: "a page is attached" });
			await new Promise((resolve) => setTimeout(resolve, 400)); // past the 250 ms window a changed row arms
			expect(frames).toHaveLength(1);
			expect(frames[0]!.agents["pathed"]).toBeTruthy(); // control, as above
			const pushed = JSON.stringify(frames[0]);
			expect(pushed).not.toContain(hostPath);
			expect(pushed).not.toContain("sessionFile");
			// And the frame that stays silent about the path is still a frame the protocol accepts.
			expect(checkServerFrame(frames[0]).ok, JSON.stringify(frames[0])).toBe(true);
		} finally {
			detach?.();
			h.registry.dispose();
			h.cleanup();
		}
	}, 20_000);

	it("refuses to answer a fleet snapshot with no conversation to read", async () => {
		const h = await harness(toolTurn());
		try {
			// The command schema makes the id required, so this is the typed caller that skipped it — and the
			// one thing this reader must not do is guess a conversation, which is the bug the resource is here
			// to avoid having.
			expect(() => h.registry.fleetSnapshot()).toThrow(/needs a conversation id/);
			expect(() => h.registry.fleetSnapshot("never-opened")).toThrow(/unknown conversation/);
		} finally {
			h.registry.dispose();
			h.cleanup();
		}
	});
});
