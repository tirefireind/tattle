// tattlectl: tattle for people and scripts. Read-only; agents write through the
// pi tools.
//
//   tattlectl ls                                  every ledger in the dir, one line each
//   tattlectl items [LEDGER] [--lane L] [--status S] [--limit N]
//   tattlectl show ITEM [LEDGER]                  one item in full, and its events
//   tattlectl log [LEDGER] [--since N] [--item I] [--by W] [--limit N] [-f]
//   tattlectl check [LEDGER]                      lint the lines (exit 1 on problems)
//   tattlectl state|events|snapshot LEDGER [--since N]
//                                                 JSON, as specified by ../schema/state.v1.schema.json
//
// items/log/show print exactly what an agent's `ledger_read` returns (the same
// `readView`). A LEDGER is a bare name, resolved like the tools do (`dir` and
// `default` from <agent dir>/tattle.json, or --dir), or a path to a .jsonl file.
//
// Node >= 24.2 runs this TypeScript directly: `node projects/tattle/ctl/tattlectl.ts`.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { parseArgs } from "node:util";
import { type Config, ledgerPath, loadConfig } from "../pi/src/config.ts";
import { derive, formatCounts, Ledger, parseLine, readView, SCHEMA_VERSION, STATUSES } from "../pi/src/ledger.ts";
import { lineViolations } from "../pi/src/schema.ts";

export const USAGE = `usage: tattlectl [--config FILE] [--dir DIR] COMMAND
  ls                                    every ledger in the dir
  items [LEDGER] [--lane L] [--status S] [--limit N]
  show ITEM [LEDGER]                    one item in full, and its events
  log [LEDGER] [--since N] [--item I] [--by W] [--limit N] [-f]
  check [LEDGER]                        lint the lines; exit 1 on problems
  state|events|snapshot LEDGER [--since N]   JSON (schema/state.v1)`;

export interface Env {
	vars?: Record<string, string | undefined>;
	now?: () => Date;
}

type Out = { code: number; out: string };

class UsageError extends Error {}

const int = (v: string | undefined, flag: string): number | undefined => {
	if (v === undefined) return undefined;
	if (!/^\d+$/.test(v)) throw new UsageError(`${flag} wants a number, not ${JSON.stringify(v)}`);
	return Number(v);
};

function parse(argv: string[]) {
	const { values, positionals } = parseArgs({
		args: argv,
		allowPositionals: true,
		options: {
			config: { type: "string" },
			dir: { type: "string" },
			lane: { type: "string" },
			status: { type: "string" },
			item: { type: "string" },
			by: { type: "string" },
			since: { type: "string" },
			limit: { type: "string" },
			follow: { type: "boolean", short: "f" },
			help: { type: "boolean", short: "h" },
		},
	});
	if (values.status !== undefined && !(STATUSES as readonly string[]).includes(values.status)) {
		throw new UsageError(`--status must be one of ${STATUSES.join(", ")}`);
	}
	return { values, positionals, since: int(values.since, "--since"), limit: int(values.limit, "--limit") };
}

/** tattle.json as the pi tools read it, with --dir overriding its `dir`. */
function config(values: { config?: string; dir?: string }, vars: Record<string, string | undefined>): Config {
	const agentDir = vars.PI_CODING_AGENT_DIR || join(vars.HOME || homedir(), ".pi", "agent");
	const loaded = loadConfig(values.config ?? join(agentDir, "tattle.json"));
	if (loaded.ok) return values.dir ? { ...loaded.config, dir: values.dir } : loaded.config;
	if (values.dir && (loaded.missing || values.config === undefined)) {
		return { dir: values.dir, brokers: {}, wake: [], pollMs: 0 };
	}
	throw new UsageError(`${loaded.error} (pass --dir, or a ledger path)`);
}

/** A ledger argument: a path to a .jsonl file, or a bare name resolved through the config. */
function resolve(arg: string | undefined, cfg: () => Config): { name: string; path: string } {
	if (arg !== undefined && (arg.includes("/") || arg.endsWith(".jsonl"))) {
		return { name: basename(arg).replace(/\.jsonl$/, ""), path: arg };
	}
	try {
		return ledgerPath(cfg(), arg);
	} catch (e) {
		if (e instanceof UsageError) throw e;
		throw new UsageError((e as Error).message);
	}
}

/** For the commands people type: a ledger that is not there is a typo, not an empty ledger. */
function existing(l: { name: string; path: string }): { name: string; path: string } {
	if (!existsSync(l.path)) throw new Error(`no ledger at ${l.path}`);
	return l;
}

const AHEAD_MS = 60_000;

/** Lines a person should fix: not JSON, a v1 line that breaks event.v1, a stamp that is unreadable or ahead of the clock. */
export function check(path: string, now: Date): { problems: string[]; summary: string } {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (e) {
		return { problems: [`cannot read ${path}: ${(e as Error).message}`], summary: "" };
	}
	const complete = text.slice(0, text.lastIndexOf("\n") + 1);
	const lines = complete ? complete.slice(0, -1).split("\n") : [];
	const problems: string[] = [];
	let v1 = 0;
	let old = 0;
	lines.forEach((l, i) => {
		const seq = i + 1;
		if (!l.trim()) return;
		const raw = parseLine(l);
		if (!raw) {
			problems.push(`#${seq} not a JSON object`);
			return;
		}
		if ("v" in raw) {
			v1++;
			for (const v of lineViolations(raw)) problems.push(`#${seq} event.v1: ${v}`);
		} else {
			old++;
		}
		const ts = typeof raw.ts === "string" ? Date.parse(raw.ts) : Number.NaN;
		if (Number.isNaN(ts)) problems.push(`#${seq} unreadable ts ${JSON.stringify(raw.ts ?? null)}`);
		else if (ts - now.getTime() > AHEAD_MS) {
			problems.push(`#${seq} ts ${raw.ts} is ${Math.round((ts - now.getTime()) / 1000)}s ahead of the clock`);
		}
	});
	const tail = text.length > complete.length ? " (+1 line still being written)" : "";
	return { problems, summary: `${lines.length} lines: ${v1} v1, ${old} pre-tattle, ${problems.length} problem(s)${tail}` };
}

