<script lang="ts">
	import type { FlypiAppState } from "./lib/app-state.svelte.ts";
	import { FollowNewest } from "./lib/follow.ts";
	import { controlBusy, controlLine, fleetGroups, fleetNodeKey, fleetRowText, openable, steerSendable, transcriptLine, transcriptUsageText, workflowLine, TRANSCRIPT_OMITS, type FleetNode } from "./lib/fleet-view.ts";
	import { formatCache, type RenderedMessage, type Transcript, type ToolCard } from "../src/shared/transcript.ts";
	import { nextPhase, type GoalAction, type GoalPhase } from "../src/shared/goal-phase.ts";
	import type { TaskItem, TaskStatus } from "../src/agent/goals.ts";
	import type { FleetRow } from "../src/server/protocol.ts";
	import MessageBody from "./MessageBody.svelte";

	// `GOAL_TOOL`/`TASK_TOOL` in `src/agent/goals.ts`, spelled out rather than imported: that module reads
	// `node:crypto` and `node:fs`, and this component is in the browser bundle. Only its types come over.
	const GOAL_TOOL = "goal";
	const TASK_TOOL = "task_write";

	let {
		app,
		sheet = false,
		onsheet,
	}: { app: FlypiAppState; sheet?: boolean; onsheet?: () => void } = $props();

	/**
	 * The machinery behind the answers, in the order the turn produced it: thinking, tool calls with
	 * their live output, and results that arrived with no card. The middle panel keeps only the
	 * conversation; nothing here is a second copy of the transcript — it is the same view model.
	 */
	type Entry =
		| { kind: "thinking"; text: string }
		| { kind: "tool"; card: ToolCard }
		| { kind: "orphan"; text: string; isError: boolean };

	const entries = $derived.by(() => {
		const listed: Entry[] = [];
		const messages: RenderedMessage[] = app.transcript.streaming
			? [...app.transcript.messages, app.transcript.streaming]
			: app.transcript.messages;
		for (const message of messages) {
			for (const block of message.blocks) {
				if (block.kind === "thinking") listed.push({ kind: "thinking", text: block.text });
				// A tool call with no card has only half streamed; there is no state to show yet.
				else if (block.kind === "tool-call") {
					const card = app.transcript.tools[block.id];
					if (card) listed.push({ kind: "tool", card });
				} else if (block.kind === "tool-result") {
					listed.push({ kind: "orphan", text: block.output, isError: block.isError });
				}
			}
		}
		return listed;
	});

	let debugOpen = $state(false);

	// The newest entry should stay on screen: the panel is where you watch a turn happen. Scroll up
	// and it stops pulling you back down, so reading older output survives the next tool call — and the
	// place belongs to the session, so switching chats does not inherit the last one's scroll position.
	let list = $state<HTMLOListElement | undefined>();
	const follow = new FollowNewest();

	function placedIn(): string | undefined {
		return app.sessionPath ?? app.conversationId;
	}

	function onScroll() {
		follow.remember(placedIn(), list);
	}

	$effect(() => {
		entries; // re-runs on any change to the list, including a card's output growing
		if (!list) return;
		if (follow.switched(placedIn())) follow.land(placedIn(), list);
		else follow.keep(list);
	});

	/**
	 * The sheet grows to its height over 0.18s, and while it is closed the list is `display: none`, so it
	 * comes back at the top. Land at the newest entry once the height has settled, or the one line the
	 * peek advertised ("running bash · 5 entries") is not the line you are shown. `reduced-motion` removes
	 * the transition, not the wait, so the timer is the one path that covers both.
	 */
	let wasOpen = false;
	$effect(() => {
		if (sheet === wasOpen) return;
		wasOpen = sheet;
		const node = list;
		if (!sheet || !node) return;
		const land = () => follow.land(placedIn(), node);
		const timer = setTimeout(land, 220);
		return () => clearTimeout(timer);
	});

	/** The tool still running, if any: what the closed sheet's one line says first. */
	const runningTool = $derived.by(() => {
		for (const entry of entries) if (entry.kind === "tool" && entry.card.state === "running") return entry.card;
		return undefined;
	});

	/**
	 * The peek line — the whole of the closed sheet. It has to be worth the 51px: what is running, how much
	 * has happened, and the round when a goal is driving. The same values the open panel shows, composed
	 * here because Svelte's interpolated multi-branch text is what eats the `ui/**` branch floor.
	 */
	const peekLabel = $derived.by(() => {
		const count = `${entries.length} ${entries.length === 1 ? "entry" : "entries"}`;
		if (runningTool) return `running ${runningTool.name} · ${count}`;
		if (goal?.round) return `Activity · ${entries.length} · ${goal.round}`;
		if (!entries.length) return "Activity · nothing yet";
		return `Activity · ${count}`;
	});

	function toggle() {
		debugOpen = !debugOpen;
		// Ask when it is opened, not on a timer: the debug view is a snapshot of the live session.
		if (debugOpen) {
			app.showDebug();
			// The queue is the daemon's, not the conversation's, so it is a separate request — and this is the
			// only place it is shown (docs/architecture.md Phase 4.5).
			app.loadScheduler();
		}
	}

	function duration(card: ToolCard): string {
		if (card.startedAt === undefined || card.endedAt === undefined) return "";
		return ` · ${((card.endedAt - card.startedAt) / 1000).toFixed(1)}s`;
	}

	/**
	 * The goal and its checklist, read off the tool cards alone (docs/goals.md 9.4): a session reopened from its
	 * file replays messages and nothing else, so the cards are the only goal view that survives it. Only a `done`
	 * card counts — the tool refuses a bad write with no list in the result, and a refusal must not repaint one.
	 *
	 * The strings are composed here rather than in the template: Svelte compiles every interpolated expression in
	 * text position into a nullish branch, and those are what has been eating the `ui/**` branch floor
	 * (docs/testing.md).
	 */
	const goal = $derived(goalOf(app.transcript));
	const tasks = $derived(tasksOf(app.transcript));

	const GLYPH: Record<TaskStatus, string> = { completed: "✓", in_progress: "◐", pending: "○" };

	/** Where the conversation's own `goal` calls left it: the last objective, and the last phase it moved to.
	 *  The driver's cap-block is an entry rather than a card, so a goal the round limit stopped still reads
	 *  `active` here (docs/goals.md risk 10). */
	function goalOf(transcript: Transcript): { objective: string; phase: string; round: string } | undefined {
		let objective = "";
		let phase = "";
		let maxRounds: number | undefined;
		for (const card of Object.values(transcript.tools)) {
			if (card.name !== GOAL_TOOL || card.state !== "done") continue;
			// Only a `done` card is counted. The typebox schema (`goals.ts`, `enum: [...GOAL_ACTIONS]`) guards a live
			// call, not a replay: a session file written elsewhere can carry a card whose action this build never saw,
			// and `nextPhase` leaves such a goal where it found it.
			const args = card.args as { action?: GoalAction; objective?: string; max_rounds?: number } | undefined;
			if (!args?.action) continue;
			if (args.action === "clear") {
				objective = "";
				phase = "";
				maxRounds = undefined;
				continue;
			}
			if (args.objective) objective = args.objective;
			if (args.max_rounds !== undefined) maxRounds = args.max_rounds;
			// The cast describes where the walk starts: `""` is "no goal yet", and an action that does not move the
			// goal — `edit`, or one this build does not know — answers with the phase it was given, `""` included.
			phase = nextPhase(args.action, phase as GoalPhase);
		}
		if (!objective) return undefined;
		return { objective, phase, round: roundLine(transcript.goalRound, maxRounds) };
	}

	/** `Round 3/16`. The cap is only in the cards when `create` was given `max_rounds`, and the round only
	 *  arrives with the live entries, so a reopened conversation shows neither and says nothing instead. */
	function roundLine(round: number | undefined, maxRounds: number | undefined): string {
		if (round === undefined) return "";
		return maxRounds === undefined ? `Round ${round}` : `Round ${round}/${maxRounds}`;
	}

	/** The last list the tool accepted. Every call replaces the whole list, so that write is the whole truth. */
	function tasksOf(transcript: Transcript): TaskItem[] {
		let list: TaskItem[] = [];
		for (const card of Object.values(transcript.tools)) {
			if (card.name !== TASK_TOOL || card.state !== "done") continue;
			const written = (card.args as { tasks?: TaskItem[] } | undefined)?.tasks;
			if (written) list = written;
		}
		return list;
	}

	function taskLine(task: TaskItem): string {
		return `${GLYPH[task.status] ?? "○"} ${task.content}`;
	}

	/**
	 * The subagents of the conversation on screen, as the list should walk them. `app.fleet` is the active
	 * chat's snapshot and nothing else (ui/lib/app-state.svelte.ts:232); the order, the nesting, the workflow
	 * groups and every string on a row are `ui/lib/fleet-view.ts`'s, so this component only iterates.
	 */
	const fleet = $derived(fleetGroups(app.fleet));
	/**
	 * What the operator has typed into a row's steer box, keyed by agent id (T46.6.3). It lives here and not in
	 * `FlypiAppState` because nothing about it is a fact the page has to remember: it is a box that has not
	 * been sent, and `steerSendable` is what reads it.
	 */
	const drafts = $state<Record<string, string>>({});
	// `""` for "no snapshot yet", which is the fourth state and renders no section at all (decision 8).
	const availability = $derived(app.fleet?.availability ?? "");

