import { claudeCode } from "./claude-code";
import { codex } from "./codex";
import { canRunApps, findApp, withTimeout } from "./process";
import type { Harness, HarnessId, HarnessInfo, UsageWindow } from "./types";

export const HARNESSES: Harness[] = [codex, claudeCode];
export const harness = (id: HarnessId) => HARNESSES.find((h) => h.id === id)!;

/** What's installed and signed in on this computer, kept in memory and refreshed on demand. */
export class HarnessRegistry {
	private info = new Map<HarnessId, HarnessInfo>();
	private listeners = new Set<() => void>();
	private running: Promise<void> | null = null;

	constructor(private customPath: (id: HarnessId) => string) {}

	get(id: HarnessId): HarnessInfo {
		return this.info.get(id) ?? this.blank(id, canRunApps() ? "unknown" : "missing");
	}

	all(): HarnessInfo[] {
		return HARNESSES.map((h) => this.get(h.id));
	}

	onChange(fn: () => void): () => void {
		this.listeners.add(fn);
		return () => this.listeners.delete(fn);
	}

	setUsage(id: HarnessId, usage: UsageWindow[]) {
		this.set({ ...this.get(id), usage, usageAt: Date.now() });
	}

	/** Looks again. Calls made while it's looking share the same run. */
	refresh(): Promise<void> {
		if (!canRunApps()) return Promise.resolve();
		this.running ??= Promise.all(HARNESSES.map((h) => this.probe(h)))
			.then(() => undefined)
			.finally(() => (this.running = null));
		return this.running;
	}

	/** Refreshes unless that happened in the last few minutes. */
	refreshIfStale(): Promise<void> {
		const fresh = HARNESSES.every((h) => Date.now() - this.get(h.id).usageAt < 3 * 60_000);
		return fresh ? Promise.resolve() : this.refresh();
	}

	private async probe(h: Harness) {
		const before = this.get(h.id);
		// Keep showing what we know while looking again.
		if (before.status !== "ready") this.set({ ...before, status: "checking" });
		let path = "";
		try {
			path = await findApp(h.bin, this.customPath(h.id));
			const found = path ? await withTimeout(h.probe(path), 20_000, `${h.name} didn't answer in time`) : {};
			this.set({ ...this.blank(h.id, "missing"), ...found, path, usageAt: Date.now() });
		} catch (e) {
			this.set({ ...before, path, status: "error", usageAt: Date.now(), error: e instanceof Error ? e.message : String(e) });
		}
	}

	private blank(id: HarnessId, status: HarnessInfo["status"]): HarnessInfo {
		return { id, status, path: "", version: "", plan: "", models: [], usage: [], usageAt: 0 };
	}

	private set(info: HarnessInfo) {
		this.info.set(info.id, info);
		for (const fn of this.listeners) fn();
	}
}