/** One invocation, minus `log -f`'s polling (see `main`). */
export function run(argv: string[], env: Env = {}): Out {
	const vars = env.vars ?? process.env;
	const now = env.now ?? (() => new Date());
	let a: ReturnType<typeof parse>;
	try {
		a = parse(argv);
	} catch (e) {
		return { code: 2, out: `${(e as Error).message}\n${USAGE}` };
	}
	const [cmd, ...rest] = a.positionals;
	if (a.values.help || !cmd) return { code: a.values.help ? 0 : 2, out: USAGE };
	let cached: Config | undefined;
	const cfg = () => (cached ??= config(a.values, vars));
	try {
		switch (cmd) {
			case "ls": {
				const dir = cfg().dir;
				const names = readdirSync(dir)
					.filter((f) => f.endsWith(".jsonl"))
					.sort();
				if (!names.length) return { code: 0, out: `no ledgers in ${dir}` };
				const out = names.map((f) => {
					const l = new Ledger(join(dir, f)).refresh();
					const bad = l.bad ? ` bad_lines=${l.bad}` : "";
					return `${f.replace(/\.jsonl$/, "")} cursor=${l.lines} ${formatCounts(derive(l.events).values())}${bad}`;
				});
				return { code: 0, out: out.join("\n") };
			}
			case "items":
			case "log": {
				const { name, path } = existing(resolve(rest[0], cfg));
				const view = readView(name, new Ledger(path).refresh(), {
					view: cmd === "items" ? "items" : "events",
					lane: a.values.lane,
					status: a.values.status,
					item: a.values.item,
					by: a.values.by,
					since: a.since,
					limit: a.limit,
				});
				return { code: 0, out: view.text };
			}
			case "show": {
				if (!rest[0]) throw new UsageError("show needs an ITEM");
				const { name, path } = existing(resolve(rest[1], cfg));
				const view = readView(name, new Ledger(path).refresh(), { view: "events", item: rest[0], limit: a.limit ?? 1000 });
				return { code: 0, out: view.text };
			}
			case "check": {
				const { path } = existing(resolve(rest[0], cfg));
				const { problems, summary } = check(path, now());
				return { code: problems.length ? 1 : 0, out: [...problems, summary].filter(Boolean).join("\n") };
			}
			case "state":
			case "events":
			case "snapshot": {
				if (!rest[0]) throw new UsageError(`${cmd} needs a LEDGER`);
				if (a.since !== undefined && cmd !== "events") throw new UsageError("--since is for events only");
				// A missing ledger is an empty one here, as for every tattle reader.
				const { path } = resolve(rest[0], cfg);
				return { code: 0, out: JSON.stringify(document(cmd, path, a.since ?? 0)) };
			}
			default:
				throw new UsageError(`unknown command ${JSON.stringify(cmd)}`);
		}
	} catch (e) {
		if (e instanceof UsageError) return { code: 2, out: `${e.message}\n${USAGE}` };
		return { code: 1, out: `tattlectl: ${(e as Error).message}` };
	}
}

/** The read-side documents: the boundary arson (and any other reader) builds on. */
export function document(kind: "state" | "events" | "snapshot", path: string, since = 0): Record<string, unknown> {
	const ledger = new Ledger(path).refresh();
	const head = { schema: SCHEMA_VERSION, kind, ledger: path, cursor: ledger.lines, bad_lines: ledger.bad };
	if (kind === "events") return { ...head, events: ledger.since(since) };
	const items = [...derive(ledger.events).values()];
	const counts = Object.fromEntries(STATUSES.map((st) => [st, items.filter((it) => it.status === st).length]));
	if (kind === "state") return { ...head, counts, items };
	return { ...head, counts, items, events: ledger.events };
}

/** `log -f`: print the tail, then whatever lands, until interrupted. */
async function follow(argv: string[]): Promise<number> {
	const first = run(argv);
	process.stdout.write(`${first.out}\n`);
	if (first.code) return first.code;
	let cursor = Number(/cursor=(\d+)/.exec(first.out)?.[1] ?? 0);
	for (;;) {
		await new Promise((r) => setTimeout(r, 1000));
		const next = run([...argv.filter((x) => x !== "-f" && x !== "--follow"), "--since", String(cursor)]);
		if (next.code) {
			process.stderr.write(`${next.out}\n`);
			return next.code;
		}
		const [head, ...body] = next.out.split("\n");
		cursor = Number(/cursor=(\d+)/.exec(head)?.[1] ?? cursor);
		const fresh = body.filter((l) => l !== "(no events)");
		if (fresh.length) process.stdout.write(`${fresh.join("\n")}\n`);
	}
}

if (import.meta.main) {
	const argv = process.argv.slice(2);
	if (argv[0] === "log" && (argv.includes("-f") || argv.includes("--follow"))) {
		process.exitCode = await follow(argv);
	} else {
		const { code, out } = run(argv);
		(code === 2 ? process.stderr : process.stdout).write(`${out}\n`);
		process.exitCode = code;
	}
}
