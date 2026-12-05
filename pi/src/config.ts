// tattle.json: which directory holds the ledgers, which ledger is the default,
// and which sessions broker (get woken by) which ledgers.
//
//   {
//     "dir": "/abs/path/to/repo/.tmp/ledgers",
//     "default": "pr1089",
//     "brokers": { "pr1089-director": ["pr1089"] },
//     "wake": ["checkpoint", "blocked", "discovered", "released"],
//     "pollMs": 5000,
//     "rowStallMinutes": 120
//   }
//
// `rowStallMinutes`: on a ledger with acceptance rows, how long no row may close
// (while rows are open) before reads and wakes say `ROW-STALL`.
//
// The model never supplies a path. It names a ledger, the name is checked against
// LEDGER_NAME, and the file is always `<dir>/<name>.jsonl`.
import { readFileSync } from "node:fs";
import { isAbsolute, join, normalize } from "node:path";
import { EVENTS } from "./ledger.ts";
import { DEFAULT_ROW_STALL_MINUTES } from "./rows.ts";

export interface Config {
	dir: string;
	default?: string;
	brokers: Record<string, string[]>;
	wake: string[];
	pollMs: number;
	rowStallMinutes: number;
}

export const DEFAULT_WAKE = ["checkpoint", "blocked", "discovered", "released"];
export const DEFAULT_POLL_MS = 5000;
const MIN_POLL_MS = 250;

/** Ledger names: a plain file stem. No separators, no dot-dot, no leading dot. */
export const LEDGER_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/;

export type Loaded = { ok: true; config: Config } | { ok: false; missing: boolean; error: string };

export function parseConfig(text: string, source = "tattle.json"): Loaded {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (e) {
		return { ok: false, missing: false, error: `${source}: not JSON (${(e as Error).message})` };
	}
	const fail = (msg: string): Loaded => ({ ok: false, missing: false, error: `${source}: ${msg}` });
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return fail("expected an object");
	const r = raw as Record<string, unknown>;
	const known = new Set(["dir", "default", "brokers", "wake", "pollMs", "rowStallMinutes", "$comment"]);
	const unknown = Object.keys(r).filter((k) => !known.has(k));
	if (unknown.length) return fail(`unknown key(s) ${unknown.join(", ")}`);

	if (typeof r.dir !== "string" || !isAbsolute(r.dir)) return fail('"dir" must be an absolute path');
	const dir = normalize(r.dir).replace(/\/+$/, "") || "/";

	let def: string | undefined;
	if (r.default !== undefined) {
		if (typeof r.default !== "string" || !LEDGER_NAME.test(r.default)) return fail('"default" must be a ledger name');
		def = r.default;
	}

	const brokers: Record<string, string[]> = {};
	if (r.brokers !== undefined) {
		if (!r.brokers || typeof r.brokers !== "object" || Array.isArray(r.brokers)) {
			return fail('"brokers" must map session names to ledger names');
		}
		for (const [session, v] of Object.entries(r.brokers as Record<string, unknown>)) {
			const names = Array.isArray(v) ? v : [v];
			if (!names.every((n) => typeof n === "string" && LEDGER_NAME.test(n))) {
				return fail(`brokers.${session}: expected a ledger name or a list of them`);
			}
			brokers[session] = names as string[];
		}
	}

	let wake = DEFAULT_WAKE;
	if (r.wake !== undefined) {
		if (!Array.isArray(r.wake) || !r.wake.every((e) => typeof e === "string" && (EVENTS as readonly string[]).includes(e))) {
			return fail(`"wake" must be a list of events from: ${EVENTS.join(", ")}`);
		}
		wake = r.wake as string[];
	}

	let pollMs = DEFAULT_POLL_MS;
	if (r.pollMs !== undefined) {
		if (typeof r.pollMs !== "number" || !Number.isFinite(r.pollMs) || r.pollMs < MIN_POLL_MS) {
			return fail(`"pollMs" must be a number >= ${MIN_POLL_MS}`);
		}
		pollMs = Math.floor(r.pollMs);
	}

	let rowStallMinutes = DEFAULT_ROW_STALL_MINUTES;
	if (r.rowStallMinutes !== undefined) {
		if (typeof r.rowStallMinutes !== "number" || !Number.isInteger(r.rowStallMinutes) || r.rowStallMinutes < 1) {
			return fail('"rowStallMinutes" must be a whole number of minutes >= 1');
		}
		rowStallMinutes = r.rowStallMinutes;
	}

	return { ok: true, config: { dir, default: def, brokers, wake, pollMs, rowStallMinutes } };
}

export function loadConfig(path: string): Loaded {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code;
		if (code === "ENOENT") return { ok: false, missing: true, error: `no config at ${path}` };
		return { ok: false, missing: false, error: `${path}: ${(e as Error).message}` };
	}
	return parseConfig(text, path);
}

/**
 * The config a session or script works under. A host that owns the ledgers says where with
 * `TATTLE_HOME`: that directory is the ledger dir, and a `tattle.json` inside it (whose `dir`, if it
 * names one, must be the home itself) sets the rest. A home without one is complete on the
 * defaults. Without `TATTLE_HOME`, the agent's own tattle.json at `configPath`, as before.
 */
export function resolveConfig(configPath: string, env: Record<string, string | undefined>): Loaded {
	const home = env.TATTLE_HOME?.trim();
	if (!home) return loadConfig(configPath);
	if (!isAbsolute(home)) {
		return { ok: false, missing: false, error: `TATTLE_HOME must be an absolute path, not ${JSON.stringify(home)}` };
	}
	const dir = normalize(home).replace(/\/+$/, "") || "/";
	const own = join(dir, "tattle.json");
	let text: string;
	try {
		text = readFileSync(own, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") return { ok: false, missing: false, error: `${own}: ${(e as Error).message}` };
		return { ok: true, config: { dir, brokers: {}, wake: DEFAULT_WAKE, pollMs: DEFAULT_POLL_MS, rowStallMinutes: DEFAULT_ROW_STALL_MINUTES } };
	}
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (e) {
		return { ok: false, missing: false, error: `${own}: not JSON (${(e as Error).message})` };
	}
	if (raw && typeof raw === "object" && !Array.isArray(raw)) {
		const named = (raw as Record<string, unknown>).dir;
		if (named !== undefined && (typeof named !== "string" || normalize(named).replace(/\/+$/, "") !== dir)) {
			return { ok: false, missing: false, error: `${own}: a TATTLE_HOME's tattle.json may only name its own dir` };
		}
		return parseConfig(JSON.stringify({ ...raw, dir }), own);
	}
	return parseConfig(text, own);
}

/** Resolve a model-supplied ledger name (or the default) to its file. Throws on anything else. */
export function ledgerPath(config: Config, name: string | undefined): { name: string; path: string } {
	let n = (name ?? "").trim().replace(/\.jsonl$/, "");
	if (!n) {
		if (!config.default) throw new Error('no ledger named and no "default" in tattle.json');
		n = config.default;
	}
	if (!LEDGER_NAME.test(n)) throw new Error(`bad ledger name ${JSON.stringify(n)} (a bare name like "pr1089", not a path)`);
	return { name: n, path: join(config.dir, `${n}.jsonl`) };
}
