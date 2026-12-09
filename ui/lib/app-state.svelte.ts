/**
 * All of the UI's state, and every command it can send, in one class with no DOM in it.
 *
 * The page holds **one chat per session**, and each chat is bound to exactly one server-side conversation
 * for as long as the page lives: opening another session never rebinds this one, and a background turn keeps
 * streaming into its own chat. That 1:1 mapping is the whole design — a single global transcript was what let
 * one session's answer land in another's chat and what made a row click look like it killed a turn.
 *
 * `App.svelte` renders this; the UI tests drive it with a fake transport and assert the DOM that comes out.
 * The transcript is never held twice: it is the reducer's output per chat, and a reconnect replays each
 * chat's own log through the same `applyEvent` the live stream uses (docs/protocol.md).
 */
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import type { FlypiAttachment } from "../../src/shared/attachments.ts";
import { emptyTranscript, applyEvent, type Transcript } from "../../src/shared/transcript.ts";
import { applyPerfEvent, emptyPerf, hasMeasurement, type Perf } from "../../src/shared/metrics.ts";
import { loadLastAnswer, forgetLastAnswer, modelName, saveLastAnswer } from "./last-answer.ts";
import { fleetRowById, openable } from "./fleet-view.ts";
import type { FleetControl, FleetControlVerb, FleetTranscriptRead } from "./fleet-view.ts";
import type { ClientCommand, ConfigFileEdit, ConfigSnapshot, DebugInfo, DefaultsEdit, EndpointEdit, ExtensionUiFrame, McpEdit, McpStatusSnapshot, MemoryEdit, MemorySnapshot, PackagesSnapshot, PiVersions as PiVersionsSnapshot, SchedulerSnapshot, SecretEdit, SecretsSnapshot, ServerFrame, SessionSummary, SubagentAgentsSnapshot, SubagentsSnapshot } from "../../src/server/protocol.ts";
import type { ResourceName } from "../../src/shared/resources.ts";
import type { View } from "./route.ts";
import type { FlypiThinkingLevel } from "../../src/agent/runtime.ts";
import type { Transport } from "./client.ts";

/** One session's chat, and the pi conversation answering it — one of each, for the chat's whole life. */
interface Chat {
	/** Local identity, stable across a rebind: a restart gives the session a new conversation id, not a new chat. */
	id: string;
	/** The server-side conversation this chat is bound to. Changes only when the old one is forgotten. */
	conversationId: string;
	/** The session file, when the server has one. A conversation pi has not written yet has none. */
	sessionPath?: string;
	transcript: Transcript;
	metrics: Perf;
	/** The model `metrics.last` was measured on — a rate describes a model, and this is part of the number. */
	measuredOn: string | null;
	/** The model this conversation answers on, as the app last heard it. */
	modelInUse: string | null;
	debug?: DebugInfo;
	/** This conversation's subagents, as the snapshot it asked for and the frames it pushed last showed them. */
	fleet?: SubagentsSnapshot;
	/**
	 * What each fleet row the operator opened has answered, keyed by agent id — the drilldown's whole state
	 * (T46.6.2). A closed row keeps its read, so opening it again shows what came back and asks for nothing; a
	 * row that was never opened has no entry at all, which is what keeps a fetch off the collapsed ones.
	 */
	fleetTranscripts?: Record<string, FleetTranscriptRead>;
	/**
	 * What each row's control last did, keyed by agent id (T46.6.3): pending, then the host's answer.
	 *
	 * This is the **only** place a control's effect is recorded, and it records the control, never the agent:
	 * a row's `status` comes from fleet frames and nothing here rewrites it. A real stop takes 628 ms to
	 * unwind and up to the 5 s settle bound (`.scratch/live/t46-6-spike.md`), so a row repainted as stopped at
	 * the click would be lying for the whole of that window — and `settled: false` would leave it lying.
	 */
	fleetControls?: Record<string, FleetControl>;
	/** Set when the daemon says a turn in this session was cut short by a restart. */
	interruptedAt?: string;
	extensionNotes: { message: string; level: string }[];
	extensionDialog?: ExtensionUiFrame;
	/** What is typed in the box but not sent. It belongs to the session, not to the page. */
	draft: string;
	attachments: FlypiAttachment[];
	/** The seq of the last event applied here — this chat's own resume cursor. */
	lastSeq: number;
	/** Whether this chat has asked for the session list since it was bound. */
	rowRequested: boolean;
	/** A recovery is in flight: this chat's conversation id is dead and is being reopened by path. */
	rebinding: boolean;
	/** The last thing the server said went wrong *about this chat*, so a background failure is not the active chat's. */
	error?: string;
	/**
	 * A turn finished in this chat while it was not the one on screen. Cleared when it is opened; shown as
	 * the row's unread marker. A turn in the chat you are looking at is not unread — you watched it happen.
	 */
	unread?: boolean;
}

/** What a finished turn looks like to the page's notifications (ui/lib/notify.ts). */
export interface SettledTurn {
	chatId: string;
	sessionPath?: string;
	/** Was this the chat on screen when it finished? */
	active: boolean;
	/** The session's own name or first message, else its file name. */
	title: string;
	/** The last thing it said, shortened for a notification body. */
	preview: string;
}

/** What a binding request is for. `replace` rebinds a chat that has no session file to reopen. */
type BindTarget = { kind: "new"; replace?: string } | { kind: "open" } | { kind: "fork" };

const EMPTY_TRANSCRIPT = emptyTranscript();
const EMPTY_PERF = emptyPerf();

/**
 * How long the page waits for one subagent's transcript before it says nothing answered (T46.6.2).
 *
 * The read owes no frame: `subagentTranscript` is a resource read through the same dispatcher as `subagents`,
 * and that one has no ack and no replay-finished event (§T46.5.4), so a read that never came back would leave
 * the row saying "reading…" for the rest of the session. The page owns the bound, exactly as plan decision 8
 * says it owns the control timeouts. Ten seconds is the order the house already treats as a slow-but-legal round
 * trip — the MCP probe's own wait, which is why its button cannot be pressed twice into ten seconds — and it is
 * clear of the 5 s fleet-discovery window, so a slow answer is never announced as a lost one. The server's half
 * is a local file open, so in practice this wait is never what you are waiting for.
 */
export const FLEET_READ_WAIT_MS = 10_000;

/**
 * How long the page waits for the answer to one control before it says the outcome is unknown (T46.6.3).
 *
 * **Above the server's own wait**, which is 20 s (`src/server/subagent-control.ts`) because a stop may spend
 * the extension's whole 5 s settle bound inside one call. The frame with a real reason always beats this
 * timer; what it is for is the case underneath it — a socket that answers nothing at all, which without it
 * would leave a row saying "stopping…" for the rest of the session. The same shape as the read's wait above:
 * the frame or the wait, whichever lands first, and no retry.
 */
export const FLEET_CONTROL_WAIT_MS = 25_000;

