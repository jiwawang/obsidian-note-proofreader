import Anthropic from "@anthropic-ai/sdk";
import type { BetaMessage, BetaMessageParam, BetaTool, BetaToolResultBlockParam, MessageCreateParamsStreaming } from "@anthropic-ai/sdk/resources/beta/messages/messages";
import type { Progress } from "./engines/types";
import { buildAgentPrompts, claimLines, normalizeResult, passageOf, RESULT_SCHEMA, ReviewError, ReviewInput, ReviewResult } from "./prompt";
import { t } from "./i18n";
import type { ProofreaderSettings } from "./settings";
import { callTool, READ_SOURCE_TOOL } from "./tools";

// Models whose safety classifiers can decline benign requests; for these we opt
// into server-side fallbacks so a false positive doesn't fail the whole check.
const FALLBACK_MODELS = new Set(["claude-opus-5", "claude-opus-5-5", "claude-fable-5", "claude-fable-5-1"]);

/** More rounds than a passage should ever need; stops a model that keeps searching. */
const MAX_ROUNDS = 16;

/**
 * Checks the passage over the Claude API. With `sources`, Claude searches the web (Anthropic's
 * search tool, billed per search) and opens pages through the plugin's own reader.
 */
export async function reviewPassage(
	settings: ProofreaderSettings,
	apiKey: string,
	input: ReviewInput,
	sources: boolean,
	progress: Progress,
	signal: AbortSignal,
): Promise<ReviewResult> {
	const client = new Anthropic({
		apiKey,
		baseURL: settings.baseURL.trim() || undefined,
		// Obsidian runs in a browser context; the key stays on the user's own machine.
		dangerouslyAllowBrowser: true,
	});

	const model = settings.model.trim();
	const isHaiku = model.includes("haiku");
	const useFallbacks = settings.useFallbacks && FALLBACK_MODELS.has(model);
	const { system, user } = buildAgentPrompts(input, sources, READ_SOURCE_TOOL.name);
	const reader: BetaTool = {
		name: READ_SOURCE_TOOL.name,
		description: READ_SOURCE_TOOL.description,
		input_schema: READ_SOURCE_TOOL.parameters as BetaTool["input_schema"],
	};
	const messages: BetaMessageParam[] = [{ role: "user", content: user }];

	const params: MessageCreateParamsStreaming = {
		model,
		max_tokens: 64000,
		stream: true,
		system,
		messages,
		output_config: {
			format: { type: "json_schema", schema: RESULT_SCHEMA },
			...(isHaiku ? {} : { effort: settings.effort }),
		},
		...(sources ? { tools: [{ type: "web_search_20250305" as const, name: "web_search" as const, max_uses: 8 }, reader] } : {}),
		...(isHaiku ? {} : { thinking: { type: "adaptive" as const } }),
		...(useFallbacks ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" as const } : {}),
	};

	let message: BetaMessage;
	for (let round = 1; ; round++) {
		try {
			message = await client.beta.messages.stream(params, { signal }).finalMessage();
		} catch (e) {
			throw new ReviewError(describeApiError(e));
		}
		const results = await runTools(message, progress);
		if (signal.aborted) throw new ReviewError(t().cancelled);
		if (message.stop_reason !== "tool_use" && message.stop_reason !== "pause_turn") break;
		if (round === MAX_ROUNDS) throw new ReviewError(t().tooManyRounds);
		messages.push({ role: "assistant", content: message.content });
		if (results.length) messages.push({ role: "user", content: results });
	}

	if (message.stop_reason === "refusal") {
		const detail = message.stop_details?.explanation;
		throw new ReviewError(t().claudeRefused(detail ?? ""));
	}
	if (message.stop_reason === "max_tokens") {
		throw new ReviewError(t().tooLong);
	}

	// The result is the last text; anything before it is Claude talking between searches.
	const texts = message.content.filter((b) => b.type === "text").map((b) => b.text);
	let parsed: unknown;
	try {
		parsed = JSON.parse(texts.join(""));
	} catch {
		try {
			parsed = JSON.parse(texts[texts.length - 1] ?? "");
		} catch {
			throw new ReviewError(t().claudeUnparsable);
		}
	}
	const result = normalizeResult(parsed, passageOf(input));
	if (!result) throw new ReviewError(t().claudeIncomplete);
	return result;
}

/** Shows what Claude did in this round, and runs the source reader where it asked for it. */
async function runTools(message: BetaMessage, progress: Progress): Promise<BetaToolResultBlockParam[]> {
	const queries = new Map<string, string>();
	const results: Array<Promise<BetaToolResultBlockParam>> = [];
	for (const block of message.content) {
		if (block.type === "text") {
			const claims = claimLines(block.text);
			if (claims.length) progress.claims(claims);
		} else if (block.type === "server_tool_use" && block.name === "web_search") {
			queries.set(block.id, (block.input as { query?: string }).query ?? "");
		} else if (block.type === "web_search_tool_result") {
			const found = Array.isArray(block.content) ? block.content.length : 0;
			progress.step({ id: block.tool_use_id, kind: "search", text: queries.get(block.tool_use_id), state: found ? "done" : "failed", detail: found ? t().stepResults(found) : "" });
		} else if (block.type === "tool_use") {
			const run = callTool(block.name, block.input as Record<string, unknown>, progress);
			results.push(run.then(({ text, failed }) => ({ type: "tool_result", tool_use_id: block.id, content: text, is_error: failed })));
		}
	}
	return Promise.all(results);
}

/**
 * The Claude models this key can use, newest first, via the Models API (the SDK pages through
 * the list). Labels are the models' display names. Throws ReviewError.
 */
export async function listClaudeModels(apiKey: string, baseURL: string): Promise<Array<{ id: string; label: string }>> {
	const client = new Anthropic({ apiKey, baseURL: baseURL || undefined, dangerouslyAllowBrowser: true });
	const models: Array<{ id: string; label: string }> = [];
	try {
		for await (const m of client.models.list()) models.push({ id: m.id, label: m.display_name || m.id });
	} catch (e) {
		throw new ReviewError(describeApiError(e));
	}
	return models;
}

function describeApiError(e: unknown): string {
	if (e instanceof Anthropic.APIUserAbortError) return t().cancelled;
	if (e instanceof Anthropic.AuthenticationError) return t().claudeBadKey;
	if (e instanceof Anthropic.PermissionDeniedError) return t().claudeNoPermission;
	if (e instanceof Anthropic.NotFoundError) return t().claudeNoModel;
	if (e instanceof Anthropic.RateLimitError) return t().claudeRateLimited;
	if (e instanceof Anthropic.BadRequestError) return t().claudeBadRequest(apiMessage(e.error, e.message));
	if (e instanceof Anthropic.InternalServerError) return t().claudeDown;
	if (e instanceof Anthropic.APIConnectionError) return t().claudeCantConnect;
	if (e instanceof Anthropic.APIError) return t().apiError(apiMessage(e.error, e.message));
	return e instanceof Error ? e.message : String(e);
}

/** The human-readable message from an API error body, rather than the raw JSON. */
function apiMessage(error: unknown, fallback: string): string {
	const body = error as { error?: { message?: string } } | undefined;
	return body?.error?.message ?? fallback;
}
