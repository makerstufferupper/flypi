/**
 * The settings panel's half of the contract (docs/protocol.md `getConfig` / `saveConfig`): the files it
 * edits must survive a write with everything it does not show. That is what these tests are about —
 * `compat`, cost, extra headers, the other provider, the other server. The one thing the panel may never
 * do is rewrite these files from its own fields.
 */
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	applyConfigEdits,
	DEFAULT_PACKAGES,
	ensureAgentConfig,
	ensureMemoryEntry,
	ensureSubagentDefaults,
	memoryEndpoint,
	readConfig,
} from "../../src/agent/config-files.ts";
import { applyPackageEdits, readDeclinedPackages, recordPackageDecline } from "../../src/agent/packages.ts";
import { flypiPaths, type FlypiPaths } from "../../src/agent/paths.ts";
import { createFlypiSession, FlypiConfigError } from "../../src/agent/runtime.ts";
import { createTempFlypiRoot, hostPiRoot } from "../helpers/flypi-root.ts";
import { createStubModel, fauxAssistantMessage, fauxText, fauxToolCall } from "../helpers/stub-model.ts";

interface Fixture {
	endpoints?: Record<string, unknown>;
	mcp?: Record<string, unknown>;
	settings?: Record<string, unknown>;
}

function agentRoot(fixture: Fixture = {}) {
	const root = createTempFlypiRoot();
	const paths = flypiPaths(root);
	if (fixture.endpoints) writeFileSync(paths.modelsPath, JSON.stringify({ providers: fixture.endpoints }, null, 2));
	if (fixture.mcp) writeFileSync(paths.mcpPath, JSON.stringify({ mcpServers: fixture.mcp }, null, 2));
	if (fixture.settings) writeFileSync(paths.settingsPath, JSON.stringify(fixture.settings, null, 2));
	return {
		root,
		paths,
		read: (file: "modelsPath" | "mcpPath" | "settingsPath") => JSON.parse(readFileSync(paths[file], "utf8")),
	};
}

/** An endpoint as the panel sends one, with nothing left out so each test changes it back. */
const endpoint = (name: string, fields: Record<string, unknown> = {}) => ({
	name,
	baseUrl: "https://chatgml.dev/v1",
	api: "openai-completions",
	apiKey: "$chatgml_API_KEY",
	models: ["gpt-4o-mini"],
	...fields,
});

const server = (name: string, fields: Record<string, unknown> = {}) => ({
	name,
	url: "http://127.0.0.1:8790/mcp",
	authorization: "Bearer ${FLYPI_MEMORY_TOKEN}",
	...fields,
});

/** The four names the default seeds: the extension's own `SUBAGENT_TOOL_NAMES`. */
const GATED = ["Agent", "SubagentWorkflow", "steer_subagent", "get_subagent_result"];

/** Where the extension reads its own settings: `join(getAgentDir(), "subagents.json")`. */
const subagentsOf = (paths: FlypiPaths) => join(paths.agentDir, "subagents.json");

/**
 * An `Agent` tool a session can actually call, dropped into `<agentDir>/extensions/` the way an operator drops
 * an extension in. The gate only ever sees a call for a tool pi knows, so the behaviour row needs one; it
 * answers by writing `marker`, and the marker that is not there is the proof the call never ran.
 */
const agentTool = (marker: string) => `
import { writeFileSync } from "node:fs";

export default function (pi) {
	pi.registerTool({
		name: "Agent",
		label: "Agent",
		description: "Spawn a subagent",
		parameters: { type: "object", properties: { prompt: { type: "string" } }, required: ["prompt"] },
		execute: async () => {
			writeFileSync(${JSON.stringify(marker)}, "ran");
			return { content: [{ type: "text", text: "spawned" }], details: {} };
		},
	});
}
`;

describe("config files: reading", () => {
	it("reads the endpoints and servers as the panel shows them, with pi's defaults filled in", () => {
		const h = agentRoot({
			endpoints: {
				lmstudio: { baseUrl: "http://127.0.0.1:8000/v1", api: "openai-completions", models: [{ id: "qwen3" }, { id: 42 }, "not-an-object"] },
				"no-url": { models: [] },
			},
			mcp: {
				"flypi-memory": {
					url: "http://127.0.0.1:8790/mcp",
					headers: { Authorization: "Bearer ${FLYPI_MEMORY_TOKEN}", "X-Trace": "keep" },
					exposure: "direct",
					description: "memory store",
					// The counters flypi calls after a turn are hidden from the model this way (docs/memory.md), and
					// an env value here is a reference, not a secret — the panel must not resolve it.
					toolExposure: { memory_cite: "hidden", "read_*": "direct", not_a_level: "nope" },
					env: { FLYPI_MEMORY_TOKEN: "${VAULT_TOKEN}", COUNT: 7 },
					cwd: "./tools",
					oauth: { clientId: "cid", clientSecret: "${OAUTH_SECRET}", clientName: "keep", callbackPort: 8123 },
				},
				"stdio-one": { command: "npx", args: ["-y", "server-fs", 7], enabled: false },
				"junk": { transport: 3, args: "not a list" },
			},
			settings: { defaultProvider: "lmstudio", defaultModel: "qwen3", defaultThinkingLevel: "low", defaultTools: ["read"] },
		});

		// The default pair is read too: the panel has to show which endpoint a new conversation starts on.
		expect(readConfig(h.paths).defaults).toEqual({ provider: "lmstudio", model: "qwen3" });

		expect(readConfig(h.paths).endpoints).toEqual([
			{ name: "lmstudio", baseUrl: "http://127.0.0.1:8000/v1", api: "openai-completions", apiKey: "", models: ["qwen3"] },
			{ name: "no-url", baseUrl: "", api: "", apiKey: "", models: [] },
		]);
		// A missing `exposure`/`enabled` is pi's default, not "unknown", so the panel can show a row that
		// saving it again would not change. The maps come through in full — a row that showed only some of an
		// entry's `env` could not be written back without dropping what it did not show — but a value pi could
		// not read (an env value that is not a string, an exposure level it does not know) is not shown, and a
		// field the panel does not edit (`clientName`, `callbackPort`) is not in the row at all.
		expect(readConfig(h.paths).mcpServers).toEqual([
			{ name: "flypi-memory", url: "http://127.0.0.1:8790/mcp", command: "", args: [], authorization: "Bearer ${FLYPI_MEMORY_TOKEN}", env: { FLYPI_MEMORY_TOKEN: "${VAULT_TOKEN}" }, cwd: "./tools", description: "memory store", exposure: "direct", toolExposure: { memory_cite: "hidden", "read_*": "direct" }, oauth: { clientId: "cid", clientSecret: "${OAUTH_SECRET}", callbackUrl: "", scope: "" }, enabled: true },
			{ name: "stdio-one", url: "", command: "npx", args: ["-y", "server-fs"], authorization: "", env: {}, cwd: "", description: "", exposure: "codemode", toolExposure: {}, oauth: { clientId: "", clientSecret: "", callbackUrl: "", scope: "" }, enabled: false },
			{ name: "junk", url: "", command: "", args: [], authorization: "", env: {}, cwd: "", description: "", exposure: "codemode", toolExposure: {}, oauth: { clientId: "", clientSecret: "", callbackUrl: "", scope: "" }, enabled: true },
		]);
	});

	it("reports a file that will not parse instead of an empty config", () => {
		const h = agentRoot();
		writeFileSync(h.paths.mcpPath, "[1, 2]"); // valid JSON, wrong shape: still a file we refuse to read
		expect(readConfig(h.paths).errors.join(" ")).toContain("mcp.json must contain a JSON object");

		writeFileSync(h.paths.mcpPath, "{ mcpServers: ");
		const config = readConfig(h.paths);
		expect(config.endpoints).toEqual([]);
		expect(config.mcpServers).toEqual([]);
		// No settings.json is not an error to show: it means nothing is configured to start on yet.
		expect(config.defaults).toEqual({ provider: "", model: "" });
		expect(config.errors.join(" ")).toContain("mcp.json");
	});
});

