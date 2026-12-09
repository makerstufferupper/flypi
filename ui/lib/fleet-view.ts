/**
 * One pure view of a conversation's subagent fleet (T46.5.2).
 *
 * The wire hands the page a **flat** record of rows (`SubagentsSnapshot.agents`,
 * `src/server/protocol.ts:585-588`) with no order field, so everything the list looks like is decided here:
 * the order, the nesting and the workflow groups. It is a module rather than markup for two reasons. Two of
 * its rules hold only because of what T46.4 measured live — a fan-out arrives atomically in one frame, so
 * the order must come from `startedAt` and never from key or arrival order, and a nested child can land
 * 5.9 s after its parent, so a row naming an absent parent must survive at top level — and both are
 * pure-data questions a test has to reach without rendering. The other is the `ui/**` branch floor: the row
 * text and the group's line are composed here, where they are covered, because Svelte's interpolated
 * multi-branch text is what has been spending it (`ui/ActivityPanel.svelte`'s comment on `peekLabel`).
 *
 * Types only from the server, so nothing of `src/server/*` enters the browser bundle.
 */
import type { FleetRow, SubagentsSnapshot, SubagentControl, SubagentControlCode } from "../../src/server/protocol.ts";
// A value import, unlike the type-only one above, and deliberately so: `src/shared/transcript.ts` is already
// in the browser bundle (`ui/lib/app-state.svelte.ts:15`), and pricing a row twice — here and in the sidebar
// — is exactly the drift that file's `costOf` exists to prevent.
import { compact, usageOf } from "../../src/shared/transcript.ts";
import type { RenderedMessage, RenderedUsage } from "../../src/shared/transcript.ts";

/** The plain-English reason a row carries no steer or stop control (plan decision 10; T46.6 owns controls). */
const NO_CONTROL = "a nested or workflow agent cannot be steered or stopped by the host";

/**
 * The reason a row carries no transcript to open (plan decision 5). The same rows the host cannot steer are
 * the rows that persist nothing: only a top-level agent's session is written (`$SA/src/index.ts:521`), so
 * there is no file behind an owned child's row and a click would lead to an empty panel.
 */
const NO_TRANSCRIPT = "a nested or workflow agent keeps no transcript of its own";

/**
 * Why the open transcript region is showing no entries: the server's three reasons
 * (`SubagentTranscriptReason`, `src/server/protocol.ts:647`) plus the page's own — a read that never answered.
 */
export type FleetTranscriptFailure = "unknown-agent" | "no-transcript" | "unreadable" | "no-answer";

/** One row's transcript read, as the panel holds it (`ui/lib/app-state.svelte.ts` owns the writes). */
export interface FleetTranscriptRead {
	/** Is this row expanded? A closed row keeps its read so re-opening asks for nothing. */
	open: boolean;
	/** The read is on its way; the page's own wait is what retires it (`FLEET_READ_WAIT_MS`). */
	loading: boolean;
	/** The agent's own messages, in the shape the wire carries them (`SubagentTranscriptEntry`). */
	entries: RenderedMessage[];
	/** Why there are no entries, or `undefined` while there is still nothing to explain. */
	failure?: FleetTranscriptFailure;
}

/**
 * What the open transcript region says when it holds no entries. Four outcomes, four sentences: "the agent is
 * gone", "nothing was kept", "it was kept and cannot be opened" and "nothing answered" are different facts and
 * an operator told the wrong one looks in the wrong place. `""` is the fifth: the entries are the content.
 */
const FAILURE: Record<FleetTranscriptFailure, string> = {
	"unknown-agent": "that agent is gone from this conversation — there is nothing left to read.",
	"no-transcript": "this agent kept no transcript of its own.",
	unreadable: "its transcript was kept but cannot be read.",
	"no-answer": "flypi did not answer — nothing is waiting for it any more.",
};

/** While the read is outstanding. The wait is bounded (`FLEET_READ_WAIT_MS`), so this line always ends. */
const READING = "reading this agent's transcript…";
/** An agent that wrote a transcript and put nothing in it — not a failure, and not a blank panel either. */
const EMPTY_TRANSCRIPT = "this transcript holds nothing.";

