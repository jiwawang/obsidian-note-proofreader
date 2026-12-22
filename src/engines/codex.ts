// Codex, through `codex app-server`: the interface OpenAI documents for building Codex into
// other local or open-source apps. Codex keeps and refreshes its own ChatGPT sign-in.

import { t } from "../i18n";
import { buildAgentPrompts, claimLines, extractResult, passageOf, RESULT_SCHEMA, ReviewError, ReviewResult } from "../prompt";
import { runJson, runToEnd } from "./process";
import type { EngineModel, Harness, HarnessRequest, Step, UsageWindow } from "./types";
import { EFFORTS } from "./types";

type Json = Record<string, unknown>;

/**
 * Everything a check doesn't need. Above all the ways to open local files or run commands, so
 * that a web page can't talk the model into using them.
 */
const UNNEEDED = [
	...["shell_tool", "unified_exec", "view_image", "computer_use", "browser_use", "browser_use_external", "in_app_browser"],
	...["apps", "plugins", "hooks", "tool_suggest", "multi_agent", "multi_agent_v2", "goals", "sleep_tool", "image_generation"],
];
type Request = (method: string, params?: Json) => Promise<Json>;

function connect(app: string, onNotify: (method: string, params: Json) => void) {
	const waiting = new Map<number, { resolve: (r: Json) => void; reject: (e: Error) => void }>();
	let n = 0;
	const proc = runJson(app, ["app-server"], [], (m) => {
		if (typeof m.method === "string") {
			// With an id it's a request from Codex, such as an approval. Nothing here needs one.
			if (m.id !== undefined) proc.send({ id: m.id, error: { code: -32601, message: "Not supported" } });
			else onNotify(m.method, (m.params ?? {}) as Json);
			return;
		}
		const w = waiting.get(m.id as number);
		waiting.delete(m.id as number);
		if (m.error) w?.reject(new Error((m.error as { message?: string }).message ?? "Codex error"));
		else w?.resolve((m.result ?? {}) as Json);
	});
	void proc.done.then(({ stderr }) => waiting.forEach((w) => w.reject(new Error(stderr || "Codex stopped"))));
	const request: Request = (method, params = {}) =>
		new Promise((resolve, reject) => {
			waiting.set(++n, { resolve, reject });
			proc.send({ method, id: n, params });
		});
	const hello = async () => {
		const r = await request("initialize", { clientInfo: { name: "veritas_howler", title: "Veritas Howler", version: "0.5.0" } });
		proc.send({ method: "initialized", params: {} });
		return r;
	};
	const close = () => {
		proc.end();
		window.setTimeout(proc.kill, 2000);
	};
	return { proc, request, hello, close };
}

function readModels(raw: unknown): EngineModel[] {
	type Raw = { id: string; displayName?: string; description?: string; hidden?: boolean; isDefault?: boolean; supportedReasoningEfforts?: Array<{ reasoningEffort: string }> };
	return (Array.isArray(raw) ? (raw as Raw[]) : [])
		.filter((m) => !m.hidden)
		.map((m) => ({
			id: m.id,
			label: m.displayName || m.id,
			desc: m.description ?? "",
			// Codex also has levels that start helper agents or run for a long time; a passage needs neither.
			efforts: EFFORTS.filter((e) => m.supportedReasoningEfforts?.some((s) => s.reasoningEffort === e)),
			isDefault: !!m.isDefault,
		}));
}

function readUsage(raw: unknown): UsageWindow[] {
	type Window = { usedPercent: number; windowDurationMins: number | null; resetsAt: number | null };
	const limits = (raw ?? {}) as { primary?: Window | null; secondary?: Window | null };
	return [limits.primary, limits.secondary].flatMap((w) =>
		w
			? [
					{
						kind: w.windowDurationMins === 300 ? "session" : w.windowDurationMins === 10080 ? "week" : "other",
						minutes: w.windowDurationMins ?? undefined,
						percent: w.usedPercent,
						resetsAt: w.resetsAt ? w.resetsAt * 1000 : null,
					},
				]
			: [],
	);
}

/** Switches off the user's own MCP servers for a check, which only needs the web. */
async function withoutServers(request: Request): Promise<Json> {
	const off: Json = {};
	try {
		const { config } = (await request("config/read", { includeLayers: false })) as { config?: { mcp_servers?: Json } };
		for (const name of Object.keys(config?.mcp_servers ?? {})) if (/^[\w-]+$/.test(name)) off[`mcp_servers.${name}.enabled`] = false;
	} catch {
		// A Codex without this call: the servers start and go unused.
	}
	return off;
}

function toStep(item: Json, state: Step["state"]): Step | null {
	if (item.type !== "webSearch") return null;
	const id = String(item.id);
	const action = item.action as { type?: string; query?: string; queries?: string[]; url?: string; pattern?: string } | null;
	if (action?.type === "openPage") return { id, kind: "open", url: action.url, state };
	if (action?.type === "findInPage") return { id, kind: "find", text: action.pattern ?? "", url: action.url, state };
	const text = action?.query || action?.queries?.[0] || (typeof item.query === "string" ? item.query : "");
	const results = Array.isArray(item.results) ? item.results.length : 0;
	return { id, kind: "search", text, state, detail: results && state === "done" ? t().stepResults(results) : "" };
}