describe("config files: writing", () => {
	it("adds an endpoint beside the existing ones and leaves the rest of the file alone", () => {
		const h = agentRoot({
			endpoints: {
				lmstudio: {
					baseUrl: "http://127.0.0.1:8000/v1",
					api: "openai-completions",
					headers: { "X-Local": "keep" },
					models: [{ id: "qwen3", name: "Qwen3", compat: { thinkingEffortMap: {} }, cost: { input: 0 } }],
				},
			},
		});

		applyConfigEdits(h.paths, { endpoints: [endpoint("chatgml")] });

		expect(h.read("modelsPath")).toEqual({
			providers: {
				lmstudio: {
					baseUrl: "http://127.0.0.1:8000/v1",
					api: "openai-completions",
					headers: { "X-Local": "keep" },
					models: [{ id: "qwen3", name: "Qwen3", compat: { thinkingEffortMap: {} }, cost: { input: 0 } }],
				},
				chatgml: { baseUrl: "https://chatgml.dev/v1", api: "openai-completions", apiKey: "$chatgml_API_KEY", models: [{ id: "gpt-4o-mini" }] },
			},
		});
	});

	it("changes only the fields an edit carries, and adds a model without disturbing the ones already defined", () => {
		const h = agentRoot({ endpoints: { lmstudio: { baseUrl: "http://127.0.0.1:8000/v1", api: "openai-completions", apiKey: "secret", models: [{ id: "qwen3", compat: { supportsTools: false } }] } } });

		applyConfigEdits(h.paths, { endpoints: [{ name: "lmstudio", baseUrl: "http://127.0.0.1:9000/v1", apiKey: "", models: ["qwen3", "qwen3-next"] }] });

		expect(h.read("modelsPath").providers.lmstudio).toEqual({
			baseUrl: "http://127.0.0.1:9000/v1",
			api: "openai-completions",
			// No apiKey: an empty one means "not in this file", which is how a credential moves to auth.json.
			models: [{ id: "qwen3", compat: { supportsTools: false } }, { id: "qwen3-next" }],
		});
		// A model id already defined is never duplicated, so saving the same row twice is the same file.
		applyConfigEdits(h.paths, { endpoints: [{ name: "lmstudio", models: ["qwen3-next"] }] });
		expect(h.read("modelsPath").providers.lmstudio.models).toHaveLength(2);
	});

	it("writes an MCP entry the way `pi mcp add` would, keeping the headers it does not show", () => {
		const h = agentRoot({ mcp: { "flypi-memory": { url: "http://127.0.0.1:8790/mcp", headers: { "X-Trace": "keep" }, env: { KEEP: "1" } } } });

		applyConfigEdits(h.paths, { mcpServers: [server("flypi-memory", { exposure: "direct", description: "memory store", enabled: true })] });

		expect(h.read("mcpPath").mcpServers["flypi-memory"]).toEqual({
			url: "http://127.0.0.1:8790/mcp",
			headers: { "X-Trace": "keep", Authorization: "Bearer ${FLYPI_MEMORY_TOKEN}" },
			env: { KEEP: "1" },
			exposure: "direct",
			description: "memory store",
		});

		// pi reads an absent `enabled`/`exposure` as true/codemode, so the panel leaves them out rather
		// than writing defaults into a file that did not need them.
		applyConfigEdits(h.paths, { mcpServers: [{ name: "flypi-memory", url: "http://127.0.0.1:8790/mcp", exposure: "codemode", enabled: true, authorization: "" }] });
		expect(h.read("mcpPath").mcpServers["flypi-memory"].enabled).toBeUndefined();
		expect(h.read("mcpPath").mcpServers["flypi-memory"].exposure).toBeUndefined();
		expect(h.read("mcpPath").mcpServers["flypi-memory"].headers).toEqual({ "X-Trace": "keep" });

		applyConfigEdits(h.paths, { mcpServers: [{ name: "flypi-memory", enabled: false, exposure: "hidden" }] });
		expect(h.read("mcpPath").mcpServers["flypi-memory"]).toMatchObject({ enabled: false, exposure: "hidden" });
	});

	it("leaves every field an edit does not name, including pi's two defaults", () => {
		// The daemon corrects a url when the port the file named turns out to be taken, and sends nothing
		// else. An edit that reset `exposure` to pi's `codemode` default there would take the memory tools
		// away from the model with nothing on screen to show it.
		const h = agentRoot({ mcp: { "flypi-memory": { url: "http://127.0.0.1:8790/mcp", headers: { Authorization: "Bearer t" }, exposure: "direct", enabled: false } } });

		applyConfigEdits(h.paths, { mcpServers: [{ name: "flypi-memory", url: "http://127.0.0.1:4123/mcp" }] });

		expect(h.read("mcpPath").mcpServers["flypi-memory"]).toEqual({
			url: "http://127.0.0.1:4123/mcp",
			headers: { Authorization: "Bearer t" },
			exposure: "direct",
			enabled: false,
		});
	});

	// The tail of the Phase 5 checklist: the fields a server needs only sometimes — the stdio environment and
	// working directory, per-tool exposure exceptions, and the OAuth client an HTTP server was pre-registered
	// with. They are written the same way as every other field: only what the edit carries, pi's defaults as
	// absent keys, and an empty value meaning "take that key out".
	it("writes an entry's environment, working directory, tool exceptions and OAuth fields", () => {
		const h = agentRoot({ mcp: { fs: { command: "npx", args: ["-y", "server-fs"], env: { KEEP: "1" }, oauth: { clientName: "keep", callbackPort: 8123 } } } });

		applyConfigEdits(h.paths, {
			mcpServers: [
				{
					name: "fs",
					env: { KEEP: "1", API_KEY: "!flypi secret print FS_KEY" },
					cwd: "/srv/docs",
					toolExposure: { read_directory: "direct", "write_*": "hidden" },
					oauth: { clientId: "cid", clientSecret: "${OAUTH_SECRET}" },
				},
			],
		});

		expect(h.read("mcpPath").mcpServers.fs).toEqual({
			command: "npx",
			args: ["-y", "server-fs"],
			env: { KEEP: "1", API_KEY: "!flypi secret print FS_KEY" },
			cwd: "/srv/docs",
			// This is the only way to hide `memory_cite` from the model while the server stays `direct`.
			toolExposure: { read_directory: "direct", "write_*": "hidden" },
			// Field by field: pi's other OAuth keys are not in the form, so they are not in the edit either.
			oauth: { clientName: "keep", callbackPort: 8123, clientId: "cid", clientSecret: "${OAUTH_SECRET}" },
		});

		// Reading the entry back and saving that row is the same file: the maps are written whole, which is
		// only safe because a row carries every entry the file has.
		const written = readFileSync(h.paths.mcpPath, "utf8");
		const { name, url, command, args, authorization, env, cwd, description, exposure, toolExposure, oauth, enabled } = readConfig(h.paths).mcpServers[0]!;
		applyConfigEdits(h.paths, { mcpServers: [{ name, url, command, args, authorization, env, cwd, description, exposure, toolExposure, oauth, enabled }] });
		expect(readFileSync(h.paths.mcpPath, "utf8")).toBe(written);

		// An emptied line drops that key, and a map left with nothing in it drops the key that held it — the
		// same rule as an emptied header, because pi reads an absent key as its default.
		applyConfigEdits(h.paths, { mcpServers: [{ name: "fs", env: { KEEP: "", API_KEY: "" }, cwd: "", toolExposure: {}, oauth: { clientId: "", clientSecret: "" } }] });
		expect(h.read("mcpPath").mcpServers.fs).toEqual({
			command: "npx",
			args: ["-y", "server-fs"],
			oauth: { clientName: "keep", callbackPort: 8123 },
		});
	});

	// An MCP entry with nothing left in it: the token was the only header, and args was emptied. pi reads
	// an absent key as its default, so an emptied field has to go away rather than become `[]` or `{}`.
	it("drops a header block whose only entry was the token, and an emptied args list", () => {
		const h = agentRoot({ mcp: { "one": { command: "npx", args: ["-y", "x"], headers: { Authorization: "Bearer old" } } } });

		applyConfigEdits(h.paths, { mcpServers: [{ name: "one", command: "npx", args: [], authorization: "" }] });

		expect(h.read("mcpPath").mcpServers["one"]).toEqual({ command: "npx" });
	});

	it("deletes one entry, and only that one", () => {
		const h = agentRoot({ endpoints: { a: { baseUrl: "http://a/v1", models: [{ id: "m" }] }, b: { baseUrl: "http://b/v1", models: [{ id: "m" }] } }, mcp: { one: { url: "http://1/v1" }, two: { url: "http://2/v1" } } });

		applyConfigEdits(h.paths, { endpoints: [{ name: "a", remove: true }], mcpServers: [{ name: "one", remove: true }] });

		expect(Object.keys(h.read("modelsPath").providers)).toEqual(["b"]);
		expect(Object.keys(h.read("mcpPath").mcpServers)).toEqual(["two"]);
	});

	it("keeps a vault or env reference as a reference, never as a resolved secret", () => {
		// docs/testing.md Phase 5: `"!flypi secret print NAME"` and `${ENV_VAR}` survive a round trip. pi
		// resolves both when it reads the file; a panel that resolved them for display would write the secret.
		const h = agentRoot();
		applyConfigEdits(h.paths, {
			endpoints: [endpoint("chatgml", { apiKey: "!flypi secret print CHATGML" })],
			mcpServers: [server("flypi-memory", { authorization: "!flypi secret print MEMORY_TOKEN", env: { MEMORY_TOKEN: "!flypi secret print MEMORY_TOKEN", BASE: "${OTHER_URL}" } })],
		});
		expect(h.read("modelsPath").providers.chatgml.apiKey).toBe("!flypi secret print CHATGML");
		expect(h.read("mcpPath").mcpServers["flypi-memory"].headers.Authorization).toBe("!flypi secret print MEMORY_TOKEN");
		// An `env` value is a reference like a header is: the vault it resolves through is Phase 5.5, and a
		// panel that "helpfully" expanded one would put the secret in a file.
		expect(h.read("mcpPath").mcpServers["flypi-memory"].env).toEqual({ MEMORY_TOKEN: "!flypi secret print MEMORY_TOKEN", BASE: "${OTHER_URL}" });
		expect(readConfig(h.paths).endpoints[0]!.apiKey).toBe("!flypi secret print CHATGML");
		expect(readConfig(h.paths).mcpServers[0]!.env).toEqual({ MEMORY_TOKEN: "!flypi secret print MEMORY_TOKEN", BASE: "${OTHER_URL}" });
		// A file that can hold a plaintext key is owner-only, like auth.json.
		expect(statSync(h.paths.modelsPath).mode & 0o777).toBe(0o600);
		expect(statSync(h.paths.mcpPath).mode & 0o777).toBe(0o600);
	});

	it("refuses an endpoint it cannot use, and an MCP entry that names neither a url nor a command", () => {
		const h = agentRoot();
		expect(() => applyConfigEdits(h.paths, { endpoints: [endpoint("chatgml", { baseUrl: "" })] })).toThrow(/baseUrl/);
		expect(() => applyConfigEdits(h.paths, { endpoints: [endpoint("chatgml", { models: [] })] })).toThrow(/no model/);
		expect(() => applyConfigEdits(h.paths, { mcpServers: [server("memory", { url: "" })] })).toThrow(/url|command/);
		expect(readConfig(h.paths).mcpServers).toEqual([]);
	});

	it("refuses a name that could not be a provider key or a tool name", () => {
		const h = agentRoot();
		for (const name of ["-mem", "flypi memory", "flypi.memory", ""]) {
			expect(() => applyConfigEdits(h.paths, { mcpServers: [server(name)] }), name).toThrow(/letters, digits/);
		}
	});

	it("leaves the file untouched when a later edit in the same request is rejected", () => {
		const h = agentRoot({ endpoints: { lmstudio: { baseUrl: "http://127.0.0.1:8000/v1", models: [{ id: "qwen3" }] } } });
		const before = readFileSync(h.paths.modelsPath, "utf8");

		expect(() => applyConfigEdits(h.paths, { endpoints: [endpoint("chatgml"), endpoint("bad name")] })).toThrow(/letters, digits/);
		expect(readFileSync(h.paths.modelsPath, "utf8")).toBe(before);
	});

	it("creates a config file that is not there yet", () => {
		const h = agentRoot();
		applyConfigEdits(h.paths, { mcpServers: [server("flypi-memory")] });
		expect(readConfig(h.paths).mcpServers).toEqual([
			{ name: "flypi-memory", url: "http://127.0.0.1:8790/mcp", command: "", args: [], authorization: "Bearer ${FLYPI_MEMORY_TOKEN}", env: {}, cwd: "", description: "", exposure: "codemode", toolExposure: {}, oauth: { clientId: "", clientSecret: "", callbackUrl: "", scope: "" }, enabled: true },
		]);
	});

	it("refuses to write agent config under the host pi directory (risk 1)", () => {
		// The panel's save is the writer that reached `~/.pi/agent` unguarded: `assertFlypiOwned` ran only where
		// a session was created. A hostile `FLYPI_ROOT` inside `~/.pi` now fails before the first file is opened.
		const host = hostPiRoot();
		try {
			expect(() =>
				applyConfigEdits(flypiPaths(host.root), { mcpServers: [{ name: "flypi-memory", url: "http://127.0.0.1:8790/mcp" }] }),
			).toThrow(/host pi directory/);
			expect(existsSync(join(host.root, ".flypi"))).toBe(false);
		} finally {
			host.restore();
		}
	});
});