export class FlypiAppState {
	/** Every chat this page holds, in the order it opened them. Only the active one is rendered. */
	chats = $state<Chat[]>([]);
	/** Which chat is on screen. The others keep their own transcripts, turns and drafts. */
	activeChatId = $state<string | undefined>(undefined);
	sessions = $state<SessionSummary[]>([]);
	/**
	 * The daemon's job queue, for the activity panel's scheduler section (Phase 4.5). Asked when that
	 * section is opened, never on a timer — and a plain `npm run serve` has no queue to show.
	 */
	scheduler = $state<SchedulerSnapshot | undefined>(undefined);
	/** The agent dir's config files, as the server last read them; the settings panel edits them. */
	config = $state<ConfigSnapshot | undefined>(undefined);
	/**
	 * Which of the page's views is up: the chat, settings, or the vault (App.svelte). Here rather than in one
	 * component because the sidebar opens all three, each view has a way back, and the address bar mirrors it
	 * (ui/lib/route.ts).
	 */
	view = $state<View>("chat");
	/**
	 * Which agent's chat replaces the conversation's chat in the main column (T53, decision 2). Not a `View`
	 * and not in the URL: it is what-you-are-looking-at, not where-the-page-is, and it names an agent of the
	 * conversation on screen — so it dies with it, cleared wherever the per-chat fleet state resets
	 * (`#resetChat`).
	 */
	viewingAgent = $state<string | null>(null);
	connected = $state(false);
	/** Last thing the server said went wrong and that was not about one conversation — shown in the chat. */
	pageError = $state<string | undefined>(undefined);
	/**
	 * What the MCP servers answered when they were last asked (Phase 5). Asked by a button in the settings
	 * view, never on a timer: answering means starting an stdio server. `mcpChecking` is why that button
	 * cannot be pressed twice into a ten-second wait.
	 */
	mcpStatus = $state<McpStatusSnapshot | undefined>(undefined);
	mcpChecking = $state(false);
	/**
	 * An MCP sign-in the browser has to finish (docs/architecture.md Phase 5, risk 5): the URL to open, and the
	 * box the address it lands on comes back in. The server pushes the URL as an `mcpAuth` frame; the sign-in's
	 * own ack — a refreshed `mcpStatus` — is what retires it, so a browser that reached the server directly and
	 * never needed a paste still clears the box.
	 */
	mcpSignIn = $state<{ name: string; url: string } | undefined>(undefined);
	mcpSigningIn = $state(false);
	/**
	 * The extension packages the agent loads (`packages` in `.flypi/agent/settings.json`), and whether an
	 * install, removal or update is in flight. npm or git does that work, which takes seconds, so the button
	 * says so rather than looking stuck.
	 */
	packages = $state<PackagesSnapshot | undefined>(undefined);
	packagesBusy = $state(false);
	/**
	 * The agent types the subagent extension can spawn (`.flypi/agent/agents/*.md`), the model each run lands
	 * on, and the host directory an import would read. Asked when the settings view opens, never polled: the
	 * answer joins two files and pi's own catalog (src/agent/subagent-agents.ts), so the page has no reason to
	 * ask twice for the same click. `subagentAgentsBusy` is the import in flight, which is the one half that
	 * writes.
	 */
	subagentAgents = $state<SubagentAgentsSnapshot | undefined>(undefined);
	subagentAgentsBusy = $state(false);
	/**
	 * The update the daemon reported (docs/architecture.md Phase 7): what its "install now" is doing, and what
	 * it refused. The line itself comes from `/healthz` (App.svelte), not from here.
	 */
	updateInstalling = $state(false);
	updateError = $state<string | undefined>(undefined);
	/**
	 * The vault as the server last described it (docs/secrets.md). Masks, counters and key state — the row
	 * type has no value field, so a snapshot cannot carry one. Asked for when the Secrets view opens.
	 */
	secrets = $state<SecretsSnapshot | undefined>(undefined);
	/**
	 * One value the panel asked for by name, kept only while that view is showing it. Nothing writes it down:
	 * it is a field in memory with no path to the socket, the transcript or storage, and leaving the view drops
	 * it. `hideSecret` is the button that drops it early.
	 */
	revealed = $state<{ name: string; value: string } | undefined>(undefined);
	/**
	 * The memory store as the browser sees it (docs/memory.md Phase 6): rows in every status, the turn log,
	 * the wiki and the hit-rate numbers. Asked for when the Memory view opens, never polled — the same shape
	 * as the vault and the scheduler.
	 */
	memories = $state<MemorySnapshot | undefined>(undefined);
	protocolMismatch = $state<string | undefined>(undefined);
	/**
	 * Which pi the server loaded (docs/pi-upgrades.md Phase 8.1) — the version it is really running, not the
	 * range flypi's package.json declares. From `hello`, refreshed by the `/healthz` poll in App.svelte.
	 */
	pi = $state<{ version: string; pinned: boolean; bundled?: string } | undefined>(undefined);
	/**
	 * What pi this flypi runs, what is on disk to move to, and the daemon's daily answer about what is
	 * published (docs/pi-upgrades.md Phase 8.4). Asked when the settings view opens, never polled.
	 */
	piVersions = $state<PiVersionsSnapshot | undefined>(undefined);
	/** A pi switch is in flight: the daemon is about to restart, and this page goes down with it. */
	piBusy = $state(false);

	#transport: Transport;
	/**
	 * The conversation ids this socket is currently following (`resume` sent, no `unsubscribe` yet). The
	 * active chat and every chat with a turn running stay here; an idle background chat is let go so the
	 * server can evict it, and a later resume re-attaches it.
	 */
	#watched = new Set<string>();
	/**
	 * The server's clock minus this page's, from `hello`. Events are stamped by the backend and a live
	 * window keeps growing on this page's clock, so the two are put on one timeline instead of assuming
	 * this page and the daemon are the same machine.
	 */
	#clockOffset = 0;
	/** Request ids whose `result` names the conversation that answers a session file. */
	#bindTargets = new Map<string, BindTarget>();
	/** Which chat a `debug` request was asked for, so a late reply refreshes that chat and not the one on screen. */
	#debugTargets = new Map<string, string>();
	/** Which chat a `subagents` request was asked for, for the same reason — its snapshot names no conversation. */
	#fleetTargets = new Map<string, string>();
	/**
	 * Which row's read each outstanding `subagentTranscript` request is. That answer names no conversation
	 * either (it goes through the same generic dispatcher as `subagents`), and agent ids do not cross
	 * conversations (§Spike), so the request id is the only thing that can tell a late answer which row to
	 * write. Writing it to the chat on screen would paint one agent's transcript under another's row.
	 */
	#transcriptReads = new Map<string, FleetTranscriptRead>();
	/**
	 * Which row each outstanding control belongs to, for the same reason as the read above: the answer names
	 * the request and no conversation, and agent ids do not cross conversations (§Spike), so a stop's reply has
	 * to find the row that pressed it rather than whichever chat happens to be on screen when it lands.
	 */
	#controls = new Map<string, { controls: Record<string, FleetControl>; agentId: string; verb: FleetControlVerb }>();
	#pendingRequest = new Map<string, (result: { conversationId?: string; sessionPath?: string; sessions?: SessionSummary[]; debug?: DebugInfo; config?: ConfigSnapshot; scheduler?: SchedulerSnapshot }) => void>();
	// Not a resource: installUpdate keeps its own request Set next to the other Maps (`#requests` is the resource lanes).
	#updateRequests: Set<string> = new Set();

	constructor(
		transport: Transport,
		private readonly options: { onTurnSettled?: (turn: SettledTurn) => void } = {},
	) {
		this.#transport = transport;
	}

	// ---- The active chat, as the components read it ------------------------------------------------------

