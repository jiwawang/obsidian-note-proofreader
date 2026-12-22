// Claude Code, run as the user's own unmodified `claude` app in its print mode. The plugin never
// reads, stores or sends the Claude sign-in: Claude Code does its own authentication, and the
// models, plan and usage shown are what Claude Code itself reports.

import { t } from "../i18n";
import { buildAgentPrompts, claimLines, normalizeResult, passageOf, RESULT_SCHEMA, ReviewError, ReviewResult } from "../prompt";
import { callTool, READ_SOURCE_TOOL } from "../tools";
import { JsonProcess, runJson, runToEnd } from "./process";
import type { EngineModel, Harness, HarnessRequest, UsageWindow } from "./types";
import { EFFORTS } from "./types";

type Json = Record<string, unknown>;

/**
 * Left out of Claude Code's environment: API credentials, so a check runs on the plan that is
 * signed in rather than quietly billing a key; and what a Claude session that started Obsidian
 * may have left behind.
 */
const DROP_ENV = [
	"ANTHROPIC_API_KEY",
	"ANTHROPIC_AUTH_TOKEN",
	"CLAUDECODE",
	"CLAUDE_CODE_ENTRYPOINT",
	"CLAUDE_CODE_SESSION_ID",
	"CLAUDE_CODE_SSE_PORT",
	"CLAUDE_CODE_CHILD_SESSION",
];

/** No user hooks, skills or MCP servers, no permission prompts, nothing saved to disk. */
const BASE_ARGS = [
	...["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"],
	...["--setting-sources", "", "--strict-mcp-config", "--disable-slash-commands"],
	...["--no-session-persistence", "--permission-prompts", "none"],
];

const SERVER = "veritas";
const READ_TOOL = `mcp__${SERVER}__${READ_SOURCE_TOOL.name}`;

function startSession(app: string, args: string[], onMessage: (m: Json, send: (o: unknown) => void) => void) {
	const waiting = new Map<string, (r: Json) => void>();
	let n = 0;
	const proc: JsonProcess = runJson(app, [...BASE_ARGS, ...args], DROP_ENV, (m) => {
		if (m.type !== "control_response") return onMessage(m, proc.send);
		const r = m.response as { request_id: string; response?: Json };
		waiting.get(r.request_id)?.(r.response ?? {});
		waiting.delete(r.request_id);
	});
	/** Resolves with {} when Claude Code can't answer or exits first. */
	const request = (body: Json) =>
		new Promise<Json>((resolve) => {
			const id = `np-${++n}`;
			waiting.set(id, resolve);
			proc.send({ type: "control_request", request_id: id, request: body });
			void proc.done.then(() => resolve({}));
		});
	const close = () => {
		proc.end();
		window.setTimeout(proc.kill, 2000);
	};
	return { proc, request, close };
}

function readModels(raw: unknown): EngineModel[] {
	type Raw = { value?: string; displayName?: string; description?: string; supportedEffortLevels?: string[] };
	const list = Array.isArray(raw) ? (raw as Raw[]) : [];
	return (
		list
			// "default" repeats one of the models below it.
			.filter((m) => m.value && m.value !== "default")
			.map((m) => ({
				id: m.value!,
				label: m.displayName || m.value!,
				desc: m.description ?? "",
				efforts: EFFORTS.filter((e) => m.supportedEffortLevels?.includes(e)),
				isDefault: m.value === "sonnet",
			}))
	);
}

function readUsage(r: Json): UsageWindow[] {
	type Limit = { kind?: string; percent?: number; percent_precise?: number; resets_at?: string; scope?: { model?: { display_name?: string } } | null };
	const limits = (r.rate_limits as { limits?: Limit[] } | null | undefined)?.limits ?? [];
	return limits.map((l) => ({
		kind: l.kind === "session" ? "session" : l.scope?.model ? "model" : l.kind === "weekly_all" ? "week" : "other",
		name: l.scope?.model?.display_name,
		percent: l.percent_precise ?? l.percent ?? 0,
		resetsAt: l.resets_at ? Date.parse(l.resets_at) : null,
	}));
}