/**
 * What the open transcript does **not** contain, said on the screen (T46.6.5, live L4(b)).
 *
 * The server reads, redacts and ships all five block kinds (`SubagentTranscriptEntry`,
 * `src/server/protocol.ts:617-621`); the page renders a child's message with the conversation's own renderer,
 * `ui/MessageBody.svelte`, whose `spoken()` filter draws text and image. So a child that ran eleven commands
 * opens as its prompt, its token counts and its last sentence — while its own row above reads `11 tool uses`.
 * That gap is a decision (the drilldown must not disagree with the chat, and tool output is the most
 * secret-bearing part of a transcript), but a decision carried only in a code comment leaves an operator unable
 * to tell "this child did nothing" from "this view does not show what it did". So the sentence is static and it
 * is on screen.
 */
export const TRANSCRIPT_OMITS = "thinking and tool calls are not shown here";

/**
 * One entry's usage line, priced the way the row above it is priced — the same `priced()` rule, so the two
 * cannot tell two stories about one zero (T46.6.5, live L4).
 *
 * `formatUsage` (`src/shared/transcript.ts:384`) always appends `$${cost.toFixed(4)}`, and for the conversation
 * that is its own decision: a chat line saying `$0.0000` is a real claim about a real message, and T46.6.5 did
 * not touch that shared choke point. Here it sat directly under a fleet row that prints no `$` for the same
 * zero. The token segments are written out rather than taken from `formatUsage`'s output — cutting a suffix off
 * a formatter's string would make the two lines drift silently — and `fleet-panel.test.ts` holds the priced arm
 * to `formatUsage`'s words byte for byte.
 */
export function transcriptUsageText(usage: RenderedUsage | undefined): string | undefined {
	if (!usage) return undefined;
	const tokens = `${compact(usage.input)} in / ${compact(usage.output)} out`;
	const cache = usage.cacheRead ? ` / ${compact(usage.cacheRead)} cached` : "";
	return priced(usage.cost) ? `${tokens}${cache} · $${usage.cost.toFixed(4)}` : `${tokens}${cache}`;
}

/**
 * What one row's control asked the host to do, and what came back
 * (`.scratch/plans/t46-6-plan.md` decisions 7 and 10; the wire is `SubagentControl`).
 *
 * Two phases and no third: a row the operator never pressed has **no entry at all** in the page's state, which
 * is what keeps a fleet of eleven rows from rendering eleven sentences about controls nobody pressed. And the
 * phase is the whole in-flight story — the row's own `status` comes from fleet frames and a control never
 * touches it, so a stop that has not answered cannot repaint its row as stopped (`.scratch/live/t46-6-spike.md`
 * measured a real stop taking 628 ms to unwind, and `settled: false` can take the whole 5 s bound).
 */
export type FleetControl =
	| { phase: "pending"; verb: FleetControlVerb }
	| { phase: "done"; verb: FleetControlVerb; outcome: SubagentControl };

/** The two controls a row has. `stop` reaches one agent; see `STOPPED` for why that is said out loud. */
export type FleetControlVerb = "stop" | "steer";

/**
 * The one line a row's control shows. Composed here for the reason every other fleet string is: the panel
 * iterates and this module decides, and an interpolated multi-branch sentence in markup is what spends the
 * `ui/**` branch floor.
 */
export function controlLine(control: FleetControl): string {
	if (control.phase === "pending") return control.verb === "stop" ? STOPPING : STEERING;
	const outcome = control.outcome;
	if (outcome.ok) {
		// A steer's success always carries `settled: false` — there is nothing to settle — so the settle flag is
		// read for a stop only. Decision 10: the reply was a success; `settled` says how far it got.
		if (control.verb === "steer") return STEERED;
		return outcome.settled ? STOPPED : STOP_UNSETTLED;
	}
	// `bad-request` is the one refusal that quotes the host, because the host's sentence *is* the reason: what it
	// wanted changed between the two of them. The others name a state of the agent, which the host words do not
	// explain to anyone who has not read `$SA`.
	return outcome.code === "bad-request" ? `${REFUSAL_PREFIX}${outcome.message}` : REFUSAL[outcome.code];
}

const STOPPING = "stopping this agent…";
const STEERING = "sending to this agent…";
/**
 * Decision 7: the caveat is the sentence, not a footnote. Upstream `abort()` mutates one record and
 * `waitForSettled` merely waits for that agent's tree, so a parent's children keep running — and an operator who
 * believed Stop killed the tree is wrong in the dangerous direction.
 */
