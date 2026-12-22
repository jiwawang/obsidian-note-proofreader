// The model list of the API provider chosen in the settings, for the settings tab and the picker.

import type { App } from "obsidian";
import { listClaudeModels } from "./claude";
import { t } from "./i18n";
import { listModels } from "./openai";
import { keySecretOf, OPENAI_PRESETS, presetOf, ProofreaderSettings } from "./settings";

export interface ModelEntry {
	id: string;
	label: string;
}

export interface Catalog {
	/** Ties the list to the provider, endpoint and key it was fetched with. */
	sig: string;
	status: "loading" | "ok" | "error";
	models: ModelEntry[];
	error?: string;
}

/** Shown before there is a key to ask the provider with. */
export function recommendedModels(s: ProofreaderSettings): ModelEntry[] {
	if (s.provider === "anthropic") {
		return [
			{ id: "claude-opus-5-5", label: "Claude Opus 5.5" },
			{ id: "claude-sonnet-5-5", label: "Claude Sonnet 5.5" },
			{ id: "claude-haiku-5-5", label: "Claude Haiku 5.5" },
		];
	}
	const { model } = OPENAI_PRESETS[presetOf(s)];
	return model ? [{ id: model, label: model }] : [];
}

export class ModelCatalog {
	private current: Catalog | null = null;
	private listeners = new Set<() => void>();

	constructor(
		private app: App,
		private settings: () => ProofreaderSettings,
	) {}

	onChange(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	/** The list, fetched if missing or stale. Null when there's nothing to ask yet (no endpoint or key). */
	load(force = false): Catalog | null {
		const s = this.settings();
		const claude = s.provider === "anthropic";
		const base = claude ? s.baseURL.trim() : s.openaiBaseURL;
		const secret = keySecretOf(s);
		const key = secret ? (this.app.secretStorage.getSecret(secret) ?? "") : "";
		// OpenRouter lists its models publicly; everyone else wants a key.
		const needsKey = claude || presetOf(s) !== "openrouter";
		if ((!claude && !base) || (needsKey && !key)) return (this.current = null);
		const sig = [s.provider, base, key].join("\n");
		if (!force && this.current?.sig === sig) return this.current;
		const catalog: Catalog = { sig, status: "loading", models: [] };
		this.current = catalog;
		const request: Promise<ModelEntry[]> = claude ? listClaudeModels(key, base) : listModels(base, key).then((ids) => ids.map((id) => ({ id, label: id })));
		const settle = (result: Omit<Catalog, "sig">) => {
			if (this.current !== catalog) return;
			this.current = { sig, ...result };
			for (const fn of this.listeners) fn();
		};
		request.then(
			(models) => settle(models.length ? { status: "ok", models } : { status: "error", models, error: t().noResult }),
			(e: unknown) => settle({ status: "error", models: [], error: e instanceof Error ? e.message : String(e) }),
		);
		return catalog;
	}
}
