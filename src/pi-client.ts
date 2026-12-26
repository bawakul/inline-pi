import { spawn, type ChildProcess, type SpawnOptions } from "child_process";
import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { debugLog } from "./debug-log";

/** Terminal classification delivered via onSettle. */
export interface PiSettleResult {
	/** Final assistant content (may be empty). */
	finalContent: string;
	/** True if the run was cancelled. */
	aborted: boolean;
	/** True if pi reported an error stopReason. */
	error: boolean;
	/** Human-readable error when error === true. */
	errorMessage?: string;
	/** Last reported stop reason (e.g. "stop", "toolUse", "error"). */
	stopReason?: string;
}

export type PiStatus = "dead" | "ready" | "busy";

/** Coarse phase of the active run, for status-bar display. */
export type PiActivityPhase = "thinking" | "tool" | "responding" | "idle";

/** Activity signal derived from tool/turn/agent events (issue #6). */
export interface PiActivity {
	phase: PiActivityPhase;
	/** Tool name when phase === "tool". */
	toolName?: string;
	/** Number of tool calls so far in the active run. */
	toolCount?: number;
}

export interface PiClientOptions {
	/** Directory used as pi's cwd. */
	workingDirectory: string;
	/** Prompt -> agent_settled watchdog in ms. 0 disables. */
	timeoutMs: number;
	/**
	 * How long the queue is held after a response timeout while waiting for the
	 * aborted run's `agent_settled` (#20). Injectable for tests; not a
	 * user-facing setting. Defaults to DEFAULT_DRAIN_GRACE_MS.
	 */
	drainGraceMs?: number;
	/** Optional explicit pi executable; otherwise resolved from PATH. */
	piCommand?: string | null;
	/**
	 * Stable pi session id (issue #42). When set, spawn passes
	 * `--session-id <id>` so pi reattaches to that session file (find-or-create).
	 * When unset/empty, spawn keeps today's ephemeral `--no-session` behavior —
	 * also the no-rebuild kill switch: delete `sessionId` from data.json.
	 */
	sessionId?: string;
	/**
	 * Injectable spawn factory. Defaults to Node's child_process.spawn.
	 * Tests provide a fake-pi factory to exercise the real transport path.
	 */
	spawnCommand?: SpawnCommand;
	/** Status changes (dead/ready/busy). */
	onStatusChange?: (status: PiStatus, queuedDepth: number) => void;
	/** Streaming text delta for the currently active prompt id. */
	onDelta?: (id: string, delta: string) => void;
	/** Activity signal (thinking/tool) for the active run — issue #6. */
	onActivity?: (activity: PiActivity) => void;
	/** Terminal result for a prompt id. */
	onSettle?: (id: string, result: PiSettleResult) => void;
	/** Unexpected child exit (or after shutdown). */
	onExit?: (code: number | null, signal: string | null) => void;
	/** Recoverable transport / parse diagnostics. */
	onLog?: (message: string) => void;
}

export type SpawnCommand = (
	command: string,
	args: readonly string[],
	options: SpawnOptions
) => ChildProcess;

interface PromptRequest {
	id: string;
	message: string;
	resolve: () => void;
	reject: (err: Error) => void;
	buffer: string;
	stopReason?: string;
	errorMessage?: string;
	timeoutHandle?: NodeJS.Timeout;
	// Per-prompt streaming handlers (optional, for callout routing)
	onDelta?: (delta: string) => void;
	onSettle?: (result: PiSettleResult) => void;
	/** Called when the prompt is enqueued behind a busy run (#29 queued look). */
	onQueued?: () => void;
	// Tool-call count for this run (activity telemetry, issue #6)
	toolCount: number;
}

const DEFAULT_PI_TIMEOUT_MS = 300_000;
/** Default queue-hold window after a timeout abort (#20). Local aborts ack in <200ms. */
const DEFAULT_DRAIN_GRACE_MS = 2_000;
const PATH_PROBE_TIMEOUT_MS = 5_000;
const SHELL_PATH_SENTINEL_START = "__PI_PATH_S__";
const SHELL_PATH_SENTINEL_END = "__PI_PATH_E__";
const FALLBACK_PI_PATHS = [
	"/opt/homebrew/bin/pi",
	"/usr/local/bin/pi",
	path.join(os.homedir(), ".local", "bin", "pi"),
];

