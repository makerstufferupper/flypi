<script lang="ts">
	import type { FlypiAppState } from "./lib/app-state.svelte.ts";
	import type { SessionSummary } from "../src/server/protocol.ts";
	import { currentTheme, setTheme, type Theme } from "./lib/theme.ts";
	import { notificationState, notificationsSupported, notifyTurnDone, requestNotifications, setWantsNotifications, wantsNotifications, type NotificationState } from "./lib/notify.ts";
	import { sessionHint, sessionTitle } from "./lib/sessions.ts";
	import { fleetGroups } from "./lib/fleet-view.ts";
	import SidebarFleet from "./SidebarFleet.svelte";

	let {
		app,
		update,
		onclose,
	}: { app: FlypiAppState; update?: { version: string; ready: boolean } | null; onclose?: () => void } = $props();

	// The page's own setting, so it does not go through the app state or the socket.
	let theme = $state<Theme>(currentTheme() ?? "light");

	function toggleTheme() {
		theme = theme === "dark" ? "light" : "dark";
		setTheme(theme);
	}

	// The row you are in edits the same two strings the phone's top bar reads (ui/lib/sessions.ts): the
	// first message is the hint for a session that has no name yet, and a brand-new session has no first
	// message, so its field is blank by itself. A name you did not actually change sends nothing.

	// The row you are in is an inline rename field, so it fires on Enter and on clicking away;
	// a name you did not actually change sends nothing.
	function rename(current: string, event: Event) {
		const next = (event.currentTarget as HTMLInputElement).value.trim();
		if (next && next !== current.trim()) app.rename(next);
	}

	// Deleting is the one thing here that cannot be undone: the session file goes, and with it the
	// conversation. It goes straight away — the trash icon is deliberate, and a row is a click away.
	function remove(session: SessionSummary) {
		app.deleteSession(session.path);
	}

	/**
	 * The sessions with a turn running right now. A session keeps answering when you leave it, so the row is
	 * the only place that turn is visible — and the row on screen says it from its own transcript, since the
	 * daemon's list is only as fresh as the last fetch.
	 */
	const running = $derived(new Set(app.sessions.filter((session) => app.isRunning(session.path)).map((session) => session.path)));
	/** Sessions that finished a turn after you last looked at them: the row is bold until opened again. */
	const unread = $derived(new Set(app.sessions.filter((session) => app.isUnread(session.path)).map((session) => session.path)));

	// The fleet of the conversation on screen, grouped through `fleetGroups` (T52 plan decision 3). The activity
	// panel no longer lists subagents (T53.4): this tree is the page's fleet index, and its rows open the agent's
	// chat in the main column.
	const tree = $derived(fleetGroups(app.fleet));

	// Desktop notifications (ui/lib/notify.ts). The browser's permission can only be asked for from a
	// gesture, so this button is the one place that asks; the preference is the page's own, like the theme.
	let permission = $state<NotificationState>(notificationState());
	let wanted = $state(wantsNotifications());
	const notificationsLabel = $derived(
		permission === "unsupported"
			? "This browser has no desktop notifications"
			: permission === "denied"
				? "Desktop notifications are blocked in the browser"
				: permission !== "granted"
					? "Enable desktop notifications for finished sessions"
					: wanted
						? "Desktop notifications on — click to turn off"
						: "Desktop notifications off — click to turn on",
	);

	/**
	 * A confirmation in the page itself, for the one thing a desktop notification cannot report: whether the
	 * app sent one. If nothing appears at the OS but this line does, the browser or the system is holding it
	 * back, which is a different problem from the page not trying.
	 */
	let note = $state<string | undefined>(undefined);
	let noteTimer: ReturnType<typeof setTimeout> | undefined;
	function flash(text: string): void {
		clearTimeout(noteTimer);
		note = text;
		noteTimer = setTimeout(() => (note = undefined), 8_000);
	}
	$effect(() => () => clearTimeout(noteTimer));

	async function toggleNotifications() {
		if (permission === "unsupported" || permission === "denied") return;
		if (permission === "default") {
			permission = await requestNotifications();
			if (permission !== "granted") {
				flash("the browser did not allow notifications");
				return;
			}
			wanted = true;
		} else {
			wanted = !wanted;
		}
		setWantsNotifications(wanted);
		if (!wanted) {
			flash("desktop notifications are off");
			return;
		}
		// One immediately, as proof: it is the same call a finished turn makes, so if this appears the page
		// is doing its part, and anything missing later is the browser or the OS.
		notifyTurnDone({ title: "flypi — notifications on", body: "This is what the end of a turn looks like.", tag: "flypi-notifications" });
		flash("desktop notifications are on");
	}
</script>

<!-- `tabindex="-1"` is not a tab stop: it is how the phone's drawer takes focus when it opens (ui/App.svelte),
	 and `id` is what the hamburger's aria-controls points at. -->
