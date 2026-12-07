/**
 * The always-on daemon (docs/architecture.md Phase 4.5): one process that holds the memory store, serves
 * the agent server and the memory MCP surface, keeps conversations alive with no client attached, and runs
 * the job queue. This is what makes dreaming possible later — and it is the process that knows, after a
 * crash, which turn was in flight.
 *
 * Two databases, one per component (docs/decisions.md): `store` is the memory component's, and `runs` is the
 * backend's. The daemon is the seam where they meet — it writes chat state to one and facts to the other, and
 * nothing joins across the two files. Each keeps its own single writer (risk 3): the memory store is opened by
 * the caller because opening it means loading the embedding and judgment models (~1.4 GB of RSS, docs/memory.md),
 * and so is the run store, which is a file either entrypoint can open in a millisecond. Everything that makes
 * it a *daemon* — the reconciliation, `/healthz`, `daemon.json`, the queue — lives here, and is tested here.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { DAEMON_FILE, forceFlypiAgentDir, memoryMcpUrl, type FlypiPaths } from "../agent/paths.ts";
import { applyConfigEdits, ensureAgentConfig, ensureMemoryEntry, ensureSubagentDefaults, memoryEndpoint } from "../agent/config-files.ts";
import { applyPackageEdits, autoExtensions, checkPackageUpdates, readDeclinedPackages, readPackageCheck, writePackageCheck } from "../agent/packages.ts";
import { CONSOLIDATE_JOB, consolidate, sweepDue } from "../memory/consolidate.ts";
import { startMemoryServer, type MemoryServerHandle } from "../memory/mcp.ts";
import type { MemoryStore } from "../memory/store.ts";
import { WIKI_JOB, renderWiki } from "../memory/wiki.ts";
import { openSecretVault } from "../secrets/vault.ts";
import { REENCRYPT_JOB } from "../secrets/vault.ts";
import { memoryApi } from "../server/memory-api.ts";
import { secretsApi } from "../server/secrets-api.ts";
import { startFlypiServer, type FlypiServerHandle, type FlypiServerOptions } from "../server/index.ts";
import { SessionRegistry, type CreateSession } from "../server/session-registry.ts";
import type { RunStore } from "../server/run-store.ts";
import { JobQueue, startJobLoop, type JobHandler } from "./jobs.ts";
import { PI_PACKAGE, loadedPi, piTrees, readPiCheck, writePiCheck } from "./pi.ts";
import { daemonSpawn, type DaemonSpawn } from "./spawn.ts";
import { isIdle, installNowPolicy, packageToFetch, piSwitchPolicy, updateNotice, updatePolicy, type UpdateAction, type UpdatePass } from "./update-policy.ts";
import { checkForUpdate, clearUpdateCheck, downloadUpdate, keepDownload, packageDir, packageInfo, readUpdateCheck, stagedUpdate, updateAvailable, writeUpdateCheck } from "./update.ts";

/** What `.flypi/daemon.json` holds: enough for `flypi status` to find a running daemon again. */
export interface DaemonInfo {
	pid: number;
	host: string;
	port: number;
	/** The token the UI needs. The file is 0600 for that reason. */
	token: string;
	/** Where the memory MCP surface answered, and the token its `mcp.json` entry must carry. */
	memoryPort: number;
	startedAt: string;
	version: string;
}

export interface DaemonOptions {
	paths: FlypiPaths;
	db: DatabaseSync;
	store: MemoryStore;
	/** The backend's own store: which conversation had a turn in flight (docs/architecture.md Phase 4.5). */
	runs: RunStore;
	/** Only to swap in the stub model in tests; production uses the registry's own factory. */
	createSession?: CreateSession;
	/** How often the queue is asked what is due. Production leaves the loop's own interval alone. */
	jobIntervalMs?: number;
	token?: string;
	port?: number;
	/** When that `port` was carried over from an earlier start rather than named now, one someone else has
	 * taken is recoverable: bind another and say so. Absent means `port` is a demand — a container's published
	 * port is useless on another number, and moving it quietly is the dead URL this path exists to avoid. */
	portMayMove?: boolean;
	/** Interface to bind. Omitted means the server's loopback default; a container needs `0.0.0.0`, since a
	 * published Docker port never reaches the container's own loopback. The token is the auth either way. */
	host?: string;
	uiDir?: string;
	version?: string;
	/** Where a daemon says what it did. Defaults to the console, which is where `flypi start` collects it. */
	log?: (line: string) => void;
	/** The daemon's external commands — the pi switch, the install, the restart. Overridable for the same
	 *  reason `createSession` and `log` are: the band they sit in is unreachable from a checkout, so the only
	 *  way to assert what `npm install -g` would be told is to record it instead of running it. */
	spawn?: DaemonSpawn;
}