export const codex: Harness = {
	id: "codex",
	name: "Codex",
	bin: "codex",
	installURL: "https://learn.chatgpt.com/docs/codex-cli",
	installCommand: (windows) => (windows ? 'powershell -ExecutionPolicy ByPass -c "irm https://chatgpt.com/codex/install.ps1 | iex"' : "curl -fsSL https://chatgpt.com/codex/install.sh | sh"),
	signInCommand: "codex login",
	signIn: (path) => runToEnd(path, ["login"], 5 * 60_000),

	async probe(app) {
		const { request, hello, close } = connect(app, () => undefined);
		try {
			const { userAgent } = (await hello()) as { userAgent?: string };
			const version = userAgent?.match(/\/(\d[\w.-]*)/)?.[1] ?? "";
			const { account } = (await request("account/read")) as { account?: { type: string; planType?: string } | null };
			if (!account) return { status: "signed-out", version, plan: "", models: [], usage: [] };
			const chatgpt = account.type === "chatgpt";
			const noLimits: Json = {};
			const limitsRequest = chatgpt ? request("account/rateLimits/read").catch(() => noLimits) : noLimits;
			const [models, limits] = await Promise.all([request("model/list", { limit: 50 }), limitsRequest]);
			const planType = account.planType ?? "";
			return {
				status: "ready",
				version,
				plan: chatgpt ? `ChatGPT ${planType.charAt(0).toUpperCase()}${planType.slice(1)}`.trim() : "API key",
				models: readModels(models.data),
				usage: readUsage(limits.rateLimits),
			};
		} finally {
			close();
		}
	},

	async review(req: HarnessRequest): Promise<ReviewResult> {
		const { system, user } = buildAgentPrompts(req.input, req.sources, "");
		const { progress } = req;
		let reply = "";
		let failure = "";
		let finish!: () => void;
		const finished = new Promise<void>((resolve) => (finish = resolve));

		const onNotify = (method: string, params: Json) => {
			if (method === "item/started" || method === "item/completed") {
				const item = (params.item ?? {}) as Json;
				const done = method === "item/completed";
				const step = toStep(item, done ? "done" : "active");
				// Codex only says what a search was for once it completes; don't show an empty line until then.
				if (step && (step.text || step.url)) progress.step(step);
				if (item.type !== "agentMessage") return;
				const final = item.phase === "final_answer";
				if (!done) {
					if (final) progress.step({ id: "write", kind: "write", state: "active" });
					return;
				}
				const text = typeof item.text === "string" ? item.text : "";
				if (final || text.trim().startsWith("{")) reply = text;
				else if (claimLines(text).length) progress.claims(claimLines(text));
			} else if (method === "account/rateLimits/updated") {
				const usage = readUsage(params.rateLimits);
				if (usage.length) progress.usage(usage);
			} else if (method === "error" && !params.willRetry) {
				failure = (params.error as { message?: string } | undefined)?.message ?? "";
			} else if (method === "turn/completed") {
				const turn = params.turn as { status?: string; error?: { message?: string } | null };
				if (turn.status !== "completed") failure = turn.error?.message || failure || String(turn.status);
				finish();
			}
		};

		const { proc, request, hello, close } = connect(req.path, onNotify);
		const stop = () => {
			proc.kill();
			finish();
		};
		req.signal.addEventListener("abort", stop, { once: true });
		void proc.done.then(finish);
		try {
			await hello();
			const { thread } = (await request("thread/start", {
				ephemeral: true,
				approvalPolicy: "never",
				sandbox: "read-only",
				model: req.model,
				baseInstructions: system,
				config: {
					web_search: req.sources ? "live" : "disabled",
					project_doc_max_bytes: 0,
					...Object.fromEntries(UNNEEDED.map((f) => [`features.${f}`, false])),
					...(await withoutServers(request)),
				},
			})) as { thread: { id: string } };
			const input = [{ type: "text", text: user, text_elements: [] }];
			await request("turn/start", { threadId: thread.id, input, effort: req.effort, outputSchema: RESULT_SCHEMA });
			await finished;
			if (req.signal.aborted) throw new Error();
			if (failure) throw new Error(failure);
			if (!reply) throw new Error((await proc.done).stderr);
		} catch (e) {
			throw new ReviewError(req.signal.aborted ? t().cancelled : t().appError("Codex", readable(e)));
		} finally {
			req.signal.removeEventListener("abort", stop);
			close();
		}
		const result = extractResult(reply, passageOf(req.input));
		if (!result) throw new ReviewError(t().unparsable);
		return result;
	},
};

/** Codex sometimes passes on the service's raw JSON error; show just its message. */
function readable(e: unknown): string {
	const text = e instanceof Error ? e.message : String(e);
	try {
		return (JSON.parse(text) as { error?: { message?: string } }).error?.message ?? text;
	} catch {
		return text;
	}
}