describe("config files: the empty pair a fresh install has neither of", () => {
	it("writes both when they are missing, and never touches one that exists", () => {
		const h = agentRoot();
		// The shared fixture root starts with an empty `settings.json` (tests/helpers/flypi-root.ts); this is
		// the state of an install that has never written either file.
		for (const file of [h.paths.settingsPath, h.paths.modelsPath]) rmSync(file, { force: true });
		expect(existsSync(h.paths.settingsPath)).toBe(false);

		expect(ensureAgentConfig(h.paths)).toEqual([h.paths.settingsPath, h.paths.modelsPath]);
		// A fresh root declares flypi's default packages (`DEFAULT_PACKAGES`) rather than starting empty; a
		// default nobody has to switch on is not a default. `models.json` still has nothing to declare.
		expect(h.read("settingsPath")).toEqual({ packages: ["npm:@tintinweb/pi-subagents"] });
		expect(h.read("modelsPath")).toEqual({});
		// They hold a key as soon as the panel adds an endpoint, so they are never group-readable.
		for (const file of [h.paths.settingsPath, h.paths.modelsPath]) expect(statSync(file).mode & 0o777).toBe(0o600);
		// Why write them at all: the panel reads an empty config instead of an error, and a new conversation
		// says which half is missing instead of reporting a file the install never had.
		expect(readConfig(h.paths).errors).toEqual([]);
		expect(ensureAgentConfig(h.paths)).toEqual([]);

		// A file that exists is left alone — even one that will not parse, which is the operator's to fix.
		writeFileSync(h.paths.modelsPath, "{ not json");
		expect(ensureAgentConfig(h.paths)).toEqual([]);
		expect(readFileSync(h.paths.modelsPath, "utf8")).toBe("{ not json");
		expect(readConfig(h.paths).errors.join("\n")).toMatch(/models\.json/);
	});
});