<aside class="sidebar" id="flypi-sidebar" tabindex="-1">
	<!-- The title row carries the panel's identity and nothing else; the icons you can press are below it. -->
	<header class="panel-head">
		<!-- Each logo file is tinted for one palette and has no transparency, so only the one matching
			the theme goes in the DOM. The theme state is already here for the toggle below. -->
		<img class="logo" src={theme === "dark" ? "/flypi-logo-dark.jpeg" : "/flypi-logo-light.jpeg"} alt="" />
		<h1>flypi{#if !app.sessionPath} <span class="port">· new</span>{/if}</h1>
	</header>

	<!-- The actions get their own row rather than a share of the title row: five icons beside a 2.5rem logo
		is more than a 15rem panel holds, and a wrapping row splits them across two lines. Icons are a fixed
		size, so this row never wraps and they stay on one line. -->
	<div class="panel-actions">
		<button type="button" class="icon" aria-label="New session" title="New session" onclick={() => { app.openChat(); app.newSession(); onclose?.(); }}>
			<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" /></svg>
		</button>
		<button
			type="button"
			class="icon"
			aria-label="Switch to {theme === "dark" ? "light" : "dark"} theme"
			title="Switch to {theme === "dark" ? "light" : "dark"} theme"
			onclick={toggleTheme}
		>
			{#if theme === "dark"}
				<!-- Showing the theme you are about to get, so the glyph and the label agree. -->
				<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="4" /><path d="M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4m0-14.2-1.4 1.4M6.3 17.7l-1.4 1.4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" /></svg>
			{:else}
				<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M21 13.1A8.5 8.5 0 1 1 10.9 3a7.5 7.5 0 0 0 10.1 10.1Z" fill="currentColor" /></svg>
			{/if}
		</button>
		<button
			type="button"
			class="icon notify"
			data-role="notifications"
			aria-pressed={permission === "granted" && wanted}
			aria-label={notificationsLabel}
			title={notificationsLabel}
			disabled={!notificationsSupported() || permission === "denied"}
			onclick={() => void toggleNotifications()}
		>
			{#if permission === "granted" && wanted}
				<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9a6 6 0 0 1 12 0c0 4 1.2 5.2 1.7 5.8.3.4 0 1-.4 1H4.7c-.5 0-.7-.6-.4-1C4.8 14.2 6 13 6 9Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" /><path d="M9.5 19a2.5 2.5 0 0 0 5 0" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" /></svg>
			{:else}
				<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 9a6 6 0 0 1 12 0c0 4 1.2 5.2 1.7 5.8.3.4 0 1-.4 1H4.7c-.5 0-.7-.6-.4-1C4.8 14.2 6 13 6 9Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" /><path d="M9.5 19a2.5 2.5 0 0 0 5 0" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" /><path d="M4 4l16 16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" /></svg>
			{/if}
		</button>
		<!-- Model endpoints and MCP servers are the agent dir's config files, not this session's state, and
			 the view that edits them replaces the chat — so which view is up is shared app state, mirrored
			 into the address bar (App.svelte, ui/lib/route.ts). -->
		<!-- The store's own browser (docs/memory.md Phase 6): what is remembered, why it was injected, what a
			 sweep did to it and what the wiki says. A stack of pages, because what it opens is the reading half
			 of memory rather than the chat's writing half. -->
		<button
			type="button"
			class="icon"
			data-role="memory"
			onclick={() => { app.toggleMemory(); onclose?.(); }}
			aria-pressed={app.view === "memory"}
			aria-label="Memory"
			title="Memory — what is remembered, and why"
		>
			<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4.5 6.2h6.2c1 0 1.8.8 1.8 1.8v9.6c0-1 .8-1.8 1.8-1.8h5.2V6.2H4.5Z" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" /><path d="M12.5 17.6c0-1 .8-1.8 1.8-1.8h5.2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" /></svg>
		</button>
		<!-- The vault is the agent's credentials, not this session's state either, so it is the same kind of
			 thing as the gear: a view of its own, shared app state, mirrored into the address bar. A key, because
			 what it opens lists sealed values rather than files (SecretsPanel.svelte, docs/secrets.md). -->
		<button
			type="button"
			class="icon"
			data-role="secrets"
			onclick={() => { app.toggleSecrets(); onclose?.(); }}
			aria-pressed={app.view === "secrets"}
			aria-label="Secrets"
			title="Secrets — the encrypted vault"
		>
			<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="7.8" cy="7.8" r="3.6" fill="none" stroke="currentColor" stroke-width="1.8" /><path d="M10.4 10.4 19.5 19.5M15.4 15.4l2.4-2.4M12.9 12.9l2-2" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" /></svg>
		</button>
		<button
			type="button"
			class="icon"
			data-role="settings"
			onclick={() => { app.toggleSettings(); onclose?.(); }}
			aria-pressed={app.view === "settings"}
			aria-label="Model endpoints and MCP servers"
			title="Model endpoints and MCP servers"
		>
			<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" /><circle cx="9" cy="7" r="2" fill="currentColor" /><circle cx="15" cy="12" r="2" fill="currentColor" /><circle cx="11" cy="17" r="2" fill="currentColor" /></svg>
		</button>
	</div>

	{#if note}
		<p class="update" data-role="notifications-note" role="status">{note}</p>
	{/if}

	<!-- The daemon's own answer about updates (its `/healthz`, read by App.svelte): what it found, and whether
		the package is already on this machine. It installs itself during a stretch of nothing happening; the
		button is the same install asked for now, which restarts the daemon — and the page that asked for it
		becomes the updating page until the new one answers (ui/App.svelte). -->
	{#if update}
		<p class="update" data-role="update">
			flypi {update.version} {update.ready ? "is downloaded — it installs when nothing is running" : "is available"}
			<button
				type="button"
				class="icon"
				data-role="install-update"
				disabled={app.updateInstalling}
				onclick={() => app.installUpdate()}
				title="Install {update.version} now — the daemon restarts to run it"
			>{app.updateInstalling ? "installing…" : "install now"}</button>
		</p>
		{#if app.updateError}<p class="update error" data-role="update-error">{app.updateError}</p>{/if}
	{/if}

	<!-- Which pi answers (docs/pi-upgrades.md Phase 8.1): the version loaded, not the range flypi declares.
		"pinned" means `flypi pi use` chose it; the other number is what the installed tree holds, and the two
		disagreeing is the whole reason this line exists. -->
	{#if app.pi}
		<p class="update" data-role="pi-version">
			{`pi ${app.pi.version}${app.pi.pinned ? " (pinned)" : ""}${app.pi.bundled ? ` · installed tree holds ${app.pi.bundled}` : ""}`}
		</p>
	{/if}

	<!-- Every session flypi owns, listed as soon as there is a conversation: the list *is* the
		navigation, so there is no Open button to press first. Rows are plain text that light up when
		you point at one, keyed by path so a refresh cannot interrupt an inline rename, and the row you
		are in is both marked and editable — the only one flypi can rename. Any row can be deleted: the
		list is keyed by path, and so is the delete. -->
	<ul class="sessions">
		{#each app.sessions as session (session.path)}
			<!-- A session with a turn still running gets its dot: leaving a chat does not stop it, and this is
				 where you can see that without opening it. -->
			<li class:running={running.has(session.path)} class:unread={unread.has(session.path)}>
				{#if running.has(session.path)}
					<span class="run-dot" role="img" aria-label="Running" title="A turn is running in this session"></span>
				{:else if unread.has(session.path)}
					<!-- Finished, and not read yet: a still dot rather than a blink, and the row is bold. -->
					<span class="unread-dot" role="img" aria-label="Finished, unread" title="Finished — you have not read it"></span>
				{/if}
				{#if session.path === app.sessionPath}
					<!-- Only the name and the first-message hint, never the path: a new session reads as
						an empty field that says what it is. -->
					<input
						class="name current"
						value={sessionHint(session)}
						placeholder="New session"
						aria-label="Session name"
						onblur={(event) => rename(sessionHint(session), event)}
						onkeydown={(event) => {
							if (event.key === "Enter") rename(sessionHint(session), event);
							else if (event.key === "Escape") (event.currentTarget as HTMLInputElement).value = sessionHint(session);
						}}
					/>
				{:else}
					<!-- Picking a conversation is the other way back to the chat: the settings view has no
						 conversation of its own, so opening one means leaving it. -->
					<button type="button" class="session" onclick={() => { app.openChat(); app.openSession(session.path); onclose?.(); }}>{sessionTitle(session)}</button>
				{/if}
				<button
					type="button"
					class="icon remove"
					aria-label="Delete {sessionTitle(session)}"
					title="Delete this session"
					onclick={() => remove(session)}
				>
					<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 7h16M9 7V4.5h6V7M6.5 7l.8 12.5h9.4L17.5 7M10.2 10.5v6m3.6-6v6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" /></svg>
				</button>
				<!-- The conversation's own subagents, under the row it belongs to (T52.4). Nothing when the
					extension does not answer for this conversation (decision 6), and SidebarFleet renders
					nothing for an empty tree; the rows open the agent's chat in the main column (T53).
					What actually keeps one conversation's state out of the next is the conditional
					gate itself: the component is destroyed when its session goes inactive, so the "show
					older" window resets per conversation (pinned by the app.test.ts carry-over test). The
					key is belt-and-braces for a future restructure that could let Svelte reuse the
					instance; collapse is a global preference and never rode along. -->
				{#if session.path === app.sessionPath && app.fleet?.availability === "available"}
					<SidebarFleet key={session.path} nodes={tree} onopen={(agentId) => app.openAgentChat(agentId)} />
				{/if}
			</li>
		{/each}
	</ul>
</aside>