export interface DaemonHandle {
	port: number;
	memoryPort: number;
	token: string;
	url: string;
	jobs: JobQueue;
	close(): Promise<void>;
}

/** Read a running daemon's pid file, or null when it is missing, unreadable or holds something unusable. */
export function readDaemonInfo(root: string): DaemonInfo | null {
	try {
		const info = JSON.parse(readFileSync(join(root, DAEMON_FILE), "utf8")) as DaemonInfo;
		if (typeof info.pid !== "number" || typeof info.port !== "number" || typeof info.token !== "string") return null;
		return info;
	} catch {
		return null;
	}
}

export async function startFlypiDaemon(options: DaemonOptions): Promise<DaemonHandle> {
	// This process writes `daemon.json`, `mcp.json`, the empty config pair and the update stamps, and some of
	// those writers take a bare root, so the host-`~/.pi` guard (docs/risks.md risk 1) runs here, once, first —
	// and with it the pin, so nothing later in this process reaches pi's default agent dir.
	forceFlypiAgentDir(options.paths);
	const log = options.log ?? ((line: string) => console.log(line));
	// Named once: it goes in the health page, the pid file and the server's own version banner, and a
	// daemon that reported three different versions would be a bug nobody could see.
	const version = options.version ?? "dev";
	const paths = options.paths;
	// The commands this process starts, built from the root it owns and the package it runs from.
	const spawner = options.spawn ?? daemonSpawn({ root: paths.root, packageDir: packageDir() });
	const queue = new JobQueue(options.db);

	// A claim still held at startup belongs to a process that is gone; leaving it locked would keep that
	// kind of job out of the queue forever (`queueJob` will not re-queue an open one).
	const reclaimed = queue.releaseStaleClaims();
	if (reclaimed > 0) log(`flypi: released ${reclaimed} job claim(s) left by a dead process`);

	// The other half of crash recovery: a turn left `running` finished nowhere. Say which ones. That is the
	// backend's record, not the memory store's — see src/server/run-store.ts.
	const interrupted = options.runs.reconcileInterrupted();
	if (interrupted.length > 0) log(`flypi: ${interrupted.length} turn(s) were interrupted by the previous shutdown: ${interrupted.join(", ")}`);

	// The queue owner. A stale index is fixed by a job and this is the process that runs jobs, so it is also
	// the one that queues it, here at its own start. `indexSummary()` is the measurement on its own: it
	// writes nothing, which is what lets the Memory tab and `memory_index_status` look at the index safely.
	const index = options.store.indexSummary();
	if (index.stale > 0) {
		options.store.queueReembed(`${index.stale} of ${index.rows} vectors are from another model or quantization`);
		log(`flypi: ${index.stale} stored vectors are not from ${index.expected?.model ?? "the configured model"} — memory.reembed is queued`);
	}

	// A fresh install has no agent dir at all, and a missing config file reads as a broken install
	// (`could not read …: ENOENT`) rather than as what it is: no model configured yet. Writing the pair
	// turns that into the answer the settings panel can act on — an empty list with an add button — and a new
	// conversation then names the half that is still missing.
	const blank = ensureAgentConfig(paths);
	if (blank.length > 0) log(`flypi: wrote ${blank.join(" and ")} — no model is configured yet (the Settings tab adds one)`);
	// The same defaults for a root that already existed, which is the only way they ever reach a running
	// install: the declared package is *added* to the list the root already has (T51), and the other two keys
	// are written once and then left alone. So an already-seeded root says nothing here, and one that gained
	// something says what it now holds — including what the settings panel declined, which stays out.
	const seeded = await ensureSubagentDefaults(paths);
	if (seeded.length > 0) {
		// `map`/`join` rather than a conditional: a root with nothing declined gets the plain sentence, and one
		// that has a decline names each source the operator took out through the panel (T51).
		const declined = readDeclinedPackages(paths).map((source) => `; ${source} stays out, removed in the Settings tab`).join("");
		log(`flypi: wrote ${seeded.join(" and ")} — the subagent defaults: the declared packages and the ceilings, the ask-before-use seed taken back out where this root still held it, editable in those files${declined}`);
	}

	const endpoint = memoryEndpoint(paths);
	// The vault is in the memory database, so the daemon — the process that already owns that file — is the
	// process that can write it: `flypi secret put` from another process only reads the same tables, and the
	// sessions started here redact against what is in them (docs/secrets.md Phase 5.5). `write: true` on the
	// handle it already holds is what lets a `saveSecrets` from the web UI land here rather than being refused
	// as a read-only process; without it the Secrets tab can list and redact and never store.
	const vault = openSecretVault(paths, { db: options.db, write: true });
	const drift = vault.keyDrift();
	if (drift.stale > 0 && !drift.reencryptQueued) {
		options.store.queueJob(REENCRYPT_JOB, { payload: { reason: `${drift.stale} secret(s) sealed under an older key` } });
		log(`flypi: ${drift.stale} secret(s) are still sealed under an older key — secrets.reencrypt is queued`);
	}
	// The port and token the agent's own `mcp.json` names, so the daemon cannot be listening on one port
	// while `recall()` connects to another. Absent in the file means the server picks its own.
	const memoryOptions = { store: options.store, token: endpoint.token, principal: "daemon" };
	let memory: MemoryServerHandle;
	// Naming the port in that file makes a later run bind that port again, and an ephemeral port can be
	// someone else's by then. That one failure is recoverable — and an entry pointing at a port nothing
	// answers on is exactly the silent breakage this path exists to prevent, so the file is corrected too.
	let moved = false;
	try {
		memory = await startMemoryServer({ ...memoryOptions, port: endpoint.port });
	} catch (error) {
		if (endpoint.port === undefined || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
		log(`flypi: ${paths.mcpPath} names port ${endpoint.port}, which something else already holds — binding another port`);
		memory = await startMemoryServer(memoryOptions);
		moved = true;
	}
	// The port and token above live only in this process until they are in the file the agent reads, so a
	// fresh install — which has no agent dir at all — gets one here, after the bind, saying where the server
	// actually is. An existing entry is left alone: the file is the source of truth, not this process.
	let adopted = false;
	try {
		adopted = ensureMemoryEntry(paths, memory.port, memory.token);
		// Only the url, and only when the port it named was taken: the token, the exposure and everything
		// else in the entry are the operator's, and rewriting one of those is how a `${VAR}` reference
		// becomes a plaintext secret.
		if (moved) applyConfigEdits(paths, { mcpServers: [{ name: "flypi-memory", url: memoryMcpUrl(memory.port) }] });
	} catch (error) {
		// A file that will not parse belongs to the operator to fix; the daemon still serves everything else.
		log(`flypi: cannot write the flypi-memory entry: ${(error as Error).message}`);
	}
	if (adopted) log(`flypi: wrote the flypi-memory entry in ${paths.mcpPath} — the agent will see the memory tools`);
	// Anything else the file gets wrong is not ours to fix, and the note says which half is missing.
	if (endpoint.note && !adopted) log(`flypi: ${endpoint.note}`);

	const registry = new SessionRegistry({
		root: paths.root,
		createSession: options.createSession,
		onRunStatus: (conversationId, status, info) => options.runs.setRunStatus(conversationId, status, info),
		vault,
	});

	const startedAt = new Date().toISOString();
	const serverOptions: FlypiServerOptions = {
		registry,
		...(options.host ? { host: options.host } : {}),
		token: options.token,
		uiDir: options.uiDir,
		serverVersion: version,
		health: () => {
			// The stamp, not a fresh check: `/healthz` is polled by launchd/systemd and must not reach the
			// network, and it is how `flypi status` and the page report an update without a round trip.
			const stamp = readUpdateCheck(paths.root);
			const newer = updateAvailable(stamp, version);
			const ready = stagedUpdate(stamp, version);
			return {
				pid: process.pid,
				startedAt: startedAt,
				version,
				pi: loadedPi(paths.root),
				memoryPort: memory.port,
				jobs: queue.queued(),
				...(newer ? { updateAvailable: newer } : {}),
				...(ready ? { updateReady: ready } : {}),
			};
		},
		scheduler: () => queue.snapshot(),
		secrets: secretsApi(vault, paths),
		// The Memory tab (docs/memory.md Phase 6). This process owns the memory database, so it is the one
		// that can write what the browser edits — the same reason the vault is opened here with `write: true`.
		memory: memoryApi(options.store, options.db),
		interruptedRun: (sessionFile) => options.runs.interruptedFor(sessionFile),
		// The page's "install now": the same path the idle rule takes, without the wait.
		installUpdate: () => installStaged(),
		// Which pi this is, what is on disk to move to, and the daily registry answer. No network here: the
		// stamp is what the page shows (docs/pi-upgrades.md Phase 8.4).
		piVersions: () => {
			const pi = loadedPi(paths.root);
			const stamp = readPiCheck(paths.root);
			return {
				running: pi.version,
				pinned: pi.pinned,
				...(pi.bundled ? { bundled: pi.bundled } : {}),
				trees: piTrees(paths.root),
				...(stamp?.next ? { next: stamp.next } : {}),
				...(stamp?.latest ? { latest: stamp.latest } : {}),
				...(stamp ? { checkedAt: stamp.checkedAt } : {}),
			};
		},
		// "Check now": the daily registry answer asked again on request, then read back through the same shape.
		piCheck: async () => {
			await checkPiVersions();
			return serverOptions.piVersions!();
		},
		// Move pi and restart, through the same CLI path `flypi pi use` takes — the daemon cannot re-pick the
		// module graph it already imported, and the child is the process that survives the restart to notice a
		// failed start and put the pointer back (docs/risks.md risk 13).
		usePi: async (version: string) => {
			// One question owns "can this process move pi at all". A checkout is not the npm global package either
			// (`isGlobalInstall()`, false here and pinned by the row "will not install over a flypi that is not the npm
			// global package" in tests/daemon/update.test.ts), so asking `packageInfo().checkout` beside it was a second
			// answer to the same question — and the only thing it
			// bought was a guard no test could get past (deepening.md §11.7 / T41, plan decision 5). Asking it costs
			// one `npm root -g` `spawnSync` per human click, which a checkout used to skip for free: the page's
			// "install now" asks it per click too and latches a no (`installRefused`, `installPackage`), and this
			// handler is reached only by a confirmed pi write (`src/server/resources-server.ts:162`).
			const decision = piSwitchPolicy({ version, global: spawner.global(), turns: options.runs.runningTurns() });
			// shortcut: `runningTurns()` is a sample, not a lock. A confirm that lands between the person pressing
			// send and that turn's `running` row being written is accepted, and two confirms both start a child;
			// closing either would mean the run store holding the switch, which is a bigger claim than T41 made.
			if (decision.kind === "notify") return decision.text;
			void spawner.usePi(decision.version).then((result) => {
				if (result.error) log(`flypi: the pi switch could not start: ${result.error}`);
			});
			log(`flypi: moving to pi ${decision.version} — the daemon restarts to run it, and goes back on its own if it does not come up`);
			return null;
		},
		// `hello` carries it too, so a client knows what pi it is talking to without a round trip to /healthz.
		pi: () => loadedPi(paths.root),
	};
	let server: FlypiServerHandle;
	// The same rule as the memory port above, and the reason the pid file is written after the bind rather
	// than from the requested flags: what the file names has to be the port that is actually answering.
	try {
		server = await startFlypiServer({ ...serverOptions, port: options.port });
	} catch (error) {
		if (!options.portMayMove || options.port === undefined || (error as NodeJS.ErrnoException).code !== "EADDRINUSE") throw error;
		log(`flypi: port ${options.port} — the one an earlier start used — is already taken; binding another, and \`flypi status\` says where`);
		server = await startFlypiServer(serverOptions);
	}

	const infoPath = paths.daemonFile;
	const info: DaemonInfo = {
		pid: process.pid,
		host: server.host,
		port: server.port,
		token: server.token,
		memoryPort: memory.port,
		startedAt,
		version,
	};
	// 0600: the file carries the token that guards the agent server.
	writeFileSync(infoPath, `${JSON.stringify(info, null, 2)}\n`, { mode: 0o600 });

	// Is a newer flypi published, and is its package downloaded? After the bind, so a daemon that is not
	// listening yet is not waiting on a network it may not have, and fire-and-forget, because a registry that
	// cannot be reached is never a startup failure. A checkout is not an installed package: it updates with
	// git, and the registry has never heard of it. Downloading is not installing — see `updatePass`.
	const pkg = packageInfo();
	// One check at a time: the job loop's first pass runs immediately, while the start-of-daemon check is
	// still waiting on the registry.
	let checking = false;
	const checkUpdates = async () => {
		if (checking) return;
		checking = true;
		try {
			const previous = readUpdateCheck(paths.root);
			const stamp = await checkForUpdate({ current: version, name: pkg.name });
			// A package already on disk stays unless the step it was fetched for has changed.
			stamp.download = keepDownload(stamp, previous);
			// The same rule "install now" uses, and on this stamp the very one this call used to spell by hand:
			// `keepDownload` has just emptied `download` unless it is the step, and the registry only ever names a
			// `next` above this version. `installStaged` is where the two spellings can differ (the D5 row of
			// tests/daemon/update-policy.test.ts pins that); this call site could not tell them apart.
			const toFetch = packageToFetch(stamp, version);
			if (toFetch) {
				const downloaded = await downloadUpdate({ root: paths.root, version: toFetch.version, dist: toFetch.dist });
				if (downloaded.file) stamp.download = { version: toFetch.version, file: downloaded.file, at: new Date().toISOString() };
				else log(`flypi: ${toFetch.version} is available but could not be downloaded: ${downloaded.error}`);
			}
			writeUpdateCheck(paths.root, stamp);
			// What the answer is worth saying, in one sentence or nothing; the `flypi: ` prefix belongs to this line.
			const notice = updateNotice(stamp, version);
			if (notice) log(`flypi: ${notice}`);
		} finally {
			checking = false;
		}
	};

	// Install the downloaded package and restart through the CLI — the same path `flypi restart` takes, so the
	// port and interface carry over and the shutdown is the normal one (pid file removed, sockets closed, a
	// turn that was running left interrupted). The CLI stops this process, so the daemon does not exit here.
	let installRefused = false;
	const installPackage = (to: string, file: string): string | null => {
		if (installRefused) return "this process is not the npm global package — install it yourself";
		if (!spawner.global()) {
			// Say it once: the running code is not what `npm install -g` would replace, so installing would
			// land somewhere else and the restart would come back on this version.
			installRefused = true;
			return "this process is not the npm global package — install it yourself";
		}
		log(`flypi: installing ${to} from ${file} — it restarts itself to run it`);
		void spawner.install(file).then((result) => {
			// The `error` listener these children carried lives in `spawn.ts` now, on every child: a missing `npm`
			// on a launchd/systemd PATH is the answer below rather than an unhandled `error` event, which would
			// take the daemon down on the spot — the one thing an update attempt must never do. So an install that
			// never started restarts nothing.
			if (result.error) {
				log(`flypi: the install could not start: ${result.error} — staying on ${version}`);
				return;
			}
			// A non-zero or a null exit code (a child killed by a signal) is the same thing: nothing installed.
			if (result.code !== 0) {
				log(`flypi: the install failed (npm exited ${result.code}) — staying on ${version}, and it will try again after the next idle stretch`);
				return;
			}
			void spawner.restart().then((restart) => {
				if (restart.error) log(`flypi: ${to} is installed, but the restart could not start: ${restart.error}`);
			});
			// Forget the answer: the version that comes back builds its own ladder from where it now stands,
			// so the next step is one step, not the rest of an older answer.
			clearUpdateCheck(paths.root);
		});
		return null;
	};

	// What the page's "install now" asks for: the staged package, or the step the registry named if the daily
	// check has not fetched it yet. The same guards except `checkout` — only `installPackage`'s `spawner.global()`
	// check covers that here — and no idle wait: someone is attached, which is exactly the state the idle rule
	// will not restart in, so this restart is asked for rather than stumbled into.
	const installStaged = async (): Promise<string | null> => {
		let stamp = readUpdateCheck(paths.root);
		const toFetch = packageToFetch(stamp, version);
		if (toFetch) {
			const downloaded = await downloadUpdate({ root: paths.root, version: toFetch.version, dist: toFetch.dist });
			if (downloaded.file) {
				stamp = { ...stamp!, download: { version: toFetch.version, file: downloaded.file, at: new Date().toISOString() } };
				writeUpdateCheck(paths.root, stamp);
			}
		}
		const action = installNowPolicy(stamp, version);
		if (action.kind === "notify") return action.text;
		return installPackage(action.version, action.file);
	};

	// The idle stretch `updatePolicy` waits for also installs extension packages (src/agent/packages.ts). They
	// need no restart — the code is loaded per conversation — so the one difference is what happens afterwards:
	// the conversations that are open are reloaded instead of the process.
	let updatingPackages = false;
	const updatePackages = async (sources: string[]) => {
		if (updatingPackages) return;
		updatingPackages = true;
		try {
			await applyPackageEdits(paths, { update: sources });
			// The stamp is emptied for what was applied; the next day's check answers again from scratch. A source
			// pi refuses to move (a pinned version, a registry that is down) stays recorded and is tried again.
			writePackageCheck(paths.root, { checkedAt: new Date().toISOString(), updates: [] });
			await registry.reloadExtensions();
			log(`flypi: updated ${sources.length} extension package(s): ${sources.join(", ")}`);
		} catch (error) {
			log(`flypi: the extension update failed: ${(error as Error).message} — it will try again after the next idle stretch`);
		} finally { updatingPackages = false; }
	};
	const checkPackages = async () => {
		const check = await checkPackageUpdates(paths);
		writePackageCheck(paths.root, check);
		if (check.error) log(`flypi: no extension update check: ${check.error}`);
		else if (check.updates.length) log(`flypi: ${check.updates.length} extension package(s) have updates — ${check.updates.join(", ")}; they install the next time the daemon is idle`);
	};
	// The daily answer about published pi versions. It is only ever *shown*: moving pi restarts the process,
	// so it never happens unattended (docs/pi-upgrades.md — the thing to recover from is exactly an unattended
	// version change). The stamp is what the Versions section reads.
	const checkPiVersions = async () => {
		const check = await checkForUpdate({ current: loadedPi(paths.root).version, name: PI_PACKAGE });
		writePiCheck(paths.root, { checkedAt: check.checkedAt, latest: check.latest, next: check.next, ...(check.error ? { error: check.error } : {}) });
		if (check.next) log(`flypi: pi ${check.next} is available (running ${check.current}) — the Settings tab moves to it; nothing moves by itself`);
		else if (check.error) log(`flypi: no pi version check: ${check.error}`);
	};

	// One pass of the update rule, from the job loop and once at startup. The decisions are `updatePolicy`'s
	// (src/daemon/update-policy.ts); this is the reading, the effects, and the one piece of state the rule has —
	// when the current idle stretch began.
	let idleSince = 0;
	// `loadedPi` parses pi's own `package.json` with no `try`/`catch` (pi.ts:107), and this runs inside
	// `beforePass`, whose throw `startJobLoop` only logs and moves on (jobs.ts:183-186) — so it would silently
	// cost this pass the sweep's queueing on the lines after `updatePass`, every pass. An unreadable pi: not pinned.
	const piIsPinned = (): boolean => {
		try { return loadedPi(paths.root).pinned; } catch { return false; }
	};
	const updatePass = (input: { first: boolean; idle: UpdatePass["idle"] }) => {
		const pass: UpdatePass = {
			version,
			checkout: pkg.checkout,
			// The user's choice about unattended extension updates, read the way every other setting here is.
			autoExtensions: autoExtensions(paths),
			first: input.first,
			stamp: readUpdateCheck(paths.root),
			packages: readPackageCheck(paths.root),
			// Which pi this is; `pinned` decides nothing here — moving pi never happens unattended
			// (docs/pi-upgrades.md:91), and `updatePolicy` says so in its own comment.
			pi: { check: readPiCheck(paths.root), pinned: piIsPinned() },
			idle: input.idle,
			idleSince,
			now: Date.now(),
		};
		// One handler per action kind, reached by indexing the kind, so the dispatcher itself decides nothing.
		// The map's keys are the kinds, so the handler a pass reaches already holds its action's shape; `tsc`
		// cannot see that through the index, so the one call states it.
		const run: { [K in UpdateAction["kind"]]: (action: Extract<UpdateAction, { kind: K }>) => void } = {
			checkRegistry: () => void checkUpdates(),
			checkPi: () => void checkPiVersions(),
			stagePackages: () => void checkPackages(),
			reloadExtensions: (action) => void updatePackages(action.sources),
			installFlypi: (action) => void installPackage(action.version, action.file),
			notify: (action) => log(action.text),
			beginIdle: () => { idleSince = pass.now; },
			endIdle: () => { idleSince = 0; },
		};
		for (const action of updatePolicy(pass)) (run[action.kind] as (action: UpdateAction) => void)(action);
	};
	// Once at startup, whatever the stamps say: a daemon that has just started asks rather than waiting out a
	// day it may have missed. It installs nothing (`first` returns before the install band), and its idle is
	// measured rather than assumed — a daemon that starts with a page attached is not idle.
	updatePass({ first: true, idle: { clients: server.clients(), runningTurns: options.runs.runningTurns() } });

	const handlers: Record<string, JobHandler> = {
		// The kinds this build can run. `secrets.reencrypt` landed in Phase 5.5; `memory.consolidate` and
		// `wiki.render` are Phase 6 — one line each in this map, and the queue needs nothing else.
		"memory.reembed": async (job) => {
			const result = await options.store.reembed({ jobId: job.id });
			// A new vector space is a different set of near pairs, so the merge pass runs again over it
			// (docs/memory.md Phase 6: "re-run the merge pass after every `memory.reembed`"). Queued, not run
			// inline: a sweep belongs to the same idle moment the re-embed did.
			options.store.queueJob(CONSOLIDATE_JOB, { payload: { reason: "the vectors changed: near pairs are a different set now" } });
			return `re-embedded ${result.embedded.length}, skipped ${result.skipped.length}${result.skipped.length ? `: ${result.skipped.map((row) => `#${row.id} ${row.why}`).join("; ")}` : ""}`;
		},
		"memory.consolidate": () => {
			const sweep = consolidate(options.store);
			// The wiki is a projection of what the sweep left behind, so it is re-rendered after a sweep and
			// not on every write (docs/memory.md Phase 6).
			options.store.queueJob(WIKI_JOB);
			// The operator-facing line (`job_runs.detail` is what a person reads when a sweep ran), so a pass
			// that found nothing to do says that instead of "merged 0 cluster(s) into nothing".
			return `${sweep.merges.length ? `merged ${sweep.merges.length} cluster(s) into ${sweep.merges.map((merge) => `#${merge.survivor}`).join(", ")}` : "nothing to merge"}; promoted ${sweep.promotions.length}; rows ${sweep.rowsBefore} → ${sweep.rowsAfter}`;
		},
		"wiki.render": () => {
			const wiki = renderWiki(options.store, options.db);
			return `rendered ${wiki.pages} page(s), ${wiki.sections} section(s)`;
		},
		"secrets.reencrypt": async () => {
			const result = vault.reencrypt();
			return `re-sealed ${result.rows} secret(s) under v${result.keyVersion}`;
		},
	};
	// A job is bookkeeping: it runs while nothing else is happening, and a pass that throws is a
	// `failed` row in `job_runs`, not a restarted daemon.
	const stopJobs = startJobLoop(queue, handlers, {
		intervalMs: options.jobIntervalMs,
		// The sweep's trigger, on flypi's conditions rather than a 3am cron (docs/memory.md Phase 6): the
		// daemon is idle — no page attached and no turn in flight — and either enough rows have arrived since
		// the last pass or the last one is a day old. A desktop app is off at 3am some nights, so a cron
		// would simply not run.
		beforePass: () => {
			// The update rule and the sweep's trigger ask the same question — is the daemon idle? — so one
			// measurement per pass feeds both. The update installs only after a stretch of that idle
			// (src/daemon/update-policy.ts).
			const idle = { clients: server.clients(), runningTurns: options.runs.runningTurns() };
			updatePass({ first: false, idle });
			const state = options.store.sweepState();
			if (!sweepDue({ ...state, at: new Date().toISOString(), idle: isIdle(idle) })) return;
			options.store.queueJob(CONSOLIDATE_JOB, { payload: { reason: `${state.newRows} row(s) since the last sweep${state.lastSweepAt ? `, last ${state.lastSweepAt}` : ", never swept"}` } });
		},
		onPass: (ran) => ran.forEach((attempt) => log(`flypi: job ${attempt.kind} ${attempt.status}${attempt.detail ? `: ${attempt.detail}` : ""}`)),
	});

	return {
		port: server.port,
		memoryPort: memory.port,
		token: server.token,
		url: server.url,
		jobs: queue,
		close: async () => {
			stopJobs();
			// The vault shares this database handle, so its redaction wiring goes with it.
			vault.close();
			registry.dispose();
			await server.close();
			await memory.close();
			rmSync(infoPath, { force: true });
		},
	};
}

/** Is the built UI there? `npm run build` first; a daemon without it is headless, which is allowed. */
export function builtUi(root: string): string | undefined {
	const dir = join(root, "dist", "ui");
	return existsSync(dir) ? dir : undefined;
}