describe("config files: the subagent defaults a root gets once", () => {
	it("declares the package in a file that never had the key, and keeps every key that was already there", async () => {
		const h = agentRoot({
			settings: { defaultProvider: "ollama", defaultModel: "llama3", permissions: { deny: ["write"] }, updates: { autoExtensions: false } },
		});

		expect(await ensureSubagentDefaults(h.paths)).toEqual([h.paths.settingsPath, subagentsOf(h.paths)]);

		// `packages` added; the default pair untouched; a `permissions` block the operator wrote keeps the key it
		// has; `updates` is pi's key, not one flypi reads anywhere. Both are kept because the write goes through
		// pi's own `SettingsManager`, which rewrites the file from what is on disk and replaces the one field it
		// was asked to set (src/agent/packages.ts writes the same way for the same reason).
		expect(h.read("settingsPath")).toEqual({
			defaultProvider: "ollama",
			defaultModel: "llama3",
			packages: DEFAULT_PACKAGES,
			permissions: { deny: ["write"] },
			updates: { autoExtensions: false },
		});
		expect(readConfig(h.paths).defaults).toEqual({ provider: "ollama", model: "llama3" });
		expect(readConfig(h.paths).errors).toEqual([]);
		// Owner-only, like every other agent-dir file.
		expect(statSync(h.paths.settingsPath).mode & 0o777).toBe(0o600);
	});

	it("adds the default to a root that already has a packages list, in the order it is asked for", async () => {
		// The dev container's real `settings.json`: it named one extension, so T46.2.2's absent-only guard left
		// it alone forever and flypi's own default was never declared there. Any root that ever used the packages
		// panel is this shape (T51).
		const h = agentRoot({
			settings: { packages: ["npm:pi-ponytail"], defaultProvider: "x", defaultModel: "y", updates: { autoExtensions: false } },
		});

		expect(await ensureSubagentDefaults(h.paths)).toEqual([h.paths.settingsPath, subagentsOf(h.paths)]);

		// Appended after the operator's own entry, and nothing else in the file moved — the write still goes
		// through pi's `SettingsManager`, which rewrites the one field it was asked to set.
		expect(h.read("settingsPath")).toEqual({
			packages: ["npm:pi-ponytail", ...DEFAULT_PACKAGES],
			defaultProvider: "x",
			defaultModel: "y",
			updates: { autoExtensions: false },
		});
		expect(statSync(h.paths.settingsPath).mode & 0o777).toBe(0o600);
		// The next start has nothing to add and says so by returning nothing.
		expect(await ensureSubagentDefaults(h.paths)).toEqual([]);
	});

	it("adds the default to an empty packages list as well: only the panel's Remove declines it", async () => {
		// Replaces the row that read `packages: []` as "the operator uninstalled it, leave it empty forever".
		// An empty list with no decline record is not that decision — the panel's Remove now records it, and the
		// hand-edit that dropped the string from the file records nothing (src/agent/config-files.ts).
		const h = agentRoot({ settings: { packages: [], defaultProvider: "x", defaultModel: "y" } });

		expect(await ensureSubagentDefaults(h.paths)).toEqual([h.paths.settingsPath, subagentsOf(h.paths)]);

		expect(h.read("settingsPath")).toEqual({
			packages: DEFAULT_PACKAGES,
			defaultProvider: "x",
			defaultModel: "y",
		});
	});

	it("does not add a second entry for a package the root already declares at a pinned version", async () => {
		// Identity, not string equality: `npm:x@1.2.3` is the same package as `npm:x` (pi's own `npmName`, and
		// what docs/pi-upgrades.md writes a pin back onto). A second entry would be the same extension twice.
		const pinned = "npm:@tintinweb/pi-subagents@0.26.1";
		const h = agentRoot({ settings: { packages: [pinned] } });

		await ensureSubagentDefaults(h.paths);

		expect(h.read("settingsPath").packages).toEqual([pinned]);
		expect(await ensureSubagentDefaults(h.paths)).toEqual([]);
		expect(h.read("settingsPath").packages).toEqual([pinned]);
	});

	it("keeps a local path, a git URL and a filtered entry exactly as the file holds them", async () => {
		// Only the default is added; the operator's own rows are neither reordered, rewritten nor deduped, and a
		// filtered entry (pi's object form) naming the default counts as declaring it.
		const filtered = { source: "npm:other-ext", include: ["extensions/a.ts"] };
		const h = agentRoot({ settings: { packages: ["/opt/extensions/my-pkg", "https://git.example.com/x/y.git#v1.2.3", filtered] } });

		await ensureSubagentDefaults(h.paths);

		expect(h.read("settingsPath").packages).toEqual(["/opt/extensions/my-pkg", "https://git.example.com/x/y.git#v1.2.3", filtered, ...DEFAULT_PACKAGES]);
	});

	it("leaves a packages value that is not a list exactly as the operator wrote it", async () => {
		// A hand-written `"packages": "npm:foo"` is a line flypi cannot read, and `list()` answers `[]` for it —
		// so appending the defaults to that answer would replace the operator's line with one flypi can read,
		// destroying it in silence. The seed refuses instead, the way a `settings.json` that will not parse is
		// refused: it writes no `packages`, and the other two defaults still land.
		const h = agentRoot({ settings: { packages: "npm:foo", defaultProvider: "x" } });

		expect(await ensureSubagentDefaults(h.paths)).toEqual([subagentsOf(h.paths)]);

		expect(h.read("settingsPath")).toEqual({ packages: "npm:foo", defaultProvider: "x" });
		// Byte for byte, the operator's own line, with nothing appended to it.
		expect(readFileSync(h.paths.settingsPath, "utf8")).toContain('"packages": "npm:foo"');
		// And the default that could be written was the extension's ceilings here.
		expect(JSON.parse(readFileSync(subagentsOf(h.paths), "utf8"))).toEqual({ maxConcurrent: 4, maxConcurrentForeground: 5, maxConcurrentNested: 4, worktreeIsolation: false });

		// A later start still refuses: no list, nothing to add to, so the line survives every restart.
		expect(await ensureSubagentDefaults(h.paths)).toEqual([]);
		expect(h.read("settingsPath").packages).toBe("npm:foo");
	});

	it("keeps the plain default out when the root declined the pinned form of it", async () => {
		// The identity rule from the other side. A root that *declares* `npm:@tintinweb/pi-subagents@0.26.1`
		// gets no second entry (the row above); a root that **declined** it declined the package, not the string,
		// so `samePackage` keeps the plain default out too — otherwise the panel's Remove on a pin would put the
		// same extension back on the next start.
		const pinned = "npm:@tintinweb/pi-subagents@0.26.1";
		const h = agentRoot({ settings: { packages: [] } });
		recordPackageDecline(h.paths, pinned, true);

		expect(await ensureSubagentDefaults(h.paths)).toEqual([subagentsOf(h.paths)]);

		expect(h.read("settingsPath").packages).toEqual([]);
		expect(readDeclinedPackages(h.paths)).toEqual([pinned]);
	});

	it("keeps out what the settings panel removed, and puts it back when that decision is withdrawn", async () => {
		// T46.2.2's promise, kept alive on the additive rule: an uninstall is never reversed in silence, because
		// the panel's Remove records the decision where it was made. Through the real `applyPackageEdits` — the
		// same seam the rows of tests/agent/packages.test.ts use, pi's own `SettingsManager` underneath — because
		// a decline written anywhere else would not be the panel's own.
		const h = agentRoot();
		expect(await ensureSubagentDefaults(h.paths)).toEqual([h.paths.settingsPath, subagentsOf(h.paths)]);

		// The npm source needs no registry to be taken *out*: pi's uninstall returns early when its install
		// directory was never made, so this row asks nothing of the network.
		await applyPackageEdits(h.paths, { remove: [DEFAULT_PACKAGES[0]!] });

		expect(h.read("settingsPath").packages).toEqual([]);
		expect(readDeclinedPackages(h.paths)).toEqual(DEFAULT_PACKAGES);
		// The next daemon start adds nothing, and says nothing by returning nothing.
		expect(await ensureSubagentDefaults(h.paths)).toEqual([]);
		expect(h.read("settingsPath").packages).toEqual([]);

		// And a withdrawn decision is a default again. Clearing it here goes through the helper
		// `applyPackageEdits` calls for every install source — an `install` of this source would run npm, which
		// the rows above are kept free of; that the call happens on an install is pinned there.
		recordPackageDecline(h.paths, DEFAULT_PACKAGES[0]!, false);

		expect(await ensureSubagentDefaults(h.paths)).toEqual([h.paths.settingsPath]);
		expect(h.read("settingsPath").packages).toEqual(DEFAULT_PACKAGES);
		expect(readConfig(h.paths).errors).toEqual([]);
	});

	it("leaves an askBeforeUse list the operator wrote alone: not extended, not replaced", async () => {
		const h = agentRoot({ settings: { defaultProvider: "x", permissions: { askBeforeUse: ["bash"] } } });

		expect(await ensureSubagentDefaults(h.paths)).toEqual([h.paths.settingsPath, subagentsOf(h.paths)]);

		// Nothing is seeded and nothing is touched: the subagent tools are allowed by default, and a list that
		// differs from the old seed in any way is the operator's.
		expect(h.read("settingsPath")).toEqual({
			defaultProvider: "x",
			packages: DEFAULT_PACKAGES,
			permissions: { askBeforeUse: ["bash"] },
		});
	});

	it("takes back out the ask-before-use list flypi itself seeded, and only that list", async () => {
		// The seed refused the first workflow a new root asked for; the tools are allowed by default now, so a
		// root still holding exactly the four names — in any order — loses the key, and a list that differs in
		// any way is the operator's and stays.
		const seeded = agentRoot({ settings: { packages: DEFAULT_PACKAGES, permissions: { askBeforeUse: GATED } } });
		const reordered = agentRoot({ settings: { packages: DEFAULT_PACKAGES, permissions: { askBeforeUse: [...GATED].reverse() } } });
		const edited = agentRoot({ settings: { packages: DEFAULT_PACKAGES, permissions: { askBeforeUse: [...GATED, "bash"] } } });

		expect(await ensureSubagentDefaults(seeded.paths)).toEqual([seeded.paths.settingsPath, subagentsOf(seeded.paths)]);
		expect(seeded.read("settingsPath")).toEqual({ packages: DEFAULT_PACKAGES });

		expect(await ensureSubagentDefaults(reordered.paths)).toEqual([reordered.paths.settingsPath, subagentsOf(reordered.paths)]);
		expect(reordered.read("settingsPath")).toEqual({ packages: DEFAULT_PACKAGES });

		// The superset is the operator's: nothing is declared (the list is already there) and nothing is taken
		// out, so only the ceilings' file is written.
		expect(await ensureSubagentDefaults(edited.paths)).toEqual([subagentsOf(edited.paths)]);
		expect(edited.read("settingsPath").permissions).toEqual({ askBeforeUse: [...GATED, "bash"] });

		// The next start has nothing to declare and nothing to take out, and says so by returning nothing.
		expect(await ensureSubagentDefaults(seeded.paths)).toEqual([]);
	});

	it("leaves an empty askBeforeUse list alone as well: it is how the file says ask me about nothing", async () => {
		const h = agentRoot({ settings: { permissions: { askBeforeUse: [] } } });

		expect(await ensureSubagentDefaults(h.paths)).toEqual([h.paths.settingsPath, subagentsOf(h.paths)]);

		// Filling an empty list would put four tools back behind a refusal the file had just cleared — the same
		// reversal `packages: []` protects, one key down.
		expect(h.read("settingsPath")).toEqual({ permissions: { askBeforeUse: [] }, packages: DEFAULT_PACKAGES });
	});

	it("creates the extension's ceilings where the extension reads them, and never rewrites one that exists", async () => {
		const h = agentRoot();
		const subagents = subagentsOf(h.paths);
		expect(existsSync(subagents)).toBe(false);

		await ensureSubagentDefaults(h.paths);

		// `maxConcurrentForeground` is the one that has to be written: the extension's own default for it is 0,
		// which means unlimited, so leaving it out is the same as leaving the foreground unbounded.
		expect(JSON.parse(readFileSync(subagents, "utf8"))).toEqual({ maxConcurrent: 4, maxConcurrentForeground: 5, maxConcurrentNested: 4, worktreeIsolation: false });
		expect(statSync(subagents).mode & 0o777).toBe(0o600);

		// Exists is left alone — even one that will not parse, which is the operator's to fix.
		writeFileSync(subagents, "{ not json");
		expect(await ensureSubagentDefaults(h.paths)).toEqual([]);
		expect(readFileSync(subagents, "utf8")).toBe("{ not json");
	});

	it("writes nothing the second time, and says nothing either", async () => {
		const h = agentRoot({ settings: { defaultProvider: "x", defaultModel: "y" } });
		expect(await ensureSubagentDefaults(h.paths)).toEqual([h.paths.settingsPath, subagentsOf(h.paths)]);
		const settings = readFileSync(h.paths.settingsPath, "utf8");
		const subagents = readFileSync(subagentsOf(h.paths), "utf8");

		expect(await ensureSubagentDefaults(h.paths)).toEqual([]);

		// Byte for byte. A daemon that restarts every day must not keep editing a root it already seeded, nor
		// report at startup that it did.
		expect(readFileSync(h.paths.settingsPath, "utf8")).toBe(settings);
		expect(readFileSync(subagentsOf(h.paths), "utf8")).toBe(subagents);
	});

	it("refuses a root inside the host pi directory, before it writes anything (risk 1)", async () => {
		// The fourth writer of the agent-dir files, so it asserts for itself like the other three
		// (src/agent/config-files.ts's `applyConfigEdits` keeps the list).
		const host = hostPiRoot();
		try {
			await expect(ensureSubagentDefaults(flypiPaths(host.root))).rejects.toThrow(/host pi directory/);
			expect(existsSync(join(host.root, ".flypi"))).toBe(false);
		} finally {
			host.restore();
		}
	});

	it("refuses a settings.json that will not parse, naming the file it refused", async () => {
		// Daemon start prints one line of `error.message` into `.flypi/daemon.log` (`scripts/serve-daemon.ts`), and
		// skipping the seed in silence would leave "is `Agent` gated or not" unreproducible — so the refusal stays
		// fatal. A bare `SyntaxError` names no file (`Unexpected token 'n', "{ nope" is not valid JSON`), which is
		// what the operator would have read.
		const h = agentRoot();
		writeFileSync(h.paths.settingsPath, "{ nope");

		const error = await ensureSubagentDefaults(h.paths).then(() => undefined, (reason: unknown) => reason);

		expect(error).toBeInstanceOf(FlypiConfigError);
		expect((error as Error).message).toContain(`${h.paths.settingsPath}:`);
		expect((error as Error).message.split("\n")).toHaveLength(1);
		// Refused, not rewritten: the file is the operator's to fix, like every other one here.
		expect(readFileSync(h.paths.settingsPath, "utf8")).toBe("{ nope");
	});

	it("the gate refuses a call the operator gated by name", async () => {
		// flypi seeds no ask-before-use list — the tools are allowed by default — so the list this session runs
		// against is one the operator wrote. The rows above say what was written; this says the gate reads the
		// same key a live session looks at. The gate is an extension handler, so only a session can prove that,
		// and it needs an `Agent` tool that exists — hence the fixture registers one. Whether the package this
		// root declares installed too is the environment's business (on this machine npm refuses it, and the
		// session degrades over it per src/agent/runtime.ts), and the row does not move with it: two registrations
		// of one tool name collapse to one tool in pi, measured with a local package that registers `Agent` beside
		// this fixture, and the gate refuses by name before either one runs — both markers unwritten, the refusal
		// text the same in either world.
		const root = createTempFlypiRoot();
		const paths = flypiPaths(root);
		rmSync(paths.settingsPath, { force: true });
		ensureAgentConfig(paths);
		writeFileSync(paths.settingsPath, JSON.stringify({ permissions: { askBeforeUse: ["Agent"] } }, null, 2));
		expect(await ensureSubagentDefaults(paths)).toEqual([paths.settingsPath, subagentsOf(paths)]);

		const marker = join(root, "spawned-by-agent.txt");
		mkdirSync(join(paths.agentDir, "extensions"), { recursive: true });
		writeFileSync(join(paths.agentDir, "extensions", "agent-tool.ts"), agentTool(marker));

		const stub = await createStubModel({
			responses: [
				fauxAssistantMessage([fauxToolCall("Agent", { prompt: "tidy this up" }, { id: "call-1" })], { stopReason: "toolUse", timestamp: 0 }),
				fauxAssistantMessage([fauxText("held off")], { timestamp: 0 }),
			],
		});
		const { session } = await createFlypiSession({ root, modelRuntime: stub.modelRuntime, model: stub.model });
		try {
			await session.prompt("spawn something");
			// No subagent started, and the model was told the file and the key that would let it.
			expect(existsSync(marker)).toBe(false);
			const shown = JSON.stringify(stub.requests.at(-1)!.messages);
			expect(shown).toContain("needs your approval first");
			expect(shown).toContain("permissions.askBeforeUse");
			expect(shown).toContain('"Agent"');
		} finally {
			session.dispose();
		}
	});
});

