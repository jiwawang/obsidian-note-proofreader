// What the rest of the plugin knows about an AI app installed on this computer.

import type { ReviewInput, ReviewResult } from "../prompt";

/** AI apps the plugin can run, using the sign-in they already have. */
export type HarnessId = "codex" | "claude-code";

/** What does the checking: an installed AI app, or an API key. */
export type EngineId = HarnessId | "api";

export type Effort = "low" | "medium" | "high" | "xhigh" | "max";
export const EFFORTS: Effort[] = ["low", "medium", "high", "xhigh", "max"];

export interface EngineModel {
	id: string;
	label: string;
	desc: string;
	efforts: Effort[];
	isDefault: boolean;
}

/** One usage limit of a subscription, e.g. the rolling five hours. */
export interface UsageWindow {
	kind: "session" | "week" | "model" | "other";
	/** The model a "model" limit applies to. */
	name?: string;
	/** 0–100. */
	percent: number;
	/** Epoch ms. */
	resetsAt: number | null;
	/** Window length in minutes, for "other". */
	minutes?: number;
}

export interface HarnessInfo {
	id: HarnessId;
	status: "unknown" | "checking" | "ready" | "signed-out" | "missing" | "error";
	path: string;
	version: string;
	plan: string;
	models: EngineModel[];
	usage: UsageWindow[];
	usageAt: number;
	error?: string;
}

/** One thing the agent did, as shown in the card's trail. */
export interface Step {
	id: string;
	kind: "search" | "open" | "find" | "confirm" | "write";
	text?: string;
	url?: string;
	state: "active" | "done" | "failed";
	/** e.g. how many results, or "PDF, 15 pages". */
	detail?: string;
}

/** Live progress from a running review. */
export interface Progress {
	/** The claims to check, copied from the passage, as soon as the model has listed them. */
	claims(texts: string[]): void;
	/** Adds a step, or updates the one with the same id. */
	step(step: Step): void;
	usage(windows: UsageWindow[]): void;
}

export interface HarnessRequest {
	path: string;
	model: string;
	/** Null when the model has no effort setting. */
	effort: Effort | null;
	/** Look claims up on the web, or rely on what the model knows. */
	sources: boolean;
	input: ReviewInput;
	signal: AbortSignal;
	progress: Progress;
}

export interface Harness {
	id: HarnessId;
	name: string;
	/** Executable name to look for. */
	bin: string;
	installURL: string;
	/** The maker's own install command for this system. Obsidian doesn't let plugins install software, so the user runs it. */
	installCommand(windows: boolean): string;
	/** What the user runs in a terminal to sign in. */
	signInCommand: string;
	/** Starts the app's own sign-in, which opens its maker's page in the browser. The plugin takes no part in it and sees nothing of it. */
	signIn(path: string): Promise<boolean>;
	/** Asks the app who is signed in, which models it offers and how much of the plan is used. Sends nothing to a model. */
	probe(path: string): Promise<Omit<HarnessInfo, "id" | "path" | "usageAt">>;
	review(req: HarnessRequest): Promise<ReviewResult>;
}

/** The closest effort the model supports; null when it has no such setting. */
export function fitEffort(effort: Effort, model: EngineModel | undefined): Effort | null {
	if (!model) return effort;
	if (!model.efforts.length) return null;
	if (model.efforts.includes(effort)) return effort;
	const distance = (e: Effort) => Math.abs(EFFORTS.indexOf(e) - EFFORTS.indexOf(effort));
	return model.efforts.reduce((best, e) => (distance(e) < distance(best) ? e : best));
}