// Node binary candidates. cli.js is an ESM bundle that needs Node >= 22
// (it uses node:module enableCompileCache). Obsidian's own Electron node is
// too old, so we resolve the SYSTEM node from the login-shell PATH or these
// fallbacks. This follows pi's own RpcClient pattern: spawn `node` with
// cli.js as the entry arg, NOT the ~/.local/bin/pi launcher shell script
// (whose inner #!/usr/bin/env node fails with ENOENT when Obsidian's Dock-
// launched env has no node on PATH).
const NODE_BIN_FALLBACKS = [
	"/opt/homebrew/opt/node@24/bin/node",
	"/opt/homebrew/bin/node",
	"/usr/local/bin/node",
	path.join(os.homedir(), ".local", "share", "pi-node", "current", "bin", "node"),
	path.join(os.homedir(), ".npm-global", "bin", "node"),
	path.join(os.homedir(), ".bun", "bin", "node"),
];

// Cached resolved node binary path.
let cachedNodePath: string | undefined;

/** Find `node` on a PATH string (first match). */
function findNodeInPath(pathEnv: string): string | null {
	for (const dir of pathEnv.split(":")) {
		const p = path.join(dir.trim(), "node");
		try {
			if (fs.existsSync(p) && fs.statSync(p).isFile()) return p;
		} catch {}
	}
	return null;
}

/** Resolve the system node binary (login-shell PATH first, then fallbacks). */
async function resolveNodePath(): Promise<string> {
	if (cachedNodePath !== undefined) return cachedNodePath;
	const shellPath = await resolveLoginShellPath();
	if (shellPath) {
		const found = findNodeInPath(shellPath);
		if (found) { cachedNodePath = found; return found; }
	}
	for (const c of NODE_BIN_FALLBACKS) {
		try {
			if (fs.existsSync(c)) { cachedNodePath = c; return c; }
		} catch {}
	}
	cachedNodePath = "node"; // last resort: let PATH resolve at spawn (env has fallbacks)
	return cachedNodePath;
}

/** Resolve the pi cli.js entry from the pi-managed install (matches the pi
 * launcher's own resolution: read ~/.pi/agent/install/current-version, then
 * releases/<version>/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js).
 * Returns null if not found. */
function resolvePiCliJs(): string | null {
	const agentDir = path.join(os.homedir(), ".pi", "agent");
	const versionFile = path.join(agentDir, "install", "current-version");
	try {
		const version = fs.readFileSync(versionFile, "utf8").trim();
		if (!version) return null;
		const cli = path.join(
			agentDir, "install", "releases", version,
			"node_modules", "@earendil-works", "pi-coding-agent",
			"dist", "bundle", "cli.js",
		);
		return fs.existsSync(cli) ? cli : null;
	} catch {
		return null;
	}
}

/** Cached result of the async PATH probe. */
let cachedPiPath: string | undefined;
// Cached login-shell PATH. Used for the spawn env so the pi launcher's
// inner #!/usr/bin/env node script can find node (Obsidian launched from the
// Dock does not inherit the shell PATH, so node would be missing -> ENOENT).
let cachedShellPath: string | null | undefined;