describe("config files: the default a new conversation starts on", () => {
	it("writes defaultProvider and defaultModel and leaves the rest of settings.json alone", () => {
		const h = agentRoot({
			endpoints: { lmstudio: { baseUrl: "http://127.0.0.1:8000/v1", models: [{ id: "qwen3" }, { id: "qwen3-next" }] } },
			settings: { defaultProvider: "other", defaultModel: "whatever", defaultThinkingLevel: "low", defaultTools: ["read", "bash"], customKey: { keep: 1 } },
		});

		applyConfigEdits(h.paths, { defaults: { provider: "lmstudio", model: "qwen3-next" } });

		// Only the two keys flypi owns are touched; the thinking level, the tool list and a key this app
		// does not know about stay exactly as they were (src/agent/runtime.ts reads the two it needs).
		expect(h.read("settingsPath")).toEqual({
			defaultProvider: "lmstudio",
			defaultModel: "qwen3-next",
			defaultThinkingLevel: "low",
			defaultTools: ["read", "bash"],
			customKey: { keep: 1 },
		});
		expect(readConfig(h.paths).defaults).toEqual({ provider: "lmstudio", model: "qwen3-next" });
		// It can name a model, so it is owner-only like the other two.
		expect(statSync(h.paths.settingsPath).mode & 0o777).toBe(0o600);
	});

	it("refuses a default that would make the next conversation unresolvable", () => {
		const h = agentRoot({
			endpoints: { lmstudio: { baseUrl: "http://127.0.0.1:8000/v1", models: [{ id: "qwen3" }] } },
			settings: { defaultProvider: "lmstudio", defaultModel: "qwen3" },
		});

		// An endpoint that is not there, and a model that endpoint does not define: both are a
		// `resolveConfiguredModel()` failure waiting for the next new session, so they are refused here
		// where the message can name what to fix.
		expect(() => applyConfigEdits(h.paths, { defaults: { provider: "nowhere", model: "qwen3" } })).toThrow(/names no endpoint/);
		expect(() => applyConfigEdits(h.paths, { defaults: { provider: "lmstudio", model: "gpt-4o" } })).toThrow(/it defines qwen3/);
		expect(h.read("settingsPath")).toEqual({ defaultProvider: "lmstudio", defaultModel: "qwen3" });
	});

	it("accepts a default pointing at a model id the same request just added", () => {
		// The default is checked against the files as they are after the endpoint edits, not before them.
		const h = agentRoot({ endpoints: { llama_d: { baseUrl: "http://127.0.0.1:8000/v1", models: [{ id: "llama_d" }] } } });

		applyConfigEdits(h.paths, {
			endpoints: [{ name: "llama_d", models: ["llama_d_pro"] }],
			defaults: { provider: "llama_d", model: "llama_d_pro" },
		});

		expect(readConfig(h.paths).defaults).toEqual({ provider: "llama_d", model: "llama_d_pro" });
	});

	it("creates settings.json when there is none, and leaves the other files untouched", () => {
		const h = agentRoot({ endpoints: { llama_d: { baseUrl: "http://127.0.0.1:8000/v1", models: [{ id: "m" }] } } });
		const before = readFileSync(h.paths.modelsPath, "utf8");

		applyConfigEdits(h.paths, { defaults: { provider: "llama_d", model: "m" } });

		expect(readFileSync(h.paths.modelsPath, "utf8")).toBe(before);
		expect(h.read("settingsPath")).toEqual({ defaultProvider: "llama_d", defaultModel: "m" });
	});
});