</script>

<!-- One row of the fleet: its name, what it has done, and — when the host can reach neither its controls nor
     its transcript — why. A row the operator can open gets one button, and opening it puts that agent's own
     transcript under the row: read-only, and in the conversation's own message layout (`ui/MessageBody.svelte`),
     because `subagentTranscript` answers in the page's own message shape rather than a second one. Nothing here
     can steer, stop or answer the agent — that is T46.6.3. -->
{#snippet fleetRow(row: FleetRow, children: FleetNode[])}
	{@const text = fleetRowText(row)}
	{@const read = app.fleetTranscript(row.id)}
	{@const control = app.fleetControl(row.id)}
	{@const busy = controlBusy(control)}
	{@const draft = drafts[row.id] ?? ""}
	<li data-agent={row.id} data-kind={row.type} data-status={row.status}>
		<span class="fleet-title">{text.title}</span>
		<!-- The gap between the two spans is text, not styling: as `content:` in `ui/app.css` it went unseen by a
		     screen reader and by a page without styles, which read `…plans the workrunning`. The `" · "` inside the
		     meta has always been real text, so this one is too, hidden from the accessible name. -->
		<span class="fleet-sep" aria-hidden="true"> · </span>
		<span class="fleet-meta">{text.meta}</span>
		{#if openable(row)}
			<!-- A `<button>` so it is reachable, focusable and spoken by its own name: the row is a list item, and
			     a click handler on that would be a control with no keyboard route and no name. The name names the
			     agent it opens, not the row, because two rows of one type differ only by what they were told to do. -->
			<button
				type="button"
				class="fleet-open"
				data-role="fleet-open"
				aria-expanded={read !== undefined}
				aria-label={`Open transcript for ${text.title}`}
				onclick={() => app.toggleFleetTranscript(row.id)}
			>transcript</button>
		{/if}
		{#if openable(row)}
			<!-- The two controls (`ui/lib/fleet-view.ts` decides which rows have them). They are buttons and a
			     text field, not a click on the row: each does one thing to one named agent, and the row itself
			     stays a list item that does nothing. `stop`'s caption is the caveat, in the button's own name —
			     upstream does **not** cascade, so an agent's own children keep running (plan decision 7), and a
			     stop is an awaiting call: the row's status will not move until a fleet frame moves it. -->
			<div class="fleet-controls" data-role="fleet-controls" data-agent={row.id}>
				<button
					type="button"
					class="fleet-stop"
					data-role="fleet-stop"
					disabled={busy}
					onclick={() => app.stopFleetAgent(row.id)}
				>stop <span class="fleet-caveat">· stops this agent only</span></button>
				<input
					class="fleet-steer"
					data-role="fleet-steer-input"
					type="text"
					maxlength="8000"
					placeholder="steer this agent"
					aria-label={`Steer ${text.title}`}
					disabled={busy}
					value={draft}
					oninput={(event) => (drafts[row.id] = event.currentTarget.value)}
				/>
				<button
					type="button"
					class="fleet-send"
					data-role="fleet-send"
					disabled={!steerSendable(draft, busy)}
					onclick={() => app.steerFleetAgent(row.id, draft)}
				>send</button>
			</div>
		{/if}
		{#if control}
			<!-- What the control is doing, then what the host said. Never what the agent's status is: that is the
			     fleet frame's own field, shown above, and this line does not speak for it. -->
			<p class="fleet-outcome" data-role="fleet-outcome" data-agent={row.id}>{controlLine(control)}</p>
		{/if}
		{#if text.noControlReason}
			<p class="fleet-nocontrol">{text.noControlReason}</p>
		{/if}
		{#if text.noTranscriptReason}
			<!-- Decision 5: the rows that persist nothing get the reason, not a control. There is no request
			     behind this sentence and no click to make one — a button that always led to an empty panel would
			     teach the operator to distrust the panel. -->
			<p class="fleet-notranscript" data-role="fleet-notranscript">{text.noTranscriptReason}</p>
		{/if}
		{#if read}
			{@const line = transcriptLine(read)}
			<!-- Inline under the row it belongs to, so the answer stays next to the thing it answers, and inside
			     the row so the list stays keyed the way it was (`fleetNodeKey`): an open `<details>` above this
			     must survive a frame that sorts a new row in front of it (T46.5 live, live L11). -->
			<div class="fleet-transcript" data-role="fleet-transcript" data-agent={row.id}>
				{#if line}
					<p class="fleet-transcript-line" data-role="transcript-line">{line}</p>
				{:else}
					<!-- What the entries leave out, on the screen rather than only in a comment (`TRANSCRIPT_OMITS`).
					     Static, and unconditional inside a block that already rendered: a failure line above explains a
					     different absence and does not carry this one. -->
					<p class="fleet-transcript-note" data-role="transcript-note">{TRANSCRIPT_OMITS}</p>
					<ol class="fleet-transcript-list" data-role="transcript-entries">
						{#each read.entries as message}
							<li class="msg" data-role={message.role}>
								<MessageBody {message} usageText={transcriptUsageText(message.usage)} />
							</li>
						{/each}
					</ol>
				{/if}
			</div>
		{/if}
		{#if children.length}
			<ul class="fleet-children">
				{#each children as child (fleetNodeKey(child))}
					{@render fleetNode(child)}
				{/each}
			</ul>
		{/if}
	</li>
{/snippet}

{#snippet fleetNode(node: FleetNode)}
	{#if node.kind === "workflow"}
		<!-- The fan-out is one node, collapsed by default: it can be sixteen rows, and the turn you are
		     watching stays the panel's main content. `<details>` is this panel's own pattern (`:237`). -->
		<li class="fleet-workflow" data-workflow={node.workflowId}>
			<details>
				<summary>{workflowLine(node)}</summary>
				<ul class="fleet-children">
					<!-- A workflow member is a leaf: `fleetGroups` collects it into the group rather than nesting
					     it under a parent, so it takes the same row body as any other agent. -->
					{#each node.rows as member}
						{@render fleetRow(member, [])}
					{/each}
				</ul>
			</details>
		</li>
	{:else}
		{@render fleetRow(node.row, node.children)}
	{/if}
{/snippet}

<aside class="activity-panel" id="flypi-activity" aria-label="Thinking and tool activity">
	<!-- The sheet's only control, in both states: closed it is the peek line, open it stays at the top of the
		 panel. A bar button would be a second toggle to keep in agreement with this one. -->
	<button
		type="button"
		class="sheet-handle"
		aria-controls="flypi-activity"
		aria-expanded={sheet}
		title={sheet ? "Close the activity sheet" : "Open the activity sheet"}
		onclick={() => onsheet?.()}
	>
		{peekLabel}
	</button>

	{#if goal}
		<section class="goal-block" data-role="goal">
			<h2>Goal <span class="goal-phase" data-role="goal-phase">{goal.phase}</span></h2>
			<p class="goal-objective">{goal.objective}</p>
			{#if goal.round}
				<p class="goal-round" data-role="goal-round">{goal.round}</p>
			{/if}
		</section>
	{/if}

	{#if tasks.length}
		<section class="task-block">
			<h2>Tasks <span class="count">{tasks.length}</span></h2>
			<ul class="tasks" data-role="tasks">
				{#each tasks as task}
					<li data-status={task.status}>{taskLine(task)}</li>
				{/each}
			</ul>
		</section>
	{/if}

	{#if availability === "available"}
		<!-- The fleet is not a transcript block, so it is its own section rather than another `Entry` (D2):
		     the activity count, the follow-newest scroll and the peek line keep answering to the turn alone.
		     A row that cannot be opened says so in words; one that can has a single button, and it opens a
		     transcript nobody can write into from here. -->
		<section class="fleet-block" data-role="fleet-block">
			<h2>Subagents</h2>
			{#if fleet.length}
				<ul class="fleet" data-role="fleet">
					<!-- Keyed on the node's own identity rather than its index: a later frame can sort a new row in
					     front of an opened group (a nested child lands seconds after its parent), and by index that
					     rebuilds the group's `<details>` and closes it under the operator. -->
					{#each fleet as node (fleetNodeKey(node))}
						{@render fleetNode(node)}
					{/each}
				</ul>
			{:else}
				<!-- shortcut: a cyclic parent graph lands here too — `fleetGroups` drops every member of a cycle, so a fleet that does have rows is told there are none; T46.5.4 or a later task can give that case its own arm. -->
				<!-- What a fresh root shows on day one. There is no approval dialog in flypi: a tool named on
			     the ask-before-use list is refused outright (`src/agent/permission-gate.ts:22-29`), and
			     `ensureSubagentDefaults` seeds all four subagent tools onto it — so the line names the file
			     that decides it and the lever that clears it (taking the name off that list), and promises no
			     prompt (decision 8a).
			     shortcut: `permission-gate.ts:26-29`'s own reason tells the model to have the user *add* the
			     name, which is the opposite of `needsApproval`'s rule; this line follows the gate. -->
				<p class="fleet-none" data-role="fleet-empty">
					nothing yet — a tool named in permissions.askBeforeUse in .flypi/agent/settings.json is
					refused; removing the name from that list is what lets the tool run, and a fresh root
					starts with all four subagent tools named there.
				</p>
			{/if}
		</section>
	{:else if availability === "unavailable"}
		<!-- `unknown` renders nothing at all: it is the open question of a 5 s discovery window
		     (`src/server/protocol.ts:564-576`), and a line about it is a spinner that answers nothing. -->
		<section class="fleet-block" data-role="fleet-block">
			<h2>Subagents</h2>
			<p class="fleet-none" data-role="fleet-unavailable">subagents do not answer in this conversation.</p>
		</section>
	{/if}

	<h2>Activity <span class="count" data-role="count">{entries.length}</span></h2>

	{#if !entries.length}
		<p class="activity-empty">nothing yet — thinking and tool output land here</p>
	{/if}

	<ol class="activity" bind:this={list} onscroll={onScroll}>
		{#each entries as entry}
			<li>
				{#if entry.kind === "thinking"}
					<!-- Expanded: unlike the chat, this panel is nothing but machinery, so there is nothing to keep out of the way. -->
					<details class="thinking" open><summary>thinking</summary><pre>{entry.text}</pre></details>
				{:else if entry.kind === "tool"}
					<article class="tool-card" data-tool={entry.card.name} data-state={entry.card.state}>
						<header>
							<span class="tool-name">{entry.card.name}</span>
							{#if entry.card.args}<code class="tool-args" data-role="args">{JSON.stringify(entry.card.args)}</code>{/if}
							<span class="tool-state">{entry.card.state}{duration(entry.card)}</span>
						</header>
						{#if entry.card.output}
							<pre class="tool-output" data-role="output">{entry.card.output}</pre>
						{/if}
					</article>
				{:else}
					<pre class="orphan-result" data-error={String(entry.isError)}>{entry.text}</pre>
				{/if}
			</li>
		{/each}
	</ol>

	<footer>
		<!-- Still the session's own snapshot, just no longer a panel of its own (docs/architecture.md). -->
		<button type="button" class="debug-toggle" onclick={toggle}>{debugOpen ? "Hide debug" : "Debug"}</button>

		{#if debugOpen && app.debug}
			<h2>System prompt</h2>
			<pre class="system-prompt">{app.debug.systemPrompt}</pre>

			<h2>Active tools</h2>
			<ul class="active-tools">
				{#each app.debug.activeTools as tool}
					<li>{tool}</li>
				{/each}
			</ul>

			<h2>Injected memory</h2>
			<!-- What went into this turn, not what a recall would return now (docs/architecture.md Phase 4). -->
			<pre class="memory-block">{app.debug.memoryBlock ?? "no memory block injected"}</pre>
		{:else if debugOpen}
			<p class="debug-empty">no debug info yet</p>
		{/if}

		{#if debugOpen}
			<!-- What the injected block cost the prompt cache (docs/prompt-cache.md Phase 4.6 A2). These are
			     the reducer's own `turn`/`total` sums — the same accounting `src/memory/recall.ts` writes into
			     the `turns` row — so the number on screen and the number in the store cannot drift. "This
			     conversation" covers everything the session holds, including history a reopened chat re-seeded. -->
			<h2>Prompt cache</h2>
			<pre class="cache-usage" data-role="cache">{app.transcript.running ? "this turn" : "last turn"}: {formatCache(app.transcript.turn)}
this conversation: {formatCache(app.transcript.total)}</pre>

			<!-- What the daemon has queued and what it last changed. Every maintenance job writes a
			     `job_runs` row, so this is that record rather than a status the process remembers. -->
			<h2>Scheduler</h2>
			{#if app.resourceError("scheduler")}
				<p class="scheduler-empty" data-role="scheduler-error">{app.resourceError("scheduler")}</p>
			{:else if !app.scheduler}
				<p class="scheduler-empty">no scheduler info yet</p>
			{:else}
				<ul class="scheduler-jobs" data-role="scheduler-jobs">
					{#each app.scheduler.jobs as job}
						<li data-kind={job.kind}>{job.kind} — {job.running ? "running" : `due ${job.nextRunAt}`}</li>
					{:else}
						<li class="muted">nothing queued</li>
					{/each}
				</ul>
				<ul class="scheduler-runs" data-role="scheduler-runs">
					{#each app.scheduler.jobRuns as run}
						<li data-kind={run.kind} data-status={run.status}>
							{run.kind} {run.status}{#if run.detail} — {run.detail}{/if}
						</li>
					{:else}
						<li class="muted">no job has run yet</li>
					{/each}
				</ul>
			{/if}
		{/if}
	</footer>
</aside>