export const claudeCode: Harness = {
	id: "claude-code",
	name: "Claude Code",
	bin: "claude",
	installURL: "https://code.claude.com/docs/en/setup",
	installCommand: (windows) => (windows ? "irm https://claude.ai/install.ps1 | iex" : "curl -fsSL https://claude.ai/install.sh | bash"),
	signInCommand: "claude auth login",
	signIn: (app) => runToEnd(app, ["auth", "login"], 5 * 60_000),

	async probe(app) {
		const { proc, request, close } = startSession(app, ["--tools", ""], () => undefined);
		try {
			const init = await request({ subtype: "initialize" });
			if (!init.models) throw new Error((await proc.done).stderr || "Claude Code didn't answer");
			const account = init.account as { subscriptionType?: string; apiProvider?: string } | undefined;
			// Amazon Bedrock, Google Cloud and the like sign in outside Claude Code.
			const cloud = !!account?.apiProvider && account.apiProvider !== "firstParty";
			return {
				status: account?.subscriptionType || cloud ? "ready" : "signed-out",
				version: typeof init.claude_code_version === "string" ? init.claude_code_version : "",
				plan: account?.subscriptionType ?? "",
				models: readModels(init.models),
				usage: account?.subscriptionType ? readUsage(await request({ subtype: "get_usage" })) : [],
			};
		} finally {
			close();
		}
	},

	async review(req: HarnessRequest): Promise<ReviewResult> {
		const { system, user } = buildAgentPrompts(req.input, req.sources, READ_TOOL);
		const { progress } = req;
		const searches = new Map<string, string>();
		let outcome: { is_error?: boolean; subtype?: string; structured_output?: unknown; result?: string } | null = null;
		let finish!: () => void;
		const finished = new Promise<void>((resolve) => (finish = resolve));

		const onMessage = (m: Json, send: (o: unknown) => void) => {
			if (m.type === "control_request") return void answer(m as { request_id: string; request: Json }, req, send);
			if (m.type === "result") {
				outcome = m;
				return finish();
			}
			if (m.type !== "assistant" && m.type !== "user") return;
			const content = (m.message as { content: Json[] | string }).content;
			for (const block of typeof content === "string" ? [] : content) {
				if (block.type === "text") {
					const claims = claimLines(String(block.text));
					if (claims.length) progress.claims(claims);
				} else if (block.type === "tool_use" && block.name === "WebSearch") {
					const id = String(block.id);
					searches.set(id, (block.input as { query?: string }).query ?? "");
					progress.step({ id, kind: "search", text: searches.get(id), state: "active" });
				} else if (block.type === "tool_use" && block.name === "StructuredOutput") {
					progress.step({ id: "write", kind: "write", state: "active" });
				} else if (block.type === "tool_result" && searches.has(String(block.tool_use_id))) {
					const id = String(block.tool_use_id);
					const { results = [] } = (m.tool_use_result ?? {}) as { results?: Array<{ content?: unknown[] } | string> };
					const count = (Array.isArray(results) ? results : []).reduce((n, r) => n + (typeof r === "object" ? (r.content?.length ?? 0) : 0), 0);
					progress.step({ id, kind: "search", text: searches.get(id), state: block.is_error ? "failed" : "done", detail: count ? t().stepResults(count) : "" });
				}
			}
		};

		const args = req.sources ? ["--tools", "WebSearch", "--allowedTools", `WebSearch,${READ_TOOL}`] : ["--tools", ""];
		if (req.effort) args.push("--effort", req.effort);
		const { proc, request, close } = startSession(req.path, [...args, "--model", req.model], onMessage);
		const stop = () => {
			proc.kill();
			finish();
		};
		req.signal.addEventListener("abort", stop, { once: true });
		void proc.done.then(finish);
		try {
			void request({ subtype: "initialize", sdkMcpServers: req.sources ? [SERVER] : [], systemPrompt: system, jsonSchema: RESULT_SCHEMA });
			proc.send({ type: "user", message: { role: "user", content: user }, parent_tool_use_id: null, session_id: "" });
			await finished;
			if (req.signal.aborted) throw new ReviewError(t().cancelled);
			const r = outcome as { is_error?: boolean; subtype?: string; structured_output?: unknown; result?: string } | null;
			if (!r) throw new ReviewError(t().appError("Claude Code", (await proc.done).stderr));
			if (r.is_error || r.subtype !== "success") throw new ReviewError(t().appError("Claude Code", r.result || r.subtype || ""));
			const result = normalizeResult(r.structured_output, passageOf(req.input));
			if (!result) throw new ReviewError(t().claudeIncomplete);
			void request({ subtype: "get_usage" }).then((u) => {
				const usage = readUsage(u);
				if (usage.length) progress.usage(usage);
			});
			return result;
		} finally {
			req.signal.removeEventListener("abort", stop);
			// Leave a moment for the usage reply; closing stdin lets Claude Code finish it first.
			window.setTimeout(close, 1500);
		}
	},
};

/** Claude Code asking the plugin for something: here, only calls to the plugin's own source reader. */
async function answer(m: { request_id: string; request: Json }, req: HarnessRequest, send: (o: unknown) => void) {
	if (m.request.subtype !== "mcp_message") {
		send({ type: "control_response", response: { subtype: "error", request_id: m.request_id, error: "Not supported" } });
		return;
	}
	const rpc = m.request.message as { id?: number | string; method: string; params?: { protocolVersion?: string; name?: string; arguments?: Json } };
	let result: Json = {};
	if (rpc.method === "initialize") {
		result = { protocolVersion: rpc.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: SERVER, version: "1" } };
	} else if (rpc.method === "tools/list") {
		const { name, description, parameters } = READ_SOURCE_TOOL;
		result = { tools: [{ name, description, inputSchema: parameters }] };
	} else if (rpc.method === "tools/call") {
		const { text, failed } = await callTool(rpc.params?.name ?? "", rpc.params?.arguments ?? {}, req.progress);
		result = { content: [{ type: "text", text }], isError: failed };
	}
	const response = { mcp_response: { jsonrpc: "2.0", id: rpc.id ?? 0, result } };
	send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response } });
}