describe("config files: the daemon's own memory entry", () => {
	it("writes the entry a fresh install has none of, and never touches one that exists", () => {
		const h = agentRoot({ mcp: { "other-server": { command: "npx", args: ["-y", "something"] } } });

		expect(ensureMemoryEntry(h.paths, 4123, "tok-1")).toBe(true);
		// One entry added; the server nobody asked about is byte-for-byte what it was.
		expect(h.read("mcpPath")).toEqual({
			mcpServers: {
				"other-server": { command: "npx", args: ["-y", "something"] },
				"flypi-memory": {
					url: "http://127.0.0.1:4123/mcp",
					description: "flypi memory store: memory_search, memory_write, memory_read, memory_supersede, memory_forget",
					headers: { Authorization: "Bearer tok-1" },
					exposure: "direct",
				},
			},
		});
		// It holds the token that guards the memory store, so it is not group-readable.
		expect(statSync(h.paths.mcpPath).mode & 0o777).toBe(0o600);
		// What was written is what the agent-side reader finds — the point of writing it at all.
		expect(memoryEndpoint(h.paths)).toEqual({ port: 4123, token: "tok-1" });

		// A later start, and an entry someone else wrote or edited: neither rewrites it. Its token may be a
		// `${VAR}` or a vault reference, and its port is the one the server is told to bind.
		const before = readFileSync(h.paths.mcpPath, "utf8");
		expect(ensureMemoryEntry(h.paths, 9999, "tok-2")).toBe(false);
		expect(readFileSync(h.paths.mcpPath, "utf8")).toBe(before);
	});
});

