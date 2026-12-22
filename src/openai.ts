import { requestUrl } from "obsidian";
import { buildChatBody, chatURL, ChatBody, describeHttpError, modelsURL, parseModelList, readChatReply, rejectsResponseFormat, withoutResponseFormat } from "./chat";
import type { Progress } from "./engines/types";
import { t } from "./i18n";
import { buildAgentPrompts, claimLines, PROMPT_LAYOUT, ReviewError, ReviewInput, ReviewResult } from "./prompt";
import type { ProofreaderSettings } from "./settings";
import { callTool, READ_SOURCE_TOOL, SEARCH_TOOL } from "./tools";

/**
 * Same job as reviewPassage, over any OpenAI-compatible chat/completions endpoint
 * (DeepSeek, Gemini, OpenRouter, ...). Goes through Obsidian's requestUrl, which
 * isn't subject to the renderer's CORS rules, so no provider-side CORS is needed.
 */
export async function reviewPassageOpenAI(
	settings: ProofreaderSettings,
	apiKey: string,
	input: ReviewInput,
	signal: AbortSignal,
): Promise<ReviewResult> {
	const url = chatURL(settings.openaiBaseURL);
	const body = buildChatBody(settings.openaiModel, input, PROMPT_LAYOUT);

	let res = await post(url, apiKey, body);
	// Some endpoints reject response_format; the prompt already asks for JSON, so retry without it.
	if (rejectsResponseFormat(res.status, res.text)) res = await post(url, apiKey, withoutResponseFormat(body));
	if (signal.aborted) throw new ReviewError(t().cancelled);
	return readChatReply(res.status, res.text, input);
}

interface ToolCall {
	id: string;
	function: { name: string; arguments: string };
}
interface AssistantMessage {
	role: "assistant";
	content?: string | null;
	tool_calls?: ToolCall[];
}

const TOOLS = [SEARCH_TOOL, READ_SOURCE_TOOL].map(({ name, description, parameters }) => ({ type: "function", function: { name, description, parameters } }));

/** More rounds than a passage should ever need; stops a model that keeps searching. */
const MAX_ROUNDS = 16;

/**
 * Checks the passage against sources: the model searches reference libraries and opens pages
 * with the plugin's tools until it has its answer.
 */
export async function reviewWithSources(settings: ProofreaderSettings, apiKey: string, input: ReviewInput, progress: Progress, signal: AbortSignal): Promise<ReviewResult> {
	const url = chatURL(settings.openaiBaseURL);
	const { system, user } = buildAgentPrompts(input, true, READ_SOURCE_TOOL.name, true);
	const messages: unknown[] = [
		{ role: "system", content: system },
		{ role: "user", content: user },
	];
	for (let round = 1; ; round++) {
		// On the last round there is nothing left but to answer with what it has.
		const last = round === MAX_ROUNDS;
		const res = await post(url, apiKey, { model: settings.openaiModel, messages, temperature: 0.2, tools: TOOLS, tool_choice: last ? "none" : "auto" });
		if (signal.aborted) throw new ReviewError(t().cancelled);
		if (res.status === 400 && /tool|function/i.test(res.text)) throw new ReviewError(t().noTools(settings.openaiModel));
		if (res.status >= 400) throw new ReviewError(describeHttpError(res.status, res.text));
		let message: AssistantMessage | undefined;
		try {
			message = (JSON.parse(res.text) as { choices?: Array<{ message?: AssistantMessage }> }).choices?.[0]?.message;
		} catch {
			throw new ReviewError(t().notJson);
		}
		const claims = claimLines(message?.content ?? "");
		if (claims.length) progress.claims(claims);
		if (!message?.tool_calls?.length) {
			// Some models stop after listing the claims; tell them to go on.
			if (claims.length && !message?.content?.includes("{") && !last) {
				messages.push(message, { role: "user", content: "Go on: search, open the sources, then give the final answer." });
				continue;
			}
			progress.step({ id: "write", kind: "write", state: "active" });
			return readChatReply(res.status, res.text, input);
		}
		// Sent back exactly as received: some providers attach data to it that they need to see again.
		messages.push(message);
		const replies = await Promise.all(
			message.tool_calls.map(async (call) => {
				let args: Record<string, unknown> = {};
				try {
					args = JSON.parse(call.function.arguments) as Record<string, unknown>;
				} catch {
					// Reported to the model below as a missing argument.
				}
				return { role: "tool", tool_call_id: call.id, content: (await callTool(call.function.name, args, progress)).text };
			}),
		);
		messages.push(...replies);
		if (signal.aborted) throw new ReviewError(t().cancelled);
	}
}

async function post(url: string, apiKey: string, body: ChatBody | Record<string, unknown>) {
	try {
		return await requestUrl({
			url,
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${apiKey}`,
				// OpenRouter likes to know who's calling; harmless elsewhere.
				"HTTP-Referer": "https://github.com/jiwawang/obsidian-note-proofreader",
				"X-Title": "Veritas Howler",
			},
			body: JSON.stringify(body),
			throw: false,
		});
	} catch (e) {
		throw new ReviewError(t().cantConnect(e instanceof Error ? e.message : String(e)));
	}
}

/** The provider's model catalogue (GET {base}/models), chat models only. Throws ReviewError. */
export async function listModels(baseURL: string, apiKey: string): Promise<string[]> {
	let res;
	try {
		res = await requestUrl({ url: modelsURL(baseURL), method: "GET", headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {}, throw: false });
	} catch (e) {
		throw new ReviewError(t().cantConnect(e instanceof Error ? e.message : String(e)));
	}
	return parseModelList(res.status, res.text);
}