const STOPPED = "stopped — only this agent; anything it spawned is still running.";
/** `settled: false` is not a failure: the stop was requested, and the agent has not finished unwinding yet. */
const STOP_UNSETTLED = "stop requested — this agent is still unwinding; anything it spawned is still running.";
const STEERED = "sent — this agent has your message.";

/**
 * The four refusals the page words itself. `owned` is the row's own `NO_CONTROL` claim in the host's mouth, so
 * the sentence on an owned row and the refusal on a row that offered a control cannot tell two stories —
 * `fleet-view.test.ts` holds them to the same two words.
 */
const REFUSAL: Record<Exclude<SubagentControlCode, "bad-request">, string> = {
	owned: "the host will not touch it — a parent agent or a workflow owns this agent.",
	"not-found": "that agent is gone from this conversation.",
	"not-running": "that agent already finished.",
	/**
	 * The one sentence that must claim nothing. Silence on this channel is what an extension that is not
	 * installed looks like, and a stop whose reply never arrived may have stopped the agent anyway — so this
	 * says the outcome is unknown rather than picking the story that reads better.
	 */
	"no-answer": "the host answered nothing — the outcome is unknown, and this agent may have stopped anyway.",
};

/** The fifth refusal: the host's own words, which are the reason (`src/server/subagent-control.ts` kept them verbatim). */
const REFUSAL_PREFIX = "the host refused the request: ";

/**
 * Why a row's steer box cannot be sent: the box is empty, or a control is already outstanding on that row.
 * Decided here, with `controlBusy`, so the button's `disabled` and the panel's click handler cannot disagree
 * about which click is a send.
 */
export function steerSendable(draft: string, busy: boolean): boolean {
	return !busy && draft.trim().length > 0;
}

/** Is one row's control in flight? The panel needs it for both buttons, and a row never pressed is not busy. */
export function controlBusy(control: FleetControl | undefined): boolean {
	return control?.phase === "pending";
}

export type FleetNode =
	| { kind: "agent"; row: FleetRow; children: FleetNode[] }
	| { kind: "workflow"; workflowId: string; rows: FleetRow[] };

/**
 * The snapshot as the list should walk it: top-level nodes in `startedAt` order, each nested child under
 * its parent, and every member of one workflow inside a single node at the place of its earliest member.
 *
 * `depth` is display, not truth — the parent link is the only thing that nests a row, and a parent that is
 * not in this snapshot is not a reason to drop the row.
 */
export function fleetGroups(snapshot: SubagentsSnapshot | undefined): FleetNode[] {
	if (!snapshot) return [];
	// Key order is the record's, and arrival order is the frame's; neither is the order things started.
	// A row that never reported a start time sorts first: it is the oldest thing the page knows about.
	const rows = Object.values(snapshot.agents).sort((a, b) => startedAt(a) - startedAt(b));

	const agents = new Map<string, Extract<FleetNode, { kind: "agent" }>>();
	const workflows = new Map<string, Extract<FleetNode, { kind: "workflow" }>>();
	// Every node, in the order its own start (or its earliest member's) put it. Children come off this list.
	const created: { node: FleetNode; parentKey: string | undefined }[] = [];
	for (const row of rows) {
		const workflowId = row.workflowId;
		if (workflowId !== undefined) {
			let group = workflows.get(workflowId);
			if (!group) {
				group = { kind: "workflow", workflowId, rows: [] };
				workflows.set(workflowId, group);
				// A group nests under nobody. A nested group has not been observed on 0.26.2 — 0 of 4
				// workflow rows carried `parentAgentId`, and the one `depth 2` row carried no `workflowId`
				// (`.scratch/live/t46-4-live.md:409-412`). But protocol.ts:539-540 declares the two as
				// independent `Optional`s, so a nested group is not schema-forbidden — if a row ever
				// carries both, it renders flat at top level: a wrong indent, no dropped row, no crash.
				created.push({ node: group, parentKey: undefined });
			}
			group.rows.push(row);
			continue;
		}
		const node: Extract<FleetNode, { kind: "agent" }> = { kind: "agent", row, children: [] };
		agents.set(row.id, node);
		created.push({ node, parentKey: row.parentAgentId });
	}

	const topLevel: FleetNode[] = [];
	for (const { node, parentKey } of created) {
		const parent = parentKey === undefined ? undefined : agents.get(parentKey);
		// A row naming itself as its parent would nest inside itself, so it would render nowhere.
		// shortcut: direct self-parent only; a longer cycle still drops its members — upgrade to a
		// visited-set walk up the chain if a nested fan-out is ever observed doing it.
		if (parent && parent !== node) parent.children.push(node);
		else topLevel.push(node);
	}
	return topLevel;
}