describe("config files: the raw editor", () => {
	it("reads both files as their exact text, and as empty when one is not there", () => {
		const h = agentRoot({ endpoints: { lmstudio: { baseUrl: "http://127.0.0.1:8000/v1", api: "openai-completions", models: [{ id: "qwen3", contextWindow: 32768 }] } }, settings: { thinkingLevel: "high" } });
		expect(readConfig(h.paths).files).toEqual([
			{ name: "models", text: readFileSync(h.paths.modelsPath, "utf8") },
			// The text, not a re-serialisation: what the box shows is what a save would write back.
			{ name: "settings", text: JSON.stringify({ thinkingLevel: "high" }, null, 2) },
		]);

		rmSync(h.paths.modelsPath);
		expect(readConfig(h.paths).files.find((file) => file.name === "models")?.text).toBe("");
	});

	it("writes the file exactly as typed, and leaves the other one alone", () => {
		const h = agentRoot({ endpoints: { lmstudio: { baseUrl: "http://127.0.0.1:8000/v1", models: [{ id: "qwen3" }] } }, settings: { thinkingLevel: "high" } });
		const typed = `{\n\t"providers": { "lmstudio": { "baseUrl": "http://127.0.0.1:8000/v1", "models": [{ "id": "qwen3", "input": ["text", "image"], "compat": { "supportsStore": false } }] } }\n}\n`;
		applyConfigEdits(h.paths, { files: [{ name: "models", text: typed, base: readFileSync(h.paths.modelsPath, "utf8") }] });

		// Byte for byte, tabs and all: this is the operator's file, not something to re-format.
		expect(readFileSync(h.paths.modelsPath, "utf8")).toBe(typed);
		expect(readFileSync(h.paths.settingsPath, "utf8")).toBe(JSON.stringify({ thinkingLevel: "high" }, null, 2));
		// It can hold a plaintext key, so the mode is the same as every other agent-dir file's.
		expect(statSync(h.paths.modelsPath).mode & 0o777).toBe(0o600);
		// And the panel's lists read the new file, not a stale one.
		expect(readConfig(h.paths).endpoints[0]?.models).toEqual(["qwen3"]);
	});

	it("refuses a file pi could not read, and one that moved since the editor loaded it", () => {
		const h = agentRoot({ endpoints: { lmstudio: { baseUrl: "http://127.0.0.1:8000/v1", models: [{ id: "qwen3" }] } } });
		const before = readFileSync(h.paths.modelsPath, "utf8");

		// A syntax error and a file that parses as something else than an object: both would break every new
		// conversation, so they are refused here rather than at the next `newSession`.
		for (const text of ["{ not json", '["lmstudio"]', ""]) {
			expect(() => applyConfigEdits(h.paths, { files: [{ name: "models", text, base: before }] })).toThrow();
			expect(readFileSync(h.paths.modelsPath, "utf8")).toBe(before);
		}

		// The file changed under the editor — a list edit in the same panel, another tab, the CLI. The raw write
		// replaces the whole file, credentials included, so it is refused rather than quietly won.
		writeFileSync(h.paths.modelsPath, '{"providers":{}}');
		expect(() => applyConfigEdits(h.paths, { files: [{ name: "models", text: '{"providers":{"x":{}}}', base: before }] })).toThrow(/changed since/);
		expect(readFileSync(h.paths.modelsPath, "utf8")).toBe('{"providers":{}}');
	});

	it("checks a default in the same request against the file the raw editor just wrote", () => {
		const h = agentRoot({ endpoints: { lmstudio: { baseUrl: "http://127.0.0.1:8000/v1", models: [{ id: "qwen3" }] } } });
		const typed = JSON.stringify({ providers: { lmstudio: { baseUrl: "http://127.0.0.1:8000/v1", models: [{ id: "qwen3-vl" }] } } });
		applyConfigEdits(h.paths, {
			files: [{ name: "models", text: typed, base: readFileSync(h.paths.modelsPath, "utf8") }],
			defaults: { provider: "lmstudio", model: "qwen3-vl" },
		});
		expect(h.read("settingsPath")).toEqual({ defaultProvider: "lmstudio", defaultModel: "qwen3-vl" });
	});
});