async function fileExists(p: string): Promise<boolean> {
	try {
		await fs.promises.access(p, fs.constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

async function resolveLoginShellPath(): Promise<string | null> {
	const shell = process.env.SHELL || "/bin/zsh";
	const cmd = `echo "${SHELL_PATH_SENTINEL_START}$PATH${SHELL_PATH_SENTINEL_END}"`;
	return new Promise((resolve) => {
		let stdout = "";
		let settled = false;
		const child = spawn(shell, ["-i", "-l", "-c", cmd], {
			windowsHide: true,
			env: process.env,
		});

		const timer = setTimeout(() => {
			if (settled) return;
			settled = true;
			child.kill();
			resolve(null);
		}, PATH_PROBE_TIMEOUT_MS);

		child.stdout?.on("data", (chunk) => {
			stdout += chunk.toString("utf8");
		});

		child.on("error", () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(null);
		});

		child.on("close", () => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			const pattern = new RegExp(
				`${SHELL_PATH_SENTINEL_START}([^]*)${SHELL_PATH_SENTINEL_END}`
			);
			const m = stdout.match(pattern);
			resolve(m?.[1]?.trim() || null);
		});
	});
}

function findPiInPath(pathEnv: string): string[] {
	return pathEnv
		.split(":")
		.map((dir) => path.join(dir.trim(), "pi"))
		.filter(Boolean);
}

/**
 * Resolve the `pi` executable path asynchronously.
 * Probes the user's login-shell PATH first (sentinel + timeout), then checks
 * fallbacks and a known-good shim location discovered at install time.
 * Never hardcodes the managed-install release directory.
 */
export async function resolvePiPath(): Promise<string> {
	if (cachedPiPath !== undefined) return cachedPiPath;

	const candidates: string[] = [];

	const shellPath = await resolveLoginShellPath();
	cachedShellPath = shellPath;
	if (shellPath) {
		candidates.push(...findPiInPath(shellPath));
	}

	// Discovered shim location from `command -v pi` (Bawa's Lab install).
	// Kept as a fallback, not the sole source, so the probe stays meaningful.
	candidates.push(
		"/Users/bharadwajkulkarni/.local/bin/pi",
		...FALLBACK_PI_PATHS
	);

	for (const c of candidates) {
		if (await fileExists(c)) {
			cachedPiPath = c;
			return c;
		}
	}

	// Last resort: let the shell resolve it at spawn time.
	cachedPiPath = "pi";
	return cachedPiPath;
}

export class PiClient {
	private opts: Required<PiClientOptions>;
	private process: ChildProcess | null = null;
	private status: PiStatus = "dead";
	private queue: PromptRequest[] = [];
	private active: PromptRequest | null = null;
	private nextId = 1;
	private readBuffer = "";
	private shuttingDown = false;
	private piPath: string | null = null;
	/** True between a timeout abort and the aborted run's agent_settled (#20). */
	private draining = false;
	/** Fallback timer that releases the queue if pi never acknowledges the abort. */
	private drainTimer: NodeJS.Timeout | null = null;

	constructor(opts: PiClientOptions) {
		this.opts = {
			workingDirectory: opts.workingDirectory,
			timeoutMs: opts.timeoutMs ?? DEFAULT_PI_TIMEOUT_MS,
			drainGraceMs: opts.drainGraceMs ?? DEFAULT_DRAIN_GRACE_MS,
			piCommand: opts.piCommand ?? null,
			sessionId: opts.sessionId ?? "",
			spawnCommand: opts.spawnCommand ?? spawn,
			onStatusChange: opts.onStatusChange ?? (() => {}),
			onDelta: opts.onDelta ?? (() => {}),
			onActivity: opts.onActivity ?? (() => {}),
			onSettle: opts.onSettle ?? (() => {}),
			onExit: opts.onExit ?? (() => {}),
			onLog: opts.onLog ?? (() => {}),
		} as Required<PiClientOptions>;
	}

	/**
	 * Update the working directory used for the *next* spawn. Does NOT restart a
	 * running pi process — the current process keeps its cwd; the next respawn
	 * (after exit or shutdown) uses the new value. Lets the settings tab push a
	 * live change without a full plugin reload (issue #4).
	 */
	setWorkingDirectory(dir: string): void {
		const effective = dir && dir.length > 0 ? dir : "";
		if (effective !== this.opts.workingDirectory) {
			this.log(`setWorkingDirectory: ${this.opts.workingDirectory || "(vault root)"} -> ${effective || "(vault root)"}`);
			debugLog(`setWorkingDirectory: ${this.opts.workingDirectory || "(vault root)"} -> ${effective || "(vault root)"}`);
			this.opts.workingDirectory = effective;
		}
	}

	/**
	 * Update the response timeout used for the *next* armed watchdog. A
	 * prompt already running keeps its existing timer. Lets the settings tab
	 * push a live change without a full plugin reload (issue #40, mirroring
	 * the #4 working-directory fix).
	 */
	setTimeoutMs(ms: number): void {
		if (!Number.isFinite(ms) || ms <= 0) return;
		if (ms !== this.opts.timeoutMs) {
			this.log(`setTimeoutMs: ${this.opts.timeoutMs}ms -> ${ms}ms`);
			debugLog(`setTimeoutMs: ${this.opts.timeoutMs}ms -> ${ms}ms`);
			this.opts.timeoutMs = ms;
		}
	}

	private log(msg: string): void {
		this.opts.onLog(`[pi-client] ${msg}`);
	}

	private setStatus(status: PiStatus): void {
		if (this.status === status) return;
		this.status = status;
		this.opts.onStatusChange(status, this.queue.length);
	}

	/** Emit an activity signal for the active run (issue #6). No-op when no run is active. */
	private activity(phase: PiActivityPhase, toolName?: string): void {
		if (!this.active) return;
		this.opts.onActivity({ phase, toolName, toolCount: this.active.toolCount });
	}

	private nextPromptId(): string {
		return `pi-${Date.now()}-${this.nextId++}`;
	}

	/**
	 * True while a prompt is running, queued, or the queue is held draining
	 * (#20). The fresh-thread command refuses to run in this state (#42).
	 */
	isBusy(): boolean {
		return this.active !== null || this.draining || this.queue.length > 0;
	}

	/** Ensure the hidden pi process is running. */
	async ensureSpawned(): Promise<void> {
		if (this.process && this.process.exitCode === null) {
			return;
		}
		if (this.shuttingDown) {
			throw new Error("PiClient is shutting down");
		}
		return this.spawn();
	}

	private async spawn(): Promise<void> {
		this.setStatus("dead");
		if (this.piPath === null) {
			this.piPath = this.opts.piCommand ?? (await resolvePiPath());
		}

		// Spawn pi the way pi's own RpcClient does: `node <cli.js> --mode rpc ...`.
		// We do NOT spawn the ~/.local/bin/pi launcher shell script: its inner
		// #!/usr/bin/env node fails with ENOENT when Obsidian's Dock-launched env
		// has no node on PATH. Spawning node + cli.js directly sidesteps that.
		// cli.js is ESM needing Node >= 22, so resolveNodePath finds the system node.
		const cliJs = resolvePiCliJs();
		const nodeBin = await resolveNodePath();
		const cmd = nodeBin;
		// --thinking off: ;; note Q&A is fast inline exchange, not extended reasoning.
		// glm-5.3 (and other reasoning models) otherwise emit long thinking_delta
		// streams before any text_delta, so the callout appears frozen while it thinks.
		const args = [cliJs ? cliJs : "dist/cli.js", "--mode", "rpc", "--thinking", "off"];
		// #42: a stable session id makes the thread resumable across process death.
		// pi's `--session-id` is find-or-create (dist/main.js createSessionManager),
		// so no reattach logic is needed here — a respawn reopens the same file.
		if (this.opts.sessionId) {
			args.push("--session-id", this.opts.sessionId);
		} else {
			args.push("--no-session");
		}
		const env = {
			...process.env,
			// Keep a node-bearing PATH in case cli.js spawns children that need node.
			PATH: cachedShellPath ? `${cachedShellPath}:${process.env.PATH ?? ""}` : process.env.PATH ?? "",
		};

		// Validate cwd exists BEFORE spawning. Node's `spawn` reports a non-existent
		// cwd as ENOENT *on the binary*, not on the directory — a famous footgun that
		// spent six commits chasing PATH/node resolution before the real cause (a
		// shell-escaped working-directory string like "Bawa\\'s\\ Lab") was found.
		// Surface a clear, accurate error instead of the misleading spawn ENOENT.
		const cwd = this.opts.workingDirectory && this.opts.workingDirectory.length > 0
			? this.opts.workingDirectory
			: process.cwd();
		if (!fs.existsSync(cwd)) {
			const err = new Error(
				`Inline Pi working directory does not exist: "${cwd}". ` +
					`Check the "Pi working directory" setting (vault root is used when blank).`,
			);
			this.log(`spawn error (cwd missing): ${err.message}`);
			debugLog(`spawn error (cwd missing): ${cwd} ENOENT-as-directory`);
			this.setStatus("dead");
			throw err;
		}

		this.log(`spawning: ${cmd} ${args.join(" ")} cwd=${cwd}`);
		debugLog(`spawn: ${cmd} ${args.join(" ")} cwd=${cwd}`);

		return new Promise((resolve, reject) => {
			if (!cliJs) {
				reject(new Error("Could not find pi cli.js in ~/.pi/agent/install"));
				return;
			}
			let resolved = false;
			const proc = this.opts.spawnCommand(cmd, args, {
				cwd,
				env,
				windowsHide: true,
				stdio: ["pipe", "pipe", "pipe"],
			});

			this.process = proc;

			proc.on("error", (err) => {
				this.log(`spawn error: ${err.message}`);
				debugLog(`spawn error: ${err.message} ENOENT=${(err as any).code === "ENOENT"}`);
				this.setStatus("dead");
				if (!resolved) {
					resolved = true;
					reject(err);
				} else {
					this.failActiveAndQueued(new Error(`pi process error: ${err.message}`));
				}
			});

			proc.on("exit", (code, signal) => {
				this.log(`process exited code=${code} signal=${signal}`);
				debugLog(`spawn exit: code=${code} signal=${signal}`);
				this.process = null;
				this.setStatus("dead");
				this.failActiveAndQueued(new Error("pi process exited unexpectedly"));
				this.opts.onExit(code, signal);
			});

			proc.stderr?.on("data", (chunk) => {
				const text = chunk.toString("utf8").trimEnd();
				if (text) this.log(`stderr: ${text}`);
			});

			proc.stdout?.on("data", (chunk) => this.handleStdoutChunk(chunk));

			// Give the process a tick to fail (ENOENT, etc.) before reporting ready.
			setImmediate(() => {
				if (!resolved) {
					resolved = true;
					if (proc.exitCode !== null || proc.signalCode !== null) {
						reject(new Error("pi process failed immediately after spawn"));
					} else {
						this.setStatus(this.active ? "busy" : "ready");
						resolve();
					}
				}
			});
		});
	}

	private handleStdoutChunk(chunk: Buffer): void {
		this.readBuffer += chunk.toString("utf8");
		// Strict LF split — never readline, which splits on U+2028/U+2029.
		const lines = this.readBuffer.split("\n");
		this.readBuffer = lines.pop() ?? "";
		for (const line of lines) {
			if (line.length === 0) continue;
			this.handleLine(line);
		}
	}

	private handleLine(line: string): void {
		let msg: any;
		try {
			msg = JSON.parse(line);
		} catch (err) {
			this.log(`malformed JSON on stdout (${line.length} chars): ${(err as Error).message}`);
			return;
		}

		// pi's id-less parse-error response has no id.
		if (msg.command === "parse" && msg.error) {
			this.log(`pi parse error: ${msg.error}`);
			return;
		}

		const id = typeof msg.id === "string" ? msg.id : undefined;

		if (msg.type === "response" && id) {
			this.handleResponse(id, msg.data);
			return;
		}

		// Only message_update / message_end carry the prompt id. Gate those by id
		// so a late delta from an already-settled prompt doesn't corrupt the active
		// one. Tool/turn/agent/extension events are session-scoped (no prompt id, or
		// their own UUID) and attach to the active prompt regardless of id — issue
		// #6. This also lets extension_ui_request (which carries its own UUID) reach
		// its handler instead of being dropped as "stale".
		const promptScoped =
			msg.type === "message_update" || msg.type === "message_end";
		if (promptScoped && id && this.active && id !== this.active.id) {
			this.log(`ignoring event for stale id ${id}; active=${this.active.id}`);
			return;
		}

		// Log event type for observability
		debugLog(`event ${msg.type} id=${id ?? "none"} active=${this.active?.id ?? "none"}`);

		switch (msg.type) {
			case "message_update": {
				const ev = msg.assistantMessageEvent;
				if (ev?.type === "text_delta" && typeof ev.delta === "string") {
					if (this.active) {
						this.active.buffer += ev.delta;
						this.opts.onDelta(this.active.id, ev.delta);
						const routed = !!this.active.onDelta;
						if (routed) this.active.onDelta!(ev.delta);
						debugLog(`routed delta to ${routed ? "per-prompt" : "opts.onDelta"} len=${ev.delta.length}`);
					}
				}
				break;
			}
			case "message_end": {
				if (this.active && typeof msg.message === "string") {
					this.active.buffer = msg.message;
				}
				if (msg.stopReason && this.active) {
					this.active.stopReason = msg.stopReason;
				}
				break;
			}
			// --- Activity events (issue #6): drive the status bar via onActivity. ---
			// agent_start / turn_start -> thinking. tool_execution_* -> tool (with
			// toolName + running toolCount). message_start / turn_end don't change
			// the phase: message_start fires for tool-result messages too, and
			// message_update text_delta is the reliable "responding" signal (the
			// byte-count detail is set by main.ts's onDelta handler).
			case "agent_start":
			case "turn_start": {
				this.activity("thinking");
				break;
			}
			case "turn_end": {
				debugLog(`turn_end (toolResults=${msg.toolResults?.length ?? 0})`);
				// No phase change — the next turn_start / agent_settled drives the bar.
				break;
			}
			case "message_start": {
				// Fires for both assistant and tool-result messages; don't change phase.
				// Reset buffer so each turn's text_delta starts fresh (issue #8).
				// Without this, deltas from turn N+1 append to turn N's message_end
				// content, mashing multi-turn responses.
				if (this.active) {
					this.active.buffer = "";
				}
				break;
			}
			case "tool_execution_start": {
				if (this.active) this.active.toolCount++;
				this.activity("tool", msg.toolName);
				debugLog(`tool_start ${msg.toolName} count=${this.active?.toolCount}`);
				break;
			}
			case "tool_execution_update": {
				// Liveness only; keep current tool phase + toolName.
				if (this.active) this.activity("tool", msg.toolName);
				break;
			}
			case "tool_execution_end": {
				if (this.active) this.activity("tool", msg.toolName);
				debugLog(`tool_end ${msg.toolName} isError=${msg.isError}`);
				break;
			}
			case "agent_settled": {
				this.handleAgentSettled(msg);
				break;
			}
			case "agent_end": {
				if (msg.willRetry) {
					this.log("agent_end willRetry=true; waiting for agent_settled");
				}
				break;
			}
			case "auto_retry_start":
			case "auto_retry_end": {
				this.log(`auto_retry ${msg.type}${"success" in msg ? ` success=${msg.success}` : ""}`);
				break;
			}
			case "extension_ui_request": {
				this.handleExtensionUiRequest(msg);
				break;
			}
			// thinking_* events are liveness signals — the model is reasoning before text.
			// We don't render thinking content (T42: the callout holds its pending header
			// until settle), but surface them via onLog + onActivity(thinking) so the
			// status bar shows "thinking…" instead of a dead spin.
			case "thinking_start":
			case "thinking_delta": {
				if (this.active) {
					this.opts.onLog(`thinking (${msg.assistantMessageEvent?.type})`);
					this.activity("thinking");
				}
				break;
			}
			case "queue_update":
			case "session_info_changed":
			case "thinking_level_changed":
			case "extension_error":
			case "compaction_started":
			case "compaction_finished": {
				this.log(`ignoring ${msg.type}`);
				break;
			}
			default: {
				// Unknown events are logged but not fatal.
				this.log(`unknown event type: ${msg.type}`);
			}
		}
	}

	private handleResponse(id: string, data: any): void {
		if (!this.active || this.active.id !== id) {
			this.log(`response for unexpected id ${id}`);
			return;
		}
		const disposition = data?.disposition;
		if (disposition === "started") {
			this.log(`prompt ${id} started`);
			this.active.resolve();
			this.setStatus("busy");
		} else if (disposition === "handled") {
			this.log(`prompt ${id} handled (no stream)`);
			this.active.resolve();
			// No run, no agent_settled — finalize immediately.
			this.settleActive({
				finalContent: this.active.buffer,
				aborted: false,
				error: false,
				stopReason: "handled",
			});
		} else if (disposition === "queued") {
			// Client-side FIFO means this should never happen; log and keep waiting.
			this.log(`unexpected queued disposition for ${id}`);
		} else {
			this.log(`unknown disposition ${disposition} for ${id}`);
		}
	}

	private handleAgentSettled(msg: any): void {
		// A late agent_settled from a timed-out run (#20): consume it and release
		// the held queue. The timed-out prompt already settled with the timeout
		// error, so this settle carries nothing we still need — and it must never
		// reach a prompt that was promoted in the meantime.
		if (this.draining) {
			this.endDrain("late agent_settled");
			return;
		}
		if (!this.active) return;
		const aborted = msg.aborted === true;
		const stopReason = msg.stopReason ?? this.active.stopReason;
		const errorMessage = msg.errorMessage ?? this.active.errorMessage;

		if (aborted) {
			this.settleActive({
				finalContent: this.active.buffer,
				aborted: true,
				error: false,
				stopReason,
			});
		} else if (stopReason === "error") {
			this.settleActive({
				finalContent: this.active.buffer,
				aborted: false,
				error: true,
				errorMessage: errorMessage || "pi reported an error",
				stopReason,
			});
		} else {
			this.settleActive({
				finalContent: this.active.buffer,
				aborted: false,
				error: false,
				stopReason,
			});
		}
	}

	private handleExtensionUiRequest(msg: any): void {
		const reqId = msg.id;
		this.log(`auto-cancelling extension_ui_request id=${reqId}`);
		this.send({ type: "extension_ui_response", id: reqId, cancelled: true });
	}

	private settleActive(result: PiSettleResult): void {
		const req = this.active;
		if (!req) return;
		this.active = null;
		if (req.timeoutHandle) {
			clearTimeout(req.timeoutHandle);
			req.timeoutHandle = undefined;
		}
		const status = result.aborted ? "aborted" : result.error ? "error" : "ok";
		debugLog(`settle ${req.id} status=${status} error=${result.error} finalLen=${result.finalContent.length}`);
		this.opts.onSettle(req.id, result);
		// Also call per-prompt onSettle if present
		req.onSettle?.(result);
		this.dispatchNext();
	}

	/**
	 * Leave the drain state and release the held queue (#20).
	 * Called when the aborted run's agent_settled finally arrives.
	 */
	private endDrain(reason: string): void {
		if (this.drainTimer) {
			clearTimeout(this.drainTimer);
			this.drainTimer = null;
		}
		if (!this.draining) return;
		this.draining = false;
		this.log(`drain complete (${reason}); releasing queue`);
		void this.dispatchNext();
	}

	/**
	 * Drop the drain state without dispatching. A dead client (process exit,
	 * shutdown) must never promote a prompt from a dangling drain timer.
	 */
	private clearDrain(): void {
		if (this.drainTimer) {
			clearTimeout(this.drainTimer);
			this.drainTimer = null;
		}
		this.draining = false;
	}

	/**
	 * Fallback for a pi that never acknowledges the abort: release the queue
	 * anyway, loudly. The residual race (a *later* agent_settled can still hit the
	 * freshly promoted prompt) is accepted and bounded by drainGraceMs.
	 */
	private onDrainGraceExpired(promptId: string): void {
		this.drainTimer = null;
		this.draining = false;
		this.log(
			`drain grace expired for ${promptId} after ${this.opts.drainGraceMs}ms; ` +
				`releasing queue — pi did not acknowledge abort`
		);
		debugLog(`drain grace expired ${promptId} after ${this.opts.drainGraceMs}ms`);
		void this.dispatchNext();
	}

	private failActiveAndQueued(err: Error): void {
		// No dispatch can follow a dead client: kill any in-flight drain timer.
		this.clearDrain();
		// Even a prompt that never became active already has a callout to settle.
		const failed = this.queue.splice(0);
		if (this.active) {
			failed.unshift(this.active);
			this.active = null;
		}
		for (const req of failed) {
			if (req.timeoutHandle) clearTimeout(req.timeoutHandle);
			req.reject(err);
			const failResult: PiSettleResult = {
				finalContent: req.buffer,
				aborted: false,
				error: true,
				errorMessage: err.message,
			};
			this.opts.onSettle(req.id, failResult);
			try {
				req.onSettle?.(failResult);
			} catch (cause) {
				// One stale editor must not strand the remaining prompts.
				this.log(`could not settle callout ${req.id}: ${String(cause)}`);
			}
		}
		this.setStatus("dead");
	}

	private send(obj: unknown): void {
		const proc = this.process;
		if (!proc || proc.stdin?.writable === false) {
			this.log("cannot send: stdin closed");
			return;
		}
		const line = JSON.stringify(obj) + "\n";
		proc.stdin!.write(line, (err) => {
			if (err) this.log(`stdin write error: ${err.message}`);
		});
	}

	/**
	 * Enqueue a prompt. Resolves once the prompt is accepted by pi
	 * (disposition "started" or "handled"). Streaming deltas and the final
	 * settlement arrive via onDelta / onSettle callbacks.
	 *
	 * @param message The prompt message
	 * @param handlers Optional per-prompt handlers for streaming (onDelta, onSettle)
	 *        and lifecycle (onQueued)
	 * @returns The prompt id (resolves when accepted by pi, before streaming completes)
	 */
	async prompt(message: string, handlers?: { onDelta?: (delta: string) => void; onSettle?: (result: PiSettleResult) => void; onQueued?: () => void }): Promise<string> {
		const id = this.nextPromptId();
		debugLog(`prompt ${id} queue: len=${message.length} cwd=${this.opts.workingDirectory}`);
		return new Promise((resolveOuter, rejectOuter) => {
			let settled = false;
			const req: PromptRequest = {
				id,
				message,
				onDelta: handlers?.onDelta,
				onSettle: handlers?.onSettle,
				onQueued: handlers?.onQueued,
				resolve: () => {
					if (settled) return;
					settled = true;
					resolveOuter(id);
				},
				reject: (err) => {
					if (settled) return;
					settled = true;
					rejectOuter(err);
				},
				buffer: "",
			toolCount: 0,
			};
			this.queue.push(req);
			// #29: a prompt that lands behind a busy run is queued, not pending.
			// (The #20 drain state folds into this predicate on rebase — during a
			// drain the queue is also held.) Cold-start spawn delay is NOT marked
			// queued: pi is booting, not waiting on another run.
			const willQueue = this.active !== null || this.draining;
			if (willQueue) req.onQueued?.();
			this.dispatchNext();
		});
	}

	private async dispatchNext(): Promise<void> {
		// `draining` (#20): the active run timed out and was aborted, but pi has not
		// acknowledged it yet. Promoting the next prompt now lets the old run's late
		// agent_settled / stray tool events settle the new prompt. Hold until the
		// late agent_settled arrives (endDrain) or the grace period expires.
		if (this.active || this.draining || this.queue.length === 0) return;
		if (this.shuttingDown) {
			this.failActiveAndQueued(new Error("PiClient is shutting down"));
			return;
		}

		try {
			await this.ensureSpawned();
		} catch (err) {
			this.failActiveAndQueued(err as Error);
			return;
		}

		const req = this.queue.shift()!;
		this.active = req;
		this.setStatus("busy");

		if (this.opts.timeoutMs > 0) {
			req.timeoutHandle = setTimeout(() => {
				this.log(`prompt ${req.id} timed out after ${this.opts.timeoutMs}ms; aborting`);
				debugLog(`timeout ${req.id} after ${this.opts.timeoutMs}ms`);
				this.send({ type: "abort" });
				// Hold the queue until pi acknowledges the abort (#20). The timed-out
				// prompt still settles red immediately; only the *next* dispatch waits.
				this.draining = true;
				this.drainTimer = setTimeout(
					() => this.onDrainGraceExpired(req.id),
					this.opts.drainGraceMs
				);
				this.settleActive({
					finalContent: req.buffer,
					aborted: false,
					error: true,
					errorMessage: "Response timeout",
				});
			}, this.opts.timeoutMs);
		}

		this.send({ id: req.id, type: "prompt", message: req.message });
	}

	/** Cancel the active prompt. Resolves once the aborted settlement arrives. */
	async abort(): Promise<void> {
		// During a drain (post-timeout) the abort has already been sent and there is
		// no active prompt left to wait on — resolve immediately (#20).
		if (!this.active) return;
		return new Promise((resolve, reject) => {
			const req = this.active;
			if (!req) {
				resolve();
				return;
			}
			const originalSettle = this.opts.onSettle;
			const once = (id: string, result: PiSettleResult) => {
				if (id !== req.id) return;
				this.opts.onSettle = originalSettle;
				if (result.aborted) {
					resolve();
				} else {
					reject(new Error("prompt settled without abort flag"));
				}
			};
			this.opts.onSettle = (id, result) => {
				originalSettle(id, result);
				once(id, result);
			};
			this.send({ type: "abort" });
		});
	}

	/** Close stdin for orderly shutdown and wait for process exit. */
	async shutdown(timeoutMs = 2_000): Promise<void> {
		this.shuttingDown = true;
		this.clearDrain();
		this.failActiveAndQueued(new Error("PiClient is shutting down"));

		const proc = this.process;
		if (!proc) return;

		return new Promise((resolve) => {
			let resolved = false;
			const finish = () => {
				if (resolved) return;
				resolved = true;
				resolve();
			};

			const timer = setTimeout(() => {
				this.log("shutdown grace expired; terminating pi");
				proc.kill("SIGTERM");
				setTimeout(() => {
					if (!resolved) {
						this.log("SIGTERM grace expired; killing pi");
						proc.kill("SIGKILL");
					}
					finish();
				}, 500);
			}, timeoutMs);

			proc.on("exit", () => {
				clearTimeout(timer);
				finish();
			});

			if (proc.stdin?.writable) {
				proc.stdin.end(() => {
					// stdin closed; wait for graceful exit above.
				});
			} else {
				proc.kill("SIGTERM");
			}
		});
	}
}