/**
 * One row out of a snapshot by agent id, for the agent chat's header (T53.1). Same walk as `fleetGroups`
 * reads by — the row's own `id`, never the record's key — so the two cannot disagree about which row a row
 * is. `undefined` for an unknown id or no snapshot yet.
 */
export function fleetRowById(snapshot: SubagentsSnapshot | undefined, id: string): FleetRow | undefined {
	return snapshot && Object.values(snapshot.agents).find((row) => row.id === id);
}

/**
 * The identity the page keys one node by, so that a frame adding a row cannot shift it to another index and
 * make Svelte rebuild it. That is not cosmetic here: a group's open state lives on its own `<details>`
 * element, and T46.4 measured a nested child landing **5.9 s** after its parent, so a frame that sorts a new
 * row in front of an opened group is the normal case rather than an edge one. Agent ids and workflow ids are
 * separate namespaces, so the group's key is prefixed rather than trusted to differ.
 */
export function fleetNodeKey(node: FleetNode): string {
	return node.kind === "agent" ? node.row.id : `wf:${node.workflowId}`;
}

/**
 * The sidebar treeview (T52.1): the newest-first, capped window over what `fleetGroups` returned.
 * `fleetGroups` hands its nodes oldest-first, so "the latest" is the tail read from the other end — no new
 * ordering rule, just the existing one reversed (T52 plan decision 4). The cap counts **top-level nodes
 * only**; a shown node brings ALL its children, because cutting a child from its parent is the one thing
 * `fleetGroups` went to some trouble to prevent.
 */
export const SIDEBAR_FLEET_LIMIT = 5;

/** Newest first, capped, with the dropped top-level nodes counted as `older`. */
export function sidebarTree(nodes: FleetNode[], limit: number): { nodes: FleetNode[]; older: number } {
	const reversed = [...nodes].reverse();
	return { nodes: reversed.slice(0, limit), older: Math.max(0, reversed.length - limit) };
}

/** One sidebar row: the two segments that fit 11 rem — the label, and the whole detail line as a tooltip. */
export function sidebarRowText(row: FleetRow): { label: string; hint: string } {
	const text = fleetRowText(row);
	return { label: text.title, hint: text.meta };
}

/** The "show older" button's words; the caller hides it entirely when `older === 0`. */
export function olderLine(older: number): string {
	return `show older · ${older} more`;
}

/**
 * The three strings one row shows: its name, the facts worth one line, and — when the host can neither reach
 * this agent nor read a transcript of it — why. Every segment is there only when the row actually carries it,
 * so a row from a route that reports nothing says `running` and nothing else.
 */
export function fleetRowText(row: FleetRow): { title: string; meta: string; noControlReason: string; noTranscriptReason: string } {
	const kind = row.type || "subagent";
	const title = row.description ? `${kind} · ${row.description}` : kind;
	const meta = [
		row.status,
		elapsed(row),
		row.model ?? "",
		thinking(row),
		row.toolUses === undefined ? "" : `${row.toolUses} tool uses`,
		cost(row),
	]
		.filter(Boolean)
		.join(" · ");
	// The extension's own discriminator, not `handle`: `isTopLevelAgent = parentAgentId === undefined &&
	// workflowId === undefined` ($SA/src/agent-manager.ts:141-145), which is what `rpc:steer` and `rpc:stop`
	// test before answering ($SA/docs/rpc.md:102, `assertOwned`) and what decides whether a child persists a
	// session at all (`$SA/src/index.ts:521`). `handle` was the plan's guess and live refuted it — 0 of 12 real
	// rows carried one, top-level included (.scratch/live/t46-5-live.md), so keying this off `handle` told the
	// operator that a plain top-level agent cannot be steered or stopped, and has no transcript to open.
	const owned = ownedBy(row);
	return { title, meta, noControlReason: owned ? NO_CONTROL : "", noTranscriptReason: owned ? NO_TRANSCRIPT : "" };
}