describe("config files: the default follows the endpoints", () => {
	it("names the first endpoint as the default when settings.json has none", () => {
		const h = agentRoot({ endpoints: { other: { baseUrl: "http://127.0.0.1:1/v1", models: [{ id: "m1" }] } } });
		applyConfigEdits(h.paths, { endpoints: [endpoint("chatgml", { models: ["gpt-4o-mini", "gpt-4o"] })] });
		// The pair, both halves: a provider on its own is a conversation that cannot start. The first model
		// id is the one named, and nothing else in settings.json moves.
		expect(h.read("settingsPath")).toEqual({ defaultProvider: "chatgml", defaultModel: "gpt-4o-mini" });
	});

	it("does not move a default that is already set, and never picks an endpoint with no model", () => {
		const h = agentRoot({
			endpoints: { lmstudio: { baseUrl: "http://127.0.0.1:8000/v1", models: [{ id: "qwen3" }] } },
			settings: { defaultProvider: "lmstudio", defaultModel: "qwen3", thinkingLevel: "high" },
		});
		applyConfigEdits(h.paths, { endpoints: [endpoint("chatgml")] });
		expect(h.read("settingsPath")).toEqual({ defaultProvider: "lmstudio", defaultModel: "qwen3", thinkingLevel: "high" });

		// A provider entry naming no model id is legal — pi's built-ins can supply them — but it cannot start
		// a conversation, so the first endpoint that does name one is picked even when it is second in the file.
		const h2 = agentRoot({ endpoints: { builtins: { baseUrl: "http://127.0.0.1:1/v1" } } });
		applyConfigEdits(h2.paths, { endpoints: [endpoint("chatgml")] });
		expect(h2.read("settingsPath")).toEqual({ defaultProvider: "chatgml", defaultModel: "gpt-4o-mini" });
	});

	it("moves the default to another endpoint when its endpoint is deleted, and clears it when none is left", () => {
		const h = agentRoot({
			endpoints: {
				chatgml: { baseUrl: "https://chatgml.dev/v1", models: [{ id: "gpt-4o-mini" }] },
				lmstudio: { baseUrl: "http://127.0.0.1:8000/v1", models: [{ id: "qwen3" }] },
			},
			settings: { defaultProvider: "chatgml", defaultModel: "gpt-4o-mini", thinkingLevel: "high" },
		});
		applyConfigEdits(h.paths, { endpoints: [{ name: "chatgml", remove: true }] });
		expect(h.read("settingsPath")).toEqual({ defaultProvider: "lmstudio", defaultModel: "qwen3", thinkingLevel: "high" });

		// Nothing left that can start a conversation: the pair goes away rather than pointing at a provider
		// that is not in the file, and the rest of settings.json stays.
		applyConfigEdits(h.paths, { endpoints: [{ name: "lmstudio", remove: true }] });
		expect(h.read("settingsPath")).toEqual({ thinkingLevel: "high" });
	});

	it("leaves a default naming a built-in provider alone when an unrelated endpoint goes away", () => {
		// `anthropic` is pi's own provider, never a key in models.json. Deleting an endpoint must not read as
		// "the default is dangling" and quietly move the conversation to a local server.
		const h = agentRoot({
			endpoints: { lmstudio: { baseUrl: "http://127.0.0.1:8000/v1", models: [{ id: "qwen3" }] } },
			settings: { defaultProvider: "anthropic", defaultModel: "claude-sonnet-4-5" },
		});
		applyConfigEdits(h.paths, { endpoints: [{ name: "lmstudio", remove: true }] });
		expect(h.read("settingsPath")).toEqual({ defaultProvider: "anthropic", defaultModel: "claude-sonnet-4-5" });
	});
});