	#activeChat(): Chat | undefined {
		return this.chats.find((chat) => chat.id === this.activeChatId);
	}

	get conversationId(): string | undefined {
		return this.#activeChat()?.conversationId;
	}

	get sessionPath(): string | undefined {
		return this.#activeChat()?.sessionPath;
	}

	get transcript(): Transcript {
		return this.#activeChat()?.transcript ?? EMPTY_TRANSCRIPT;
	}

	get metrics(): Perf {
		return this.#activeChat()?.metrics ?? EMPTY_PERF;
	}

	get measuredOn(): string | null {
		return this.#activeChat()?.measuredOn ?? null;
	}

	get debug(): DebugInfo | undefined {
		return this.#activeChat()?.debug;
	}

	/** The fleet of the chat on screen. Every other conversation's rows stay on its own chat. */
	get fleet(): SubagentsSnapshot | undefined {
		return this.#activeChat()?.fleet;
	}

	/**
	 * One row's transcript, for the row the chat on screen has open — and nothing for every other row, which is
	 * what makes the panel's `{#if}` a render rather than a decision (`ui/lib/fleet-view.ts` decides the rest).
	 */
	fleetTranscript(agentId: string): FleetTranscriptRead | undefined {
		const read = this.#activeChat()?.fleetTranscripts?.[agentId];
		return read?.open ? read : undefined;
	}

	/**
	 * One row's control, for the chat on screen: pending, or what the host answered, or nothing at all for a
	 * row nobody pressed — which is what keeps a fleet of eleven rows from showing eleven outcome lines.
	 */
	fleetControl(agentId: string): FleetControl | undefined {
		return this.#activeChat()?.fleetControls?.[agentId];
	}

	get interruptedAt(): string | undefined {
		return this.#activeChat()?.interruptedAt;
	}

	get extensionNotes(): { message: string; level: string }[] {
		return this.#activeChat()?.extensionNotes ?? [];
	}

	get extensionDialog(): ExtensionUiFrame | undefined {
		return this.#activeChat()?.extensionDialog;
	}

	/** The last error said about the chat on screen, or the page's own last error. */
	get lastError(): string | undefined {
		return this.#activeChat()?.error ?? this.pageError;
	}

	get draft(): string {
		return this.#activeChat()?.draft ?? "";
	}

	set draft(value: string) {
		const chat = this.#activeChat();
		if (chat) chat.draft = value;
	}

	get attachments(): FlypiAttachment[] {
		return this.#activeChat()?.attachments ?? [];
	}

	set attachments(value: FlypiAttachment[]) {
		const chat = this.#activeChat();
		if (chat) chat.attachments = value;
	}

	/**
	 * Is a turn running in the session at `path` — the sidebar's own question, answered per session.
	 *
	 * For a session this page holds, its own transcript is the truth: the list's `running` flag is only as
	 * fresh as the last fetch, and a turn that settled since then otherwise kept the row blinking forever.
	 * The flag is still what answers for a session there is no chat for.
	 */
	isRunning(path: string): boolean {
		const chat = this.chats.find((candidate) => candidate.sessionPath === path);
		if (chat) return chat.transcript.running;
		return this.sessions.find((session) => session.path === path)?.running === true;
	}

	/** A finished turn in this session that has not been looked at yet. */
	isUnread(path: string): boolean {
		return this.chats.find((candidate) => candidate.sessionPath === path)?.unread === true;
	}

	// ---- Transport ---------------------------------------------------------------------------------------

	/** Subscribe to the transport. Call once; the first chat arrives with the connection. */
	watch(): () => void {
		return this.#transport.on((signal) => {
			if (signal.type === "connected") {
				this.connected = true;
				// The socket is new, so nothing is attached to it any more: resume every chat this page holds,
				// each from its own cursor. A reconnect replays each log; it is not a fresh start.
				this.#watched.clear();
				if (this.chats.length) this.#syncSubscriptions();
				else this.newSession();
				// The chat needs the config files too, not only the settings view: with no endpoint configured the
				// first thing the page should do is say so (ui/Chat.svelte) rather than let the first prompt fail.
				if (this.view === "chat") this.showConfig();
				return;
			}
			if (signal.type === "disconnected") {
				this.connected = false;
				return;
			}
			this.handleFrame(signal);
		});
	}

	send(command: ClientCommand): void {
		this.#transport.send(command);
	}

	/**
	 * "Now", on the backend's clock: event stamps are the backend's, so anything that keeps growing
	 * between events (a streaming response's decode window) has to be read on the same timeline.
	 */
	now(): number {
		return Date.now() + this.#clockOffset;
	}

	/** Commands that answer with a result frame: give them a request id and wait for it. */
	async request(command: ClientCommand & { requestId: string }): Promise<void> {
		return new Promise((resolve) => {
			this.#pendingRequest.set(command.requestId, resolve as never);
			this.send(command);
		});
	}

	// ---- Chat lifecycle ----------------------------------------------------------------------------------

	#makeChat(conversationId: string, sessionPath: string | undefined): Chat {
		return {
			id: `chat-${++chatCounter}`,
			conversationId,
			...(sessionPath ? { sessionPath } : {}),
			transcript: emptyTranscript(),
			metrics: { ...emptyPerf(), last: sessionPath ? loadLastAnswer(sessionPath) : null },
			measuredOn: sessionPath ? (loadLastAnswer(sessionPath)?.model ?? null) : null,
			modelInUse: null,
			extensionNotes: [],
			draft: "",
			attachments: [],
			lastSeq: 0,
			rowRequested: false,
			rebinding: false,
		};
	}

	/** Point an existing chat at a (new) conversation, rebuilding everything bound to the old one. */
	#resetChat(chat: Chat, conversationId: string, sessionPath: string | undefined): void {
		if (this.#watched.delete(chat.conversationId)) this.send({ type: "unsubscribe", conversationId: chat.conversationId });
		chat.conversationId = conversationId;
		if (sessionPath) chat.sessionPath = sessionPath;
		const answer = chat.sessionPath ? loadLastAnswer(chat.sessionPath) : null;
		chat.transcript = emptyTranscript();
		chat.metrics = { ...emptyPerf(), last: answer };
		chat.measuredOn = answer?.model ?? null;
		chat.modelInUse = null;
		chat.debug = undefined;
		chat.fleet = undefined;
		// The rows and the open transcripts both describe agents of the conversation that was forgotten: the
		// agent ids are not this conversation's (§Spike), and an open row would be waiting on a read of a
		// conversation that no longer has the agent.
		chat.fleetTranscripts = undefined;
		// The controls describe agents of the conversation that was forgotten, and the new one may have a row
		// of the same id: an answer to the old one must not land on the new one's row.
		chat.fleetControls = undefined;
		// The viewed agent chat names an agent of the conversation that was just forgotten (T53, decision 2).
		this.viewingAgent = null;
		chat.interruptedAt = undefined;
		chat.extensionNotes = [];
		chat.extensionDialog = undefined;
		chat.lastSeq = 0;
		chat.rowRequested = false;
		chat.rebinding = false;
		chat.error = undefined;
	}

	#setActive(chat: Chat): void {
		// Switching to a chat already on the page leaves its conversation too (openSession on a known path), so
		// the viewed agent chat — which names an agent of the conversation being left — goes with it (T53, decision 2).
		if (this.activeChatId !== chat.id) this.viewingAgent = null;
		this.activeChatId = chat.id;
		chat.unread = false;
		this.#syncSubscriptions();
	}

	/**
	 * Handle the `result` that names the conversation answering a session file. `open` reuses the chat already
	 * on that file (rebuilding it only when the conversation really changed); `new` and `fork` make a new one.
	 */
	#adopt(conversationId: string, sessionPath: string | undefined, target: BindTarget): Chat {
		// Adopting a conversation is navigation to it (new, open or fork): the viewed agent chat names an agent of
		// the conversation the page is leaving, so the view cannot outlive it (T53, decision 2).
		this.viewingAgent = null;
		const existing =
			target.kind === "open"
				? (this.chats.find((chat) => (sessionPath ? chat.sessionPath === sessionPath : false)) ?? this.chats.find((chat) => chat.conversationId === conversationId))
				: target.kind === "new" && target.replace
					? this.chats.find((chat) => chat.id === target.replace)
					: undefined;
		if (existing) {
			const rebound = existing.conversationId !== conversationId;
			if (rebound) this.#resetChat(existing, conversationId, sessionPath);
			else if (sessionPath) existing.sessionPath = sessionPath;
			existing.rebinding = false;
			this.activeChatId = existing.id;
			existing.unread = false;
			this.#syncSubscriptions();
			return existing;
		}
		const chat = this.#makeChat(conversationId, sessionPath);
		this.chats.push(chat);
		this.activeChatId = chat.id;
		this.#syncSubscriptions();
		return chat;
	}

	/** Tell the page a turn finished, for a desktop notification. Silent when nothing is listening. */
	#announceSettled(chat: Chat): void {
		if (!this.options.onTurnSettled) return;
		try {
			this.options.onTurnSettled({
				chatId: chat.id,
				...(chat.sessionPath ? { sessionPath: chat.sessionPath } : {}),
				active: chat.id === this.activeChatId,
				title: this.#titleOf(chat),
				preview: lastSpoken(chat.transcript),
			});
		} catch {
			// A notification is the least important thing here; it must not break the turn that produced it.
		}
	}

	/** The name the sidebar gives this session, so a notification says the same thing the row does. */
	#titleOf(chat: Chat): string {
		const row = chat.sessionPath ? this.sessions.find((session) => session.path === chat.sessionPath) : undefined;
		return row?.name || row?.firstMessage || chat.sessionPath?.split("/").pop() || "flypi";
	}

	/**
	 * Keep exactly the chats that need a live subscription attached: the one on screen and any with a turn
	 * running. Everything else is let go, so an idle conversation can be evicted and a later `resume` (which
	 * reopens from the file if it really is gone) brings it back.
	 */
	#syncSubscriptions(): void {
		for (const chat of this.chats) {
			if (chat.rebinding) continue;
			const shouldWatch = chat.id === this.activeChatId || chat.transcript.running;
			const watching = this.#watched.has(chat.conversationId);
			if (shouldWatch && !watching) {
				this.#watched.add(chat.conversationId);
				this.send({ type: "resume", conversationId: chat.conversationId, afterSeq: chat.lastSeq });
				// The fleet is re-read as the conversation attaches: `resume` has no result ack and no
				// replay-finished frame, so the read is what fills a conversation that pushes nothing.
				this.loadFleet(chat);
			} else if (!shouldWatch && watching) {
				this.#watched.delete(chat.conversationId);
				this.send({ type: "unsubscribe", conversationId: chat.conversationId });
			}
		}
		for (const conversationId of [...this.#watched]) {
			if (this.chats.some((chat) => chat.conversationId === conversationId)) continue;
			this.#watched.delete(conversationId);
			this.send({ type: "unsubscribe", conversationId });
		}
	}

	newSession(): void {
		const requestId = nextId();
		this.#bindTargets.set(requestId, { kind: "new" });
		this.send({ type: "newSession", requestId });
	}

	/**
	 * Show an existing session. The chat already on that file is reused as it is — its conversation is the one
	 * answering it — and only a session this page has never opened asks the server for a conversation of its own.
	 */
	openSession(path: string): void {
		const existing = this.chats.find((chat) => chat.sessionPath === path);
		if (existing) {
			this.#setActive(existing);
			this.showDebug(existing);
			return;
		}
		// A session this page has never seen: the server answers with the conversation that answers the file.
		// Session files are unique per conversation, so the answer is recognised by its path — which is what
		// lets a chat be *reopened* rather than replaced, even when the conversation id behind it is new.
		const requestId = nextId();
		this.#bindTargets.set(requestId, { kind: "open" });
		this.send({ type: "switchSession", sessionPath: path, requestId });
	}

	/** A conversation the server has forgotten: reopen the session it was showing as a conversation of its own. */
	#recover(chat: Chat): void {
		chat.rebinding = true;
		this.#watched.delete(chat.conversationId);
		const requestId = nextId();
		if (chat.sessionPath) {
			this.#bindTargets.set(requestId, { kind: "open" });
			this.send({ type: "switchSession", sessionPath: chat.sessionPath, requestId });
			return;
		}
		this.#bindTargets.set(requestId, { kind: "new", replace: chat.id });
		this.send({ type: "newSession", requestId });
	}

	// ---- Commands, all against the chat on screen ----------------------------------------------------------

	prompt(text: string, mode: "steer" | "followUp" = "steer", attachments: FlypiAttachment[] = []): void {
		const chat = this.#activeChat();
		if (!chat) return;
		chat.error = undefined;
		this.send({ type: "prompt", conversationId: chat.conversationId, text, ...(attachments.length ? { attachments } : {}), mode });
	}

	abort(): void {
		const chat = this.#activeChat();
		if (chat) this.send({ type: "abort", conversationId: chat.conversationId });
	}

	fork(messageSeq: number): void {
		const chat = this.#activeChat();
		if (!chat) return;
		const requestId = nextId();
		this.#bindTargets.set(requestId, { kind: "fork" });
		this.send({ type: "fork", conversationId: chat.conversationId, messageSeq, requestId });
	}

	listSessions(): void {
		void this.request({ type: "listSessions", requestId: nextId() });
	}

	rename(name: string): void {
		const chat = this.#activeChat();
		if (chat) this.send({ type: "renameSession", conversationId: chat.conversationId, name });
	}

	/**
	 * Delete a session file for good — the server answers with the list without it. The chat that was showing
	 * it goes with it, and if it was the one on screen the page falls back to another open chat, or a fresh one.
	 */
	deleteSession(path: string): void {
		forgetLastAnswer(path);
		void this.request({ type: "deleteSession", sessionPath: path, requestId: nextId() }).then(() => {
			const chat = this.chats.find((candidate) => candidate.sessionPath === path);
			if (!chat) return;
			this.#watched.delete(chat.conversationId);
			const wasActive = this.activeChatId === chat.id;
			this.chats = this.chats.filter((candidate) => candidate.id !== chat.id);
			if (!wasActive) return;
			const next = this.chats.at(-1);
			if (next) this.#setActive(next);
			else this.newSession();
		});
	}

	setModel(provider: string, modelId: string): void {
		const chat = this.#activeChat();
		if (!chat) return;
		this.send({ type: "setModel", conversationId: chat.conversationId, provider, modelId });
		// No round trip needed to know the model changed: the numbers on screen stop being this chat's.
		this.#keepNumbersFor(chat, `${provider}/${modelId}`);
	}

	/**
	 * A rate describes the model it was measured on, so numbers measured on another model are not this
	 * chat's numbers. Called whenever the model in use may have changed (a debug snapshot, or a model you
	 * just picked): keep what is on screen only if it was measured on this model — and since they are kept
	 * per chat, switching back to a model this chat measured on brings its numbers back.
	 */
	#keepNumbersFor(chat: Chat, model: string | null): void {
		if (!model) return;
		chat.modelInUse = model;
		if (!chat.sessionPath || chat.measuredOn === model) return;
		// Numbers whose model the app never knew were measured in this chat, and this is the first thing that
		// ever named a model — so name them instead of retiring what was just measured. Only numbers known to
		// belong to another model are retired below.
		if (!chat.measuredOn && (hasMeasurement(chat.metrics.run) || hasMeasurement(chat.metrics.last))) {
			chat.measuredOn = model;
			if (hasMeasurement(chat.metrics.run)) saveLastAnswer(chat.sessionPath, { ...chat.metrics.run, model });
			return;
		}
		const answer = loadLastAnswer(chat.sessionPath);
		const keep = answer && answer.model === model ? answer : null;
		// A rate describes the model that produced it, so the question's average goes with it — that count
		// is live state, not something a round trip could hand back.
		chat.metrics = { ...emptyPerf(), last: keep };
		chat.measuredOn = keep ? model : null;
	}

	setThinkingLevel(level: FlypiThinkingLevel): void {
		const chat = this.#activeChat();
		if (chat) this.send({ type: "setThinkingLevel", conversationId: chat.conversationId, level });
	}

	/**
	 * Answer an extension's question: the option or text it asked for, or null for "cancelled" — what pi's own
	 * dialogs report when the user dismisses them. The dialog leaves the screen as soon as it is sent: the
	 * server either resolves the handler or says nothing was waiting, and both mean stop showing it.
	 */
	answerExtension(dialogId: string, value: string | null): void {
		const chat = this.#activeChat();
		if (!chat) return;
		this.send({ type: "extensionReply", conversationId: chat.conversationId, dialogId, value });
		chat.extensionDialog = undefined;
	}

	showDebug(chat: Chat | undefined = this.#activeChat()): void {
		if (!chat) return;
		const requestId = nextId();
		this.#debugTargets.set(requestId, chat.id);
		void this.request({ type: "debug", conversationId: chat.conversationId, requestId });
	}

	/**
	 * Ask for one chat's fleet. Per conversation, unlike every other resource read: `subagents` is the first
	 * whose command carries a `conversationId` (`src/shared/resources.ts:30`), because one daemon answers many
	 * conversations and a read that named none could only describe the wrong one.
	 */
	loadFleet(chat: Chat): void {
		const requestId = nextId();
		this.#fleetTargets.set(requestId, chat.id);
		void this.request({ type: "subagents", conversationId: chat.conversationId, requestId });
	}

	/**
	 * Open or close one fleet row's transcript on the chat on screen (T46.6.2). Read-only in both directions:
	 * nothing here sends anything to the agent — that is `.3`, and it is a control, not a click on this row.
	 *
	 * Opening asks the server **once per row**, and that is the whole read policy: a row that has been opened
	 * before re-opens from whatever its first read answered, and a closed row asks for nothing.
	 *
	 * That copy is a snapshot, not a live tail — and it is worth saying so plainly, because the file it came from
	 * belongs to a child that may still be running and appending to it. Close a row and open it again during a run
	 * and you get the entries as they were at the first read, not the newest ones: no second request is made, so
	 * nothing refreshes it. The read is cheap and the server has the bytes, so the refresh is available; it is
	 * simply not what this does.
	 *
	 * shortcut: one read per row per page — re-issue `#loadTranscript` on open if a live-tailing detail is wanted.
	 */
	toggleFleetTranscript(agentId: string): void {
		const chat = this.#activeChat();
		if (!chat) return;
		chat.fleetTranscripts ??= {};
		const seen = chat.fleetTranscripts[agentId];
		if (seen) {
			seen.open = !seen.open;
			return;
		}
		this.#openFleetTranscript(chat, agentId);
	}

	/**
	 * Open one row's transcript read — or keep the read already there when the row was read before (T53.1:
	 * `openAgentChat` goes through here, so the view never shows a transcript nobody asked to load, and one
	 * click issues one wire request, the same pair a panel click performs).
	 */
	#openFleetTranscript(chat: Chat, agentId: string): void {
		chat.fleetTranscripts ??= {};
		const seen = chat.fleetTranscripts[agentId];
		if (seen) {
			seen.open = true;
			return;
		}
		chat.fleetTranscripts[agentId] = { open: true, loading: true, entries: [] };
		// Read back through the state tree rather than kept from the literal above: whatever answers later has to
		// write the object the panel is bound to, or the transcript arrives and never repaints.
		this.#loadTranscript(chat, agentId, chat.fleetTranscripts[agentId]!);
	}

	/**
	 * Show one agent's chat in the main column (T53.1, decision 3): name the agent and open the transcript read
	 * in the same call, so the view never shows a transcript nobody asked to load.
	 *
	 * Gated on `openable` the way the old panel gated its transcript button (T46.6.2 decision 5): a nested or
	 * workflow-owned row keeps no session of its own, so its read could only come back refused — a
	 * non-openable or unknown id sets no pointer and puts nothing on the wire.
	 */
	openAgentChat(agentId: string): void {
		const chat = this.#activeChat();
		if (!chat) return;
		const row = fleetRowById(chat.fleet, agentId);
		if (!row || !openable(row)) return;
		this.viewingAgent = agentId;
		this.#openFleetTranscript(chat, agentId);
	}

	/** Back to the conversation. Only the pointer clears: the read is kept, so a re-open asks for nothing. */
	closeAgentChat(): void {
		this.viewingAgent = null;
	}

	/**
	 * Ask for one row's transcript on the conversation its own chat is bound to — never "the current chat", which
	 * by the time the answer lands may be another one (§Spike: a second conversation answers another's agent id
	 * with `Agent not found`, and this read would read that as a vanished agent).
	 */
	#loadTranscript(chat: Chat, agentId: string, read: FleetTranscriptRead): void {
		const requestId = nextId();
		this.#transcriptReads.set(requestId, read);
		// The frame or the wait, whichever lands first, writes the row; the other finds the request retired and
		// drops. No retry: an agent that did not answer in `FLEET_READ_WAIT_MS` has nothing to give.
		setTimeout(() => {
			if (!this.#transcriptReads.delete(requestId)) return;
			read.loading = false;
			read.failure = "no-answer";
		}, FLEET_READ_WAIT_MS);
		this.send({ type: "subagentTranscript", conversationId: chat.conversationId, agentId, requestId });
	}

	/**
	 * Stop one subagent (T46.6.3). A control, so it goes to **the conversation that chat is bound to** and not
	 * to "the current chat": agent ids do not cross conversations (§Spike), so a stop emitted on the wrong one
	 * comes back `Agent not found` for an agent that is running fine. The page cannot tell that apart from a
	 * vanished agent; routing it right is the only defence, so the conversation id is read off the chat here
	 * and nowhere else.
	 *
	 * Nothing about the row changes on the way out. `stop` is an awaiting call upstream — the reply waits for
	 * the agent's tree to quiesce — so the row keeps its last frame's status and the control carries the wait.
	 */
	stopFleetAgent(agentId: string): void {
		const chat = this.#activeChat();
		if (!chat) return;
		const requestId = nextId();
		this.#beginControl(chat, agentId, "stop", requestId);
		this.send({ type: "subagentStop", conversationId: chat.conversationId, agentId, requestId });
	}

	/**
	 * Steer one subagent with one message, verbatim. An empty box is the panel's problem (its Send is disabled)
	 * rather than a rule here: `$SA` is the one that decides what counts as empty, and its sentence
	 * (`Steer message must be a non-empty string`) is shown as the host's own reason rather than second-guessed.
	 */
	steerFleetAgent(agentId: string, message: string): void {
		const chat = this.#activeChat();
		if (!chat) return;
		const requestId = nextId();
		this.#beginControl(chat, agentId, "steer", requestId);
		this.send({ type: "subagentSteer", conversationId: chat.conversationId, agentId, message, requestId });
	}

	/** What every control has in common: put the row in flight, and be ready to answer it or give up on it. */
	#beginControl(chat: Chat, agentId: string, verb: FleetControlVerb, requestId: string): void {
		chat.fleetControls ??= {};
		// Write through the record the chat holds, so the row the panel is bound to is the row that answers —
		// and a chat rebound mid-control keeps its answer in the record nobody renders any more.
		const controls = chat.fleetControls;
		controls[agentId] = { phase: "pending", verb };
		this.#controls.set(requestId, { controls, agentId, verb });
		setTimeout(() => {
			// The frame or the wait, whichever lands first. A server that answers at 20 s has an answer worth
			// showing; this fires only when the socket gave nothing at all, and then the honest word is
			// "unknown" — an unanswered stop may have stopped the agent anyway (`ui/lib/fleet-view.ts`).
			if (!this.#controls.delete(requestId)) return;
			controls[agentId] = { phase: "done", verb, outcome: { ok: false, agentId, code: "no-answer", message: "" } };
		}, FLEET_CONTROL_WAIT_MS);
	}

	// ---- The page's views and the global settings surfaces -------------------------------------------------

	/** What the daemon's queue is, and what it last did. Asked when the section opens; see ActivityPanel. */
	loadScheduler(): void {
		void this.request({ type: "scheduler", requestId: this.#resourceRequest("scheduler") });
	}

	/**
	 * Install the downloaded update now instead of at the daemon's idle moment. The install replaces the files
	 * the daemon runs from, so it restarts and this socket drops with it: the page shows what is happening and
	 * watches `/healthz` for the new process (ui/App.svelte), and the socket re-reads its token and reconnects
	 * (ui/lib/client.ts). Nothing here waits — the answer to that is the reload.
	 */
	installUpdate(): void {
		const requestId = nextId();
		this.#updateRequests.add(requestId);
		this.updateError = undefined;
		this.updateInstalling = true;
		void this.request({ type: "installUpdate", requestId });
	}

	openChat(): void {
		this.revealed = undefined;
		this.view = "chat";
		// A page that opened on another view has never read the files, and the chat's setup note needs them.
		if (!this.config) this.showConfig();
	}

	openSettings(): void {
		this.revealed = undefined;
		this.view = "settings";
	}

	openSecrets(): void {
		this.view = "secrets";
	}

	openMemory(): void {
		this.revealed = undefined;
		this.view = "memory";
	}

	toggleSettings(): void {
		if (this.view === "settings") this.openChat();
		else this.openSettings();
	}

	toggleSecrets(): void {
		if (this.view === "secrets") this.openChat();
		else this.openSecrets();
	}

	toggleMemory(): void {
		if (this.view === "memory") this.openChat();
		else this.openMemory();
	}

	showConfig(): void {
		void this.request({ type: "getConfig", requestId: this.#resourceRequest("config") });
	}

	/** Apply an edit; the refreshed files come back with the ack and repopulate the panel. */
	saveConfig(edits: { endpoints?: EndpointEdit[]; mcpServers?: McpEdit[]; defaults?: DefaultsEdit; files?: ConfigFileEdit[] }): void {
		void this.request({ type: "saveConfig", ...edits, requestId: this.#resourceRequest("config") });
	}

	/**
	 * The extension packages, as the agent dir declares them. Its request id registers on the config lane,
	 * like the probe's: a refusal there — a `settings.json` pi will not read — is a sentence about the
	 * settings view, and `resourceError("config")` is the line that panel has for those.
	 */
	showPackages(): void {
		void this.request({ type: "packages", requestId: this.#resourceRequest("config") });
	}

	/**
	 * Install, remove or update packages. The refreshed list comes back with the ack, and the server reloads the
	 * conversations that are idle, so the tool that was just installed is in the chat on screen (src/server/
	 * session-registry.ts).
	 */
	savePackages(edits: { install?: string[]; remove?: string[]; update?: string[] }): void {
		this.packagesBusy = true;
		void this.request({ type: "savePackages", ...edits, requestId: this.#resourceRequest("config") });
	}

	/**
	 * The agent types the fleet can spawn, and whether there is anywhere to import them from. The `config` lane
	 * again: a refusal here is a sentence about the settings view, and `resourceError("config")` is the line
	 * that panel already has for those.
	 */
	showSubagentAgents(): void {
		void this.request({ type: "subagentAgents", requestId: this.#resourceRequest("config") });
	}

	/**
	 * Copy the host `~/.pi/agent/agents/*.md` into flypi's own agents dir — the operator's one click, and the
	 * only read flypi makes of the host tree (src/agent/subagent-agents.ts). The refreshed list comes back with
	 * the ack **plus** what the run copied and what it refused to overwrite, which is what the section prints.
	 * Nothing reloads, and the section says so instead: the extension re-reads the dir on every spawn, so a
	 * conversation already open keeps the type list its `Agent` tool was registered with
	 * (`@tintinweb/pi-subagents/src/index.ts:1501`, `:1691` vs `:1887`).
	 */
	importSubagentAgents(): void {
		this.subagentAgentsBusy = true;
		void this.request({ type: "importSubagentAgents", requestId: this.#resourceRequest("config") });
	}

	/** Which pi the server runs, and what it could move to. Reaches no network: the daemon's stamp answers. */
	showPiVersions(): void {
		void this.request({ type: "piVersions", requestId: this.#resourceRequest("config") });
	}

	/** Ask the registry for a newer pi now. The answer arrives as the same `pi` frame, so the stamp line moves. */
	checkPi(): void {
		void this.request({ type: "piCheck", requestId: this.#resourceRequest("config") });
	}

	/**
	 * Move to a pi version. The daemon flips the pointer and restarts through the CLI, so this page loses its
	 * socket: what it learns afterwards is which version came back, from `/healthz` — not a promise that the
	 * switch worked. If the new process does not answer reporting that version, the pointer goes back on its
	 * own (docs/risks.md risk 13).
	 */
	usePi(version: string): void {
		this.piBusy = true;
		void this.request({ type: "usePi", version, requestId: this.#resourceRequest("config") });
	}

	/**
	 * Ask the servers. Its request id registers on the config lane on purpose: a probe that fails is a
	 * settings-view problem, and `resourceError("config")` is the line that panel already has for those
	 * (see the error case).
	 */
	checkMcp(): void {
		this.mcpChecking = true;
		void this.request({ type: "mcpStatus", requestId: this.#resourceRequest("config") });
	}

	/**
	 * Start an OAuth sign-in for one server. Its request id registers on the config lane, like the probe's:
	 * a failed sign-in is a sentence about the row it was started from, and `resourceError("config")` is the
	 * line the panel has for those. The request stays open until the sign-in ends (docs/protocol.md).
	 */
	signInMcp(name: string): void {
		this.mcpSigningIn = true;
		void this.request({ type: "mcpSignIn", name, requestId: this.#resourceRequest("config") });
	}

	/**
	 * The address the browser was redirected to, for the sign-in of `name`. Empty cancels — the server then
	 * answers the open `mcpSignIn` with an error frame, which is where the panel is told to stop waiting.
	 */
	submitMcpRedirect(name: string, url: string): void {
		this.send({ type: "mcpRedirect", name, url });
	}

	/** The vault, masks only. Asked for when the Secrets view opens and after nothing else. */
	showSecrets(): void {
		void this.request({ type: "secrets", requestId: this.#resourceRequest("secrets") });
	}

	/**
	 * Put, rotate, delete or restore. A value leaves this page in exactly one frame — this one — and never
	 * comes back: the ack carries the refreshed snapshot, whose rows hold masks.
	 */
	saveSecrets(edits: SecretEdit[]): void {
		void this.request({ type: "saveSecrets", secrets: edits, requestId: this.#resourceRequest("secrets") });
	}

	/** The one request the protocol answers with a plaintext. Ask for one name at a time, never all of them. */
	revealSecret(name: string): void {
		void this.request({ type: "revealSecret", name, requestId: this.#resourceRequest("secrets") });
	}

	/** The store, the turn log and the wiki. Asked for when the Memory view opens and after nothing else. */
	showMemories(): void {
		void this.request({ type: "memory", requestId: this.#resourceRequest("memory") });
	}

	/**
	 * Edit, delete or undo one memory. The refreshed store comes back with the ack, so the page shows what the
	 * write produced — including the audit row it wrote, which is what makes the next undo possible.
	 */
	saveMemories(edits: MemoryEdit[]): void {
		void this.request({ type: "saveMemory", memories: edits, requestId: this.#resourceRequest("memory") });
	}

	hideSecret(): void {
		this.revealed = undefined;
	}

	/**
	 * Requests outstanding, by request id, each registered under the error LANE whose view its refusal
	 * belongs to: a rejected request is answered with an `error` frame carrying that id, and this is how
	 * the failure is said where the row is rather than on the chat. packages/mcp/pi register under
	 * `"config"` — their failures are settings-view sentences sharing config's lane, exactly as before one
	 * Map replaced the per-resource Sets, so `resourceError("packages")` and friends legitimately never set.
	 */
	#requests = new Map<string, ResourceName>();
	/**
	 * The last refusal per lane, shown by `resourceError()`: a rejected row has to be said where the row is
	 * — the settings view, the Secrets view, the Memory view, the scheduler section — not on the chat.
	 */
	#errors = $state<Partial<Record<ResourceName, string>>>({});

	#resourceRequest(lane: ResourceName): string {
		const requestId = nextId();
		this.#requests.set(requestId, lane);
		return requestId;
	}

	/** The last thing this lane's view has to apologise for, or nothing. */
	resourceError(name: ResourceName): string | undefined {
		return this.#errors[name];
	}

	// ---- Frames -------------------------------------------------------------------------------------------

	handleFrame(frame: ServerFrame): void {
		switch (frame.type) {
			case "hello":
				if (frame.protocolVersion !== 1) this.protocolMismatch = `server speaks protocol v${frame.protocolVersion}, this UI speaks v1`;
				if (typeof frame.now === "number") this.#clockOffset = frame.now - Date.now();
				this.pi = frame.pi;
				return;
			case "event": {
				// Every event frame is addressed to a conversation, and every conversation has exactly one chat.
				// Frames for a chat the page is not showing still update *that* chat — that is how a background
				// turn's answer lands where it came from, and never in whatever happens to be on screen.
				const chat = this.chats.find((candidate) => candidate.conversationId === frame.conversationId);
				if (!chat) return;
				// The only place a transcript changes: the same reducer a replay goes through.
				chat.lastSeq = Math.max(chat.lastSeq, frame.seq);
				// The protocol checks only the discriminator (SessionEventFrameBody); the reducer is the
				// place that knows what each event means, and it ignores what it does not recognise.
				const event = frame.event as AgentSessionEvent;
				if (event.type === "agent_start") chat.error = undefined;
				// The clock is the one the **backend** stamped on the event (`at`), not when this page received
				// it: a replay delivers minutes of a response in one burst, and timing that would report a
				// thousands-of-tokens/second rate for a model that streamed at twenty. With no stamp (an older
				// server) arrival is the only clock there is.
				const at = typeof frame.at === "number" ? frame.at : Date.now();
				const clock = () => at;
				chat.transcript = applyEvent(chat.transcript, event, clock, frame.seq);
				chat.metrics = applyPerfEvent(chat.metrics, event, clock);
				// The rates belong to this chat on the model that answered it, so they are kept per session and
				// say which model they came from (ui/lib/last-answer.ts). What is kept is the question's average —
				// the same sum the strip shows — so reopening a chat brings back those numbers, not one answer's.
				if (event.type === "message_end" && hasMeasurement(chat.metrics.run) && chat.sessionPath) {
					const measuredOn = chat.modelInUse;
					if (measuredOn) chat.measuredOn = measuredOn;
					saveLastAnswer(chat.sessionPath, { ...chat.metrics.run, model: measuredOn });
				}
				// Context usage is a server-side estimate (pi's `getContextUsage`), and it only becomes
				// trustworthy when the turn's answer lands — so the gauge is refreshed with the turn.
				if (event.type === "agent_settled") {
					// A turn that finished somewhere you were not looking is unread; the one you watched is not.
					chat.unread = chat.id !== this.activeChatId;
					this.showDebug(chat);
					// The list's own `running` flag has to catch up too: a row the page holds reads its chat, but a
					// session it does not hold is only answered by this.
					this.listSessions();
					// Only a live settle is announced: a replayed one is history the page never saw. The unread,
					// debug, list and subscription effects above still run for a replay.
					if (!frame.replay) this.#announceSettled(chat);
				}
				if (event.type === "agent_start") chat.unread = false;
				// A chat earns its row with its first message: pi writes the session file on its first entry,
				// so before that there is nothing to list. Once, and only once, per conversation.
				if (!chat.rowRequested && chat.transcript.messages.some((message) => message.role === "user")) {
					chat.rowRequested = true;
					this.listSessions();
				}
				// A turn starting or settling changes which chats need a live subscription.
				if (event.type === "agent_start" || event.type === "agent_settled") this.#syncSubscriptions();
				return;
			}
			case "extensionUi": {
				// Addressed like an event frame: an extension speaks for one conversation, and its question is
				// answered against that conversation — the page shows the active chat's, and keeps the others'.
				const chat = this.chats.find((candidate) => candidate.conversationId === frame.conversationId);
				if (!chat) return;
				if (frame.kind === "notify") {
					chat.extensionNotes = [...chat.extensionNotes.slice(-49), { message: frame.message, level: frame.level ?? "info" }];
					return;
				}
				chat.extensionDialog = frame;
				return;
			}
			case "subagents": {
				// The push names the conversation it came from, so it is addressed like an event frame — and a
				// conversation this page holds no chat for is dropped rather than adopted: there is no chat whose
				// fleet a stranger's agents could be written into.
				const chat = this.chats.find((candidate) => candidate.conversationId === frame.conversationId);
				if (!chat) return;
				chat.fleet = { availability: frame.availability, agents: frame.agents };
				return;
			}
			case "mcpAuth":
				// The URL a sign-in is waiting on its redirect for. Nothing else carries it: this page asked for
				// the sign-in, so it knows which row the frame belongs to.
				this.mcpSignIn = { name: frame.name, url: frame.url };
				return;
			case "result": {
				// A snapshot retires its request id — the dispatcher answers each id exactly once, so one frame is enough to drop the lane registration.
				if (frame.requestId) this.#requests.delete(frame.requestId);
				// A result carrying a conversation *and* a session path is the server naming the conversation
				// that answers a file — the answer to `newSession`, `switchSession` or `fork`. It is recognised
				// structurally so a page recovering from a restart, which may not know the request it made,
				// still lands on the right chat.
				const target = frame.requestId ? this.#bindTargets.get(frame.requestId) : undefined;
				const binding = target ?? (frame.conversationId && frame.sessionPath ? { kind: "open" as const } : undefined);
				if (binding && frame.conversationId) {
					if (frame.requestId) this.#bindTargets.delete(frame.requestId);
					const chat = this.#adopt(frame.conversationId, frame.sessionPath, binding);
					// The daemon answers this with the session it cut short, so the chat can say why the last
					// answer stops where it does. Opening a later turn replaces it.
					chat.interruptedAt = frame.interrupted?.at;
					// The sidebar's model and thinking selectors list what the live session offers, and the list
					// itself is the navigation: both are refetched for every new, opened or forked conversation.
					this.showDebug(chat);
					this.listSessions();
				}
				if (frame.sessions) this.sessions = frame.sessions;
				if (frame.config) {
					this.config = frame.config;
					// Files as they are now, so a refusal that came before them stops being shown.
					this.#errors.config = undefined;
					// And the last answer describes servers that may no longer be in the file: drop it rather than
					// showing a connection state for a server that was just renamed or deleted.
					this.mcpStatus = undefined;
				}
				if (frame.debug) {
					// The snapshot is routed to the chat that asked for it — by request id first, then by the
					// conversation the server named — so a late reply for a chat you left refreshes that chat's
					// selectors and context gauge, never the one on screen.
					const askedFor = frame.requestId ? this.#debugTargets.get(frame.requestId) : undefined;
					if (frame.requestId) this.#debugTargets.delete(frame.requestId);
					const chat = this.chats.find((candidate) => candidate.id === askedFor) ?? (frame.conversationId ? this.chats.find((candidate) => candidate.conversationId === frame.conversationId) : undefined) ?? this.#activeChat();
					if (chat) {
						chat.debug = frame.debug;
						// The snapshot names the model this conversation is on, so it is also what retires numbers
						// that were measured on a different one.
						this.#keepNumbersFor(chat, modelName(frame.debug));
					}
				}
				if (frame.subagents) {
					// Routed by the request id: the snapshot carries no conversation id and the dispatcher echoes
					// none (src/server/index.ts:302), so this is the only thing that tells a late answer for a chat
					// you left apart from the one on screen. `requestId` is required on a result frame.
					const askedFor = this.#fleetTargets.get(frame.requestId);
					this.#fleetTargets.delete(frame.requestId);
					const chat = this.chats.find((candidate) => candidate.id === askedFor);
					// And nowhere when its chat is gone: `deleteSession` can remove a chat while its read is in
					// flight, and a reply addressed to that chat is not the one on screen's.
					if (chat) chat.fleet = frame.subagents;
				}
				if (frame.subagentTranscript) {
					// The drilldown answer, written through the request id for the same reason as the snapshot above,
					// and into the row's own read object — which is what keeps an answer for a conversation you left
					// off the screen that is up now.
					const read = this.#transcriptReads.get(frame.requestId);
					// Retired already by the page's own wait, or never ours: "nothing answered" is that row's answer
					// now, and a transcript arriving after it would sit under a sentence saying there is none.
					if (read) {
						this.#transcriptReads.delete(frame.requestId);
						read.loading = false;
						if (frame.subagentTranscript.ok) read.entries = frame.subagentTranscript.entries;
						else read.failure = frame.subagentTranscript.reason;
					}
				}
				if (frame.subagentControl) {
					// The control's answer, routed by the request id that asked for it — the frame names no
					// conversation, and the chat that pressed the button may be one you left. An answer that
					// arrives after the page's own wait is **dropped**: that row has already told the operator
					// the outcome is unknown, and its status is a fleet frame's to change, not this one's.
					const asked = this.#controls.get(frame.requestId);
					this.#controls.delete(frame.requestId);
					if (asked) {
						asked.controls[asked.agentId] = { phase: "done", verb: asked.verb, outcome: frame.subagentControl };
					}
				}
				if (frame.scheduler) this.scheduler = frame.scheduler;
				if (frame.secrets) {
					this.secrets = frame.secrets;
					// A snapshot is the truth about the vault, so a refusal that came before it stops being shown.
					this.#errors.secrets = undefined;
				}
				if (frame.revealed) {
					// The value arrives here and nowhere else. Its row's use count is deliberately not refreshed
					// for it: that would be a second round trip to show a number nobody is waiting for.
					this.revealed = frame.revealed;
				}
				if (frame.memory) {
					this.memories = frame.memory;
					// A snapshot is the truth about the store, so a refusal that came before it stops being shown.
					this.#errors.memory = undefined;
				}
				if (frame.mcpStatus) {
					this.mcpStatus = frame.mcpStatus;
					this.mcpChecking = false;
					// A status this fresh was taken after a sign-in ended, so the URL and the paste box have
					// nothing left to be for.
					this.mcpSignIn = undefined;
					this.mcpSigningIn = false;
				}
				if (frame.pi) {
					this.piVersions = frame.pi;
					this.piBusy = false;
				}
				if (frame.packages) {
					this.packages = frame.packages;
					this.packagesBusy = false;
					// The list is what the last install or removal produced, so a refusal that came before it
					// stops being shown.
					this.#errors.config = undefined;
				}
				if (frame.subagentAgents) {
					this.subagentAgents = frame.subagentAgents;
					// The write's own reply carries the refreshed list, so the click is over when this lands —
					// and it is the reply holding `copied`/`skipped`/`ignored`, which the section prints.
					this.subagentAgentsBusy = false;
				}
				this.#pendingRequest.get(frame.requestId)?.(frame);
				this.#pendingRequest.delete(frame.requestId);
				return;
			}
			case "error": {
				// A panel's own failure belongs in that panel, not on the chat's error line.
				if (frame.requestId && this.#updateRequests.delete(frame.requestId)) {
					this.updateError = frame.message;
					this.updateInstalling = false;
					return;
				}
				// Look the request's lane up once: this refusal is said in that lane's view.
				const lane = frame.requestId ? this.#requests.get(frame.requestId) : undefined;
				if (frame.requestId) this.#requests.delete(frame.requestId);
				// A queue that refused to answer (`npm run serve` has none) is said in the scheduler section,
				// not on the chat — and nothing else that failed conversation is.
				if (lane === "scheduler") {
					this.#errors.scheduler = frame.message;
					return;
				}
				// A conversation the server has forgotten — a new process, or a session it evicted — would make
				// every later command fail. It is recovered from rather than reported: the page reopens the
				// session it was showing as a conversation of its own, so the chat comes back by itself.
				if (frame.code === "unknownConversation" && frame.conversationId) {
					const chat = this.chats.find((candidate) => candidate.conversationId === frame.conversationId);
					if (chat && !chat.rebinding) {
						this.#recover(chat);
						return;
					}
					// A conversation this page no longer holds: nothing to recover, and nothing a user can act on.
					if (!chat) return;
				}
				// A failure that names a chat is that chat's, even when the chat is not the one on screen.
				const about = frame.conversationId ? this.chats.find((candidate) => candidate.conversationId === frame.conversationId) : undefined;
				if (about) about.error = frame.message;
				else this.pageError = frame.message;
				if (lane) {
					// The refusal is said in its lane's view (settings, Secrets, Memory) on top of being the
					// page's last error, exactly as the per-resource fields did.
					this.#errors[lane] = frame.message;
					if (lane === "config") {
						// A failed probe leaves nothing to show, so the button goes back to being pressable.
						this.mcpChecking = false;
						// Same for a sign-in that failed or was cancelled: the URL is only worth showing while the
						// sign-in that produced it is alive.
						this.mcpSignIn = undefined;
						this.mcpSigningIn = false;
						// And an install the server refused (a source it could not fetch) leaves the list as it was:
						// the button goes back to being pressable. Same for a pi version the server would not move to.
						this.packagesBusy = false;
						this.piBusy = false;
						// And an import the server refused — today, a source directory that is not there — leaves the
						// dir exactly as it was, so the click has to be possible again once the sentence is said.
						this.subagentAgentsBusy = false;
					} else if (lane === "secrets") {
						// A reveal the vault refused (a name that is not there) leaves nothing to hide, and a failed
						// write leaves the snapshot as it was — both are said once, in the panel that asked.
						this.revealed = undefined;
					}
				}
				return;
			}
		}
	}
}

/** The last thing the assistant said, for a notification body. Empty turns fall back to a plain sentence. */
function lastSpoken(transcript: Transcript): string {
	for (let index = transcript.messages.length - 1; index >= 0; index -= 1) {
		const message = transcript.messages[index];
		if (!message || message.role !== "assistant") continue;
		const text = message.blocks
			.filter((block) => block.kind === "text")
			.map((block) => (block.kind === "text" ? block.text : ""))
			.join(" ")
			.replace(/\s+/g, " ")
			.trim();
		if (text) return text.length > 160 ? `${text.slice(0, 157)}…` : text;
	}
	return "Finished its turn.";
}

let chatCounter = 0;
let counter = 0;
function nextId(): string {
	return `ui-${++counter}`;
}
