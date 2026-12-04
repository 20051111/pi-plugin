import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const TIMEOUT_MS = 5 * 60 * 1000;
const STATUS_KEY = "async-subagent";
/** Keep the last 8k chars of a growing stream; drops a leading lone surrogate left by the cut. */
const tailText = (text: string) => text.slice(-8000).replace(/^[\uDC00-\uDFFF]/, "");
type Job = {
	id: number;
	task: string;
	batchKey?: string;
	started: number;
	child: ChildProcess;
	timer: ReturnType<typeof setTimeout>;
	stdout: string;
	stderr: string;
	reason?: string;
	done: boolean;
};

export default function (pi: ExtensionAPI) {
	// A child Pi process must never offer spawn_subagent, otherwise subagents could nest recursively.
	if (process.env.PI_ASYNC_SUBAGENT === "1") return;
	let nextId = 1;
	let ui: ExtensionContext["ui"] | undefined;
	let shuttingDown = false;
	const jobs = new Map<number, Job>();
	const batches = new Map<string, { pending: Set<number>; reports: Map<number, string> }>();
	const tail = (text: string, max = 4000) => {
		if (text.length <= max) return text.trim();
		const kept = Array.from(text).slice(-max).join(""); // by code point, never splits surrogate pairs
		return `…[truncated ${text.length - kept.length} chars]\n${kept}`;
	};
	const status = () => ui?.setStatus(STATUS_KEY, jobs.size ? `Subagents: ${jobs.size} running` : undefined);

	// Same strategy as Pi's bundled subagent example: reuse this process's CLI entry when it is Pi's own
	// bundle (dist/.../cli.js), otherwise fall back to `pi` on PATH. On Windows the PATH install is a
	// pi.cmd shim, which only launches through a shell, so arguments are quoted.
	const invocation = (args: string[]) => {
		const script = process.argv[1];
		if (script && /[\\/]cli\.js$/.test(script) && existsSync(script))
			return { command: process.execPath, args: [script, ...args], shell: false };
		return { command: "pi", args: args.map((a) => `"${a.replace(/"/g, '\\"')}"`), shell: true };
	};
	const stop = (job: Job, reason: string) => {
		if (job.done || job.reason) return;
		job.reason = reason;
		if (process.platform === "win32" && job.child.pid)
			spawn("taskkill", ["/pid", String(job.child.pid), "/t", "/f"], { stdio: "ignore" });
		else job.child.kill("SIGTERM");
	};
	const wake = (message: string) => {
		if (shuttingDown) return;
		try {
			pi.sendUserMessage(`[后台子代理完成]\n${message}`, { deliverAs: "followUp" });
		} catch (error) {
			ui?.notify(`Subagent report failed: ${String(error)}`, "error");
		}
	};
	const finish = (job: Job, code: number | null, signal: string | null, spawnError?: string) => {
		if (job.done) return;
		job.done = true;
		clearTimeout(job.timer);
		jobs.delete(job.id);
		status();
		const outcome = spawnError ?? job.reason ?? `exit=${code ?? "none"}${signal ? `, signal=${signal}` : ""}`;
		let report = `#${job.id} (${outcome})\nTask: ${job.task}\nOutput:\n${tail(job.stdout) || "(no output)"}`;
		if (code !== 0 || spawnError || job.reason) report += `\nstderr (tail):\n${tail(job.stderr, 2000) || "(empty)"}`;
		if (!job.batchKey) return wake(report);
		const batch = batches.get(job.batchKey);
		if (!batch) return;
		batch.pending.delete(job.id);
		batch.reports.set(job.id, report);
		if (!batch.pending.size) {
			batches.delete(job.batchKey);
			const reports = [...batch.reports.entries()].sort(([a], [b]) => a - b).map(([, r]) => r);
			wake(`Batch ${job.batchKey} complete (${reports.length} tasks):\n\n${reports.join("\n\n---\n\n")}`);
		}
	};

	pi.on("session_start", (_event, ctx) => { ui = ctx.ui; status(); });
	pi.on("session_shutdown", (event, ctx) => {
		shuttingDown = true;
		for (const job of jobs.values()) stop(job, `stopped by session ${event.reason}`);
		jobs.clear();
		batches.clear();
		ctx.ui.setStatus(STATUS_KEY, undefined);
	});
	pi.registerTool({
		name: "spawn_subagent",
		label: "Async Subagent",
		description: "Run an independent, preferably read-only task in a background Pi process. Returns immediately. Completion sends a follow-up report; matching batch_key values produce one combined report after all active tasks of that batch finish. Default timeout: 5 minutes.",
		promptSnippet: "Delegate independent long-running read-only analysis, searches, log inspection, or tests without blocking",
		parameters: Type.Object({
			task: Type.String({ description: "Self-contained task for the subagent" }),
			model: Type.Optional(Type.String({ description: "Pi --model value; defaults to the current session model" })),
			cwd: Type.Optional(Type.String({ description: "Working directory; defaults to the session cwd" })),
			batch_key: Type.Optional(Type.String({ description: "Shared key for a single combined completion report" })),
		}),
		async execute(_id, params, _signal, _onUpdate, ctx) {
			ui = ctx.ui;
			const id = nextId++;
			const args = ["-p", "--no-session"];
			const model = params.model ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
			if (model) args.push("--model", model);
			args.push("--", params.task);
			const inv = invocation(args);
			const child = spawn(inv.command, inv.args, {
				cwd: resolve(ctx.cwd, params.cwd ?? "."), stdio: ["ignore", "pipe", "pipe"], shell: inv.shell,
				env: { ...process.env, PI_ASYNC_SUBAGENT: "1" }, // isolation marker, see factory guard
			});
			const job: Job = { id, task: params.task, batchKey: params.batch_key, started: Date.now(), child,
				timer: setTimeout(() => stop(job, "Timed out after 5 minutes"), TIMEOUT_MS), stdout: "", stderr: "", done: false };			jobs.set(id, job);
			if (job.batchKey) {
				const batch = batches.get(job.batchKey) ?? { pending: new Set<number>(), reports: new Map<number, string>() };
				batch.pending.add(id);
				batches.set(job.batchKey, batch);
			}
			child.stdout?.on("data", (chunk: Buffer) => { job.stdout = tailText(job.stdout + chunk.toString("utf8")); });
			child.stderr?.on("data", (chunk: Buffer) => { job.stderr = tailText(job.stderr + chunk.toString("utf8")); });			child.once("error", (error) => finish(job, null, null, `Spawn error: ${error.message}`));
			child.once("close", (code, signal) => finish(job, code, signal));
			status();
			return { content: [{ type: "text", text: `Subagent #${id} started in background` }], details: { id, pid: child.pid } };
		},
	});
	pi.registerCommand("subagents", {
		description: "List background subagents, or use: kill [id]",
		handler: async (args, ctx) => {
			const match = args.trim().match(/^kill(?:\s+(\d+))?$/);
			if (!args.trim()) {
				const list = [...jobs.values()].map((j) =>
					`#${j.id} ${Math.floor((Date.now() - j.started) / 1000)}s ${j.task.replace(/\s+/g, " ").slice(0, 100)}${j.batchKey ? ` [${j.batchKey}]` : ""}`);
				ctx.ui.notify(list.join("\n") || "No subagents running.", "info");
			} else if (match) {
				const targets = match[1] ? [jobs.get(Number(match[1]))] : [...jobs.values()];
				if (match[1] && !targets[0]) ctx.ui.notify(`Subagent #${match[1]} is not running.`, "warning");
				for (const job of targets) if (job) stop(job, "killed by /subagents");
				if (targets.length) ctx.ui.notify(`Stopping ${targets.filter(Boolean).length} subagent(s).`, "info");
			} else ctx.ui.notify("Usage: /subagents [kill [id]]", "warning");
		},
	});
}