/**
 * Whether the host can read this agent's own transcript, so the panel knows which rows get a button
 * (T46.6.2, plan decision 5). It is `fleetRowText`'s tree rule and nothing else — a nested or workflow-owned
 * child never persists a session, so its row would open an empty panel — and it lives here for the same reason
 * the row text does: the panel iterates, this module decides.
 */
export function openable(row: FleetRow): boolean {
	return !ownedBy(row);
}

/** Which the two refusals are decided from, so they cannot disagree about which row they describe. */
function ownedBy(row: FleetRow): boolean {
	return row.parentAgentId !== undefined || row.workflowId !== undefined;
}

/**
 * The one line an open transcript region says instead of entries — `""` when the entries are its content. The
 * four arms are a table in `fleet-view.test.ts` rather than four branches in markup, which is what has been
 * spending the `ui/**` branch floor.
 */
export function transcriptLine(read: FleetTranscriptRead): string {
	// The wait outranks whatever the row held before: an open region says one thing, not a transcript and a spinner.
	if (read.loading) return READING;
	if (read.failure) return FAILURE[read.failure];
	return read.entries.length ? "" : EMPTY_TRANSCRIPT;
}

/**
 * The workflow group's own line: which fan-out it is, and how many members it collected. Composed here for
 * the reason `fleetRowText` is — the panel iterates and this module computes, and an interpolated
 * multi-branch expression in markup is what spends the `ui/**` branch floor.
 */
export function workflowLine(group: Extract<FleetNode, { kind: "workflow" }>): string {
	const n = group.rows.length;
	return `workflow ${group.workflowId} · ${n} ${n === 1 ? "member" : "members"}`;
}

/** A row's own start time, or the beginning of the epoch for one that never reported it. */
function startedAt(row: FleetRow): number {
	return row.startedAt ?? 0;
}

/** The run time, from the row's own measurement, else from its two stamps; `""` when it has neither. */
function elapsed(row: FleetRow): string {
	if (row.durationMs !== undefined) return seconds(row.durationMs);
	if (row.completedAt === undefined || row.startedAt === undefined) return "";
	return seconds(row.completedAt - row.startedAt);
}

/** `12.3s` — the same rounding `ui/ActivityPanel.svelte`'s `duration()` uses for a tool card. */
function seconds(ms: number): string {
	return `${(ms / 1000).toFixed(1)}s`;
}

/** The level that ran, with the level that was asked for when pi clamped it: `low → off`. */
function thinking(row: FleetRow): string {
	if (row.thinking === undefined || row.requestedThinking === undefined) return "";
	return row.requestedThinking === row.thinking ? row.thinking : `${row.requestedThinking} → ${row.thinking}`;
}

/**
 * The price, only when the provider priced it. The wire hands pi's `Usage` verbatim (`protocol.ts:556`
 * `Type.Unknown()`) and pi's `cost` is a **`Cost` object**: T46.5 live read `"cost":{"input":0,…,"total":0}`
 * on every one of 12 rows, never a number. So the value is read with the house accessor, `costOf` behind
 * `src/shared/transcript.ts:193-214 usageOf` — a number, or an object with a numeric `total` — which is also
 * what the sidebar prices with, so a row and a message cannot round the same number apart. An unpriced row
 * gets **no** cost segment: T46.4 measured `cost: null` on a real completed child and every route in use here
 * prices nothing (LM Studio, the free LAN model), so a `$0.0000` on every line is the misleading zero plan
 * decision 4 rejected — hence `> 0`, not merely "was a number". The precision is `formatUsage`'s
 * (`src/shared/transcript.ts:384`).
 */
function cost(row: FleetRow): string {
	const total = usageOf(row.usage)?.cost;
	return priced(total) ? `$${total.toFixed(4)}` : "";
}

/** A price the provider actually charged: no `usage`, a `null`, a `0` and a non-finite number are all "unpriced". */
function priced(value: number | undefined): value is number {
	return value !== undefined && Number.isFinite(value) && value > 0;
}
