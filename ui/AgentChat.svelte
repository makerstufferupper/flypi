<script lang="ts">
	import type { FlypiAppState } from "./lib/app-state.svelte.ts";
	import { controlBusy, controlLine, fleetRowById, fleetRowText, openable, steerSendable, transcriptLine, transcriptUsageText, TRANSCRIPT_OMITS } from "./lib/fleet-view.ts";
	import MessageBody from "./MessageBody.svelte";

	/**
	 * One subagent's chat in the main column (T53). The transcript block and the controls are the activity
	 * panel's fleet row, moved: the same read states, the same gating (`ui/lib/fleet-view.ts` decides), the
	 * same message layout. The steer draft is component state, like the panel's `drafts` were — an unsent box
	 * is not page state (decision 5).
	 */
	let { app, agentId }: { app: FlypiAppState; agentId: string } = $props();

	const row = $derived(fleetRowById(app.fleet, agentId));
	const text = $derived(row ? fleetRowText(row) : undefined);
	const read = $derived(app.fleetTranscript(agentId));
	const control = $derived(app.fleetControl(agentId));
	const busy = $derived(controlBusy(control));
	let draft = $state("");

	// The draft belongs to the agent it was typed for: switching the viewed agent empties the box rather than
	// handing one agent's message to another's wire.
	$effect(() => {
		agentId; // re-runs when the viewed agent changes
		draft = "";
	});
</script>

<!-- The single root is the layout's contract: `.main` is `display: contents` (ui/app.css), so every root node
     would auto-place as its own grid item. `class="chat"` is the same single-root placement Chat.svelte
     carries — the panel styling and column position come from the existing `.chat` rules. -->
<section class="chat" aria-label="Agent chat">
<!-- The way out is this view's own (decision 4); the sidebar is the navigation home and a session switch
     clears the view. The agent can leave the snapshot while this is open — a fleet frame replaces the record
     — so the name is only ever rendered when the row is there: the view keeps its way back and drops the
     name rather than inventing one, and the transcript read stands on its own. -->
<header class="agent-head">
	<button type="button" data-role="agent-back" onclick={() => app.closeAgentChat()}>back to the conversation</button>
	{#if row && text}
		<h2 data-role="agent-name">{text.title}</h2>
		<p class="fleet-meta" data-role="agent-meta">{text.meta}</p>
	{/if}
</header>

<!-- The row's transcript, in the conversation's own message layout: `subagentTranscript` answers in the
     page's own message shape, so this is the same `MessageBody` the drilldown used, not a second one. The
     states are `FleetTranscriptRead`'s: reading, one of the failure sentences or the empty line
     (`transcriptLine`), or the entries with what they omit said on the screen (`TRANSCRIPT_OMITS`). -->
{#if read}
	{@const line = transcriptLine(read)}
	<div class="fleet-transcript" data-role="fleet-transcript" data-agent={agentId}>
		{#if line}
			<p class="fleet-transcript-line" data-role="transcript-line">{line}</p>
		{:else}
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

<!-- The two controls, gated exactly as the panel's row was (decision 5): `openable(row)` for the block,
     `controlBusy` for the disabled state, `steerSendable` for send. `stop`'s caption is the caveat, in the
     button's own name — upstream does **not** cascade, so an agent's own children keep running. -->
{#if row && text && openable(row)}
	<div class="fleet-controls" data-role="fleet-controls" data-agent={agentId}>
		<button
			type="button"
			class="fleet-stop"
			data-role="fleet-stop"
			disabled={busy}
			onclick={() => app.stopFleetAgent(agentId)}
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
			oninput={(event) => (draft = event.currentTarget.value)}
		/>
		<button
			type="button"
			class="fleet-send"
			data-role="fleet-send"
			disabled={!steerSendable(draft, busy)}
			onclick={() => app.steerFleetAgent(agentId, draft)}
		>send</button>
	</div>
{/if}

{#if control}
	<!-- What the control is doing, then what the host said. Never what the agent's status is: that is the
	     fleet frame's own field, shown in the header, and this line does not speak for it. -->
	<p class="fleet-outcome" data-role="fleet-outcome" data-agent={agentId}>{controlLine(control)}</p>
{/if}
{#if text?.noControlReason}
	<p class="fleet-nocontrol">{text.noControlReason}</p>
{/if}
{#if text?.noTranscriptReason}
	<p class="fleet-notranscript" data-role="fleet-notranscript">{text.noTranscriptReason}</p>
{/if}
</section>