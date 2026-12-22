// Finding and running command-line apps from Obsidian's desktop app. Nothing here loads on
// mobile: Node's modules are only required when a function runs.

import { Platform } from "obsidian";

type NodeRequire = (id: string) => unknown;
const nodeWindow = () => window as unknown as { require?: NodeRequire; process: { env: Record<string, string | undefined> } };
const node = <T>(id: string): T => nodeWindow().require!(id) as T;
const cp = () => node<typeof import("child_process")>("child_process");
const fs = () => node<typeof import("fs")>("fs");
const os = () => node<typeof import("os")>("os");
const path = () => node<typeof import("path")>("path");
const environment = () => nodeWindow().process.env;

export const canRunApps = () => Platform.isDesktopApp && typeof nodeWindow().require === "function";

/** Folders where installers put these apps but which a desktop app's PATH often lacks. */
function extraFolders(): string[] {
	const home = os().homedir();
	const env = environment();
	const { join } = path();
	if (Platform.isWin) {
		return [join(home, ".local", "bin"), env.APPDATA ? join(env.APPDATA, "npm") : "", join(home, ".bun", "bin"), join(home, "scoop", "shims")];
	}
	const folders = [".local/bin", ".claude/local", ".npm-global/bin", ".bun/bin", ".volta/bin"].map((f) => join(home, f));
	folders.push("/opt/homebrew/bin", "/usr/local/bin", "/usr/bin");
	try {
		const nvm = join(home, ".nvm", "versions", "node");
		for (const v of fs().readdirSync(nvm).reverse()) folders.push(join(nvm, v, "bin"));
	} catch {
		// No nvm.
	}
	return folders;
}

const isFile = (p: string) => {
	try {
		return fs().statSync(p).isFile();
	} catch {
		return false;
	}
};

/** Full path of an app, or "" when it isn't installed. A `custom` path from the settings wins. */
export async function findApp(bin: string, custom: string): Promise<string> {
	if (custom) return isFile(custom) ? custom : "";
	const { join, delimiter } = path();
	const names = Platform.isWin ? [`${bin}.exe`, `${bin}.cmd`] : [bin];
	const onPath = (environment().PATH ?? environment().Path ?? "").split(delimiter);
	for (const folder of [...onPath, ...extraFolders()]) {
		for (const name of names) if (folder && isFile(join(folder, name))) return join(folder, name);
	}
	return Platform.isWin ? "" : askLoginShell(bin);
}

/** macOS and Linux: the user's login shell knows PATH entries that a desktop app doesn't. */
function askLoginShell(bin: string): Promise<string> {
	return new Promise((resolve) => {
		cp().execFile(environment().SHELL || "/bin/sh", ["-lc", `command -v ${bin}`], { timeout: 5000 }, (_e, stdout) => {
			const found = String(stdout ?? "").trim().split("\n").pop() ?? "";
			resolve(isFile(found) ? found : "");
		});
	});
}

export interface JsonProcess {
	send: (message: unknown) => void;
	/** Closes stdin, which ends both apps cleanly. */
	end: () => void;
	kill: () => void;
	/** Resolves when the app has exited. */
	done: Promise<{ code: number | null; stderr: string }>;
}

/**
 * Runs an app that talks one JSON object per line. `args` must be plain words (on Windows an
 * npm-installed app goes through cmd.exe); everything else, such as prompts, goes over stdin.
 * It runs in an empty folder of its own, not in the vault.
 */
export function runJson(app: string, args: string[], dropEnv: string[], onMessage: (message: Record<string, unknown>) => void): JsonProcess {
	for (const a of args) if (!/^[\w.,:@/[\]=-]*$/.test(a)) throw new Error(`Unsafe argument: ${a}`);
	const { join, dirname, delimiter } = path();
	const cwd = join(os().tmpdir(), "veritas-howler");
	fs().mkdirSync(cwd, { recursive: true });

	const env = { ...environment() };
	for (const name of dropEnv) delete env[name];
	// npm-installed apps are scripts that need `node`, which a desktop app's short PATH on macOS leaves out.
	if (!Platform.isWin) env.PATH = [dirname(app), env.PATH, ...extraFolders()].filter(Boolean).join(delimiter);

	const viaCmd = Platform.isWin && /\.(cmd|bat)$/i.test(app);
	const child = viaCmd
		? cp().spawn(env.ComSpec || "cmd.exe", ["/d", "/s", "/c", `""${app}" ${args.map((a) => `"${a}"`).join(" ")}"`], {
				cwd,
				env,
				windowsHide: true,
				windowsVerbatimArguments: true,
			})
		: cp().spawn(app, args, { cwd, env, windowsHide: true });

	let exited = false;
	let buffer = "";
	let stderr = "";
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk: string) => {
		buffer += chunk;
		for (let i = buffer.indexOf("\n"); i >= 0; i = buffer.indexOf("\n")) {
			const line = buffer.slice(0, i).trim();
			buffer = buffer.slice(i + 1);
			if (!line.startsWith("{")) continue;
			let message: Record<string, unknown>;
			try {
				message = JSON.parse(line) as Record<string, unknown>;
			} catch {
				continue;
			}
			onMessage(message);
		}
	});
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk: string) => (stderr = (stderr + chunk).slice(-2000)));
	// Writing to an app that has just exited is not worth an uncaught error; `done` reports it.
	child.stdin.on("error", () => undefined);

	return {
		send: (message) => void child.stdin.write(JSON.stringify(message) + "\n"),
		end: () => void child.stdin.end(),
		kill: () => {
			if (exited) return;
			// cmd.exe and npm's launcher start the real app as a child, so end the whole tree.
			if (Platform.isWin && child.pid) cp().execFile("taskkill", ["/pid", String(child.pid), "/t", "/f"], () => undefined);
			else child.kill();
		},
		done: new Promise((resolve) => {
			child.on("error", (e) => {
				exited = true;
				resolve({ code: -1, stderr: e.message });
			});
			child.on("close", (code) => {
				exited = true;
				resolve({ code, stderr: stderr.trim() });
			});
		}),
	};
}

/** Runs an app to its end; true when it succeeded. Ended after `ms`. */
export async function runToEnd(app: string, args: string[], ms: number): Promise<boolean> {
	const proc = runJson(app, args, [], () => undefined);
	const timer = window.setTimeout(proc.kill, ms);
	const { code } = await proc.done;
	window.clearTimeout(timer);
	return code === 0;
}

export const onWindows = () => Platform.isWin;

/** Rejects when `ms` pass first. */
export function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
	return new Promise((resolve, reject) => {
		const timer = window.setTimeout(() => reject(new Error(message)), ms);
		void promise.then(resolve, reject).finally(() => window.clearTimeout(timer));
	});
}
