// tattle: the pi side of the ledger protocol.
//
// - One tool per verb (ledger_queue … ledger_release) plus ledger_read. The model
//   supplies fields; the tool supplies `ts`, `by` (the session's name) and the path.
// - A session named as a broker in tattle.json is woken (a user message) when
//   workers append wake-worthy events to its ledgers.
//
// This module takes its config path as an argument so tests can drive it with a
// fake `pi`; index.ts is the real entry point.
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { statSync } from "node:fs";
import { type Config, ledgerPath, loadConfig } from "./config.ts";
import {
	AWAITS,
	appendEvent,
	derive,
	EVENTS,
	formatCounts,
	formatEvent,
	formatItem,
	type ItemState,
	Ledger,
	type LedgerEvent,
	oneLine,
	SCHEMA_VERSION,
	STATUSES,
} from "./ledger.ts";

export interface Options {
	configPath: string;
	now?: () => Date;
	env?: Record<string, string | undefined>;
}

export const TOOLS = [
	"ledger_queue",
	"ledger_integrate",
	"ledger_claim",
	"ledger_checkpoint",
	"ledger_discover",
	"ledger_block",
	"ledger_release",
	"ledger_read",
] as const;

/** Process-wide broker timer, so /reload (a fresh extension instance) never doubles it up. */
const BROKER = Symbol.for("tattle/broker");
/** Session entry recording how far the broker has read, so a restart resumes instead of skipping. */
export const CURSOR_ENTRY = "tattle-cursor";

const ITEM_ID = /^[A-Za-z0-9][A-Za-z0-9._:/@+#-]{0,127}$/;
const SHA = /^[0-9a-fA-F]{7,64}$/;
const MAX_TEXT = 300;
const MAX_DONE = 600;
/** Wake messages show at most this many events per ledger; the rest are a ledger_read away. */
const MAX_WAKE = 25;

type Json = Record<string, unknown>;

// JSON Schema fragments. Pi validates tool arguments as plain JSON Schema, so no
// TypeBox import is needed (and the module stays loadable outside pi for tests).
const s = (description: string) => ({ type: "string", description });
const ledgerParam = s("Ledger name (default from tattle.json)");
const itemParam = s("Item id");
const obj = (properties: Json, required: string[]) => ({ type: "object", properties, required, additionalProperties: false });

function text(t: string, details: Json = {}) {
	return { content: [{ type: "text" as const, text: t }], details };
}

function item(v: unknown): string {
	const id = typeof v === "string" ? v.trim() : "";
	if (!ITEM_ID.test(id)) throw new Error(`bad item id ${JSON.stringify(v)}`);
	return id;
}

function line(v: unknown, field: string, max = MAX_TEXT, required = true): string | undefined {
	const t = typeof v === "string" ? oneLine(v, max) : "";
	if (!t) {
		if (required) throw new Error(`${field} is required`);
		return undefined;
	}
	return t;
}

function ids(v: unknown, field: string): string[] | undefined {
	if (v === undefined) return undefined;
	const list = Array.isArray(v) ? v : [v];
	return list.map((x) => {
		const id = typeof x === "string" ? x.trim() : "";
		if (!ITEM_ID.test(id)) throw new Error(`bad ${field} entry ${JSON.stringify(x)}`);
		return id;
	});
}

function sha(v: unknown, required: boolean): string | undefined {
	if (v === undefined || v === "") {
		if (required) throw new Error("sha is required");
		return undefined;
	}
	if (typeof v !== "string" || !SHA.test(v.trim())) throw new Error(`bad sha ${JSON.stringify(v)}`);
	return v.trim().toLowerCase();
}

function prune(o: Json): Json {
	for (const k of Object.keys(o)) if (o[k] === undefined) delete o[k];
	return o;
}

export function tattle(pi: ExtensionAPI, opts: Options) {
	const env = opts.env ?? process.env;
	const now = opts.now ?? (() => new Date());
	const ledgers = new Map<string, Ledger>();
	let ctx: ExtensionContext | undefined;

	const who = () => pi.getSessionName()?.trim() || env.PI_SUBAGENT_NAME?.trim() || "anon";

	function config(): Config {
		const c = loadConfig(opts.configPath);
		if (!c.ok) throw new Error(`tattle not configured: ${c.error}`);
		return c.config;
	}

	function checkDir(cfg: Config) {
		let ok = false;
		try {
			ok = statSync(cfg.dir).isDirectory();
		} catch {
			ok = false;
		}
		if (!ok) throw new Error(`ledger dir ${cfg.dir} is missing (not bound into this sandbox?)`);
	}

	function open(cfg: Config, name: unknown): { name: string; ledger: Ledger } {
		const p = ledgerPath(cfg, typeof name === "string" ? name : undefined);
		let l = ledgers.get(p.path);
		if (!l) {
			l = new Ledger(p.path);
			ledgers.set(p.path, l);
		}
		return { name: p.name, ledger: l.refresh() };
	}

	/** Append one event and answer with its sequence number and the item's new state. */
	function post(
		event: (typeof EVENTS)[number],
		params: Json,
		fields: (state: ItemState | undefined, me: string) => { rec: Json; notes?: string[] },
	) {
		const cfg = config();
		checkDir(cfg);
		const { name, ledger } = open(cfg, params.ledger);
		const me = who();
		const id = item(params.item);
		const before = derive(ledger.events).get(id);
		const { rec, notes = [] } = fields(before, me);
		const ts = now().toISOString();
		const full = prune({ v: SCHEMA_VERSION, ts, by: me, event, item: id, ...rec });
		appendEvent(ledger.path, full, { create: event === "queued" });
		ledger.refresh();
		let seq = ledger.lines;
		for (let i = ledger.events.length - 1; i >= 0; i--) {
			const e = ledger.events[i];
			if (e.ts === ts && e.by === me && e.event === event && e.item === id) {
				seq = e.seq;
				break;
			}
		}
		const after = derive(ledger.events).get(id);
		const out = [`${name}#${seq} ${event} ${after ? formatItem(after) : id}`, ...notes.map((n) => `! ${n}`)];
		return text(out.join("\n"), { ledger: name, seq, event, item: id, status: after?.status });
	}

	// -- orchestrator verbs -----------------------------------------------------

	pi.registerTool({
		name: "ledger_queue",
		label: "Ledger: queue",
		description: "Orchestrator: queue a work item (or update a queued one) on the ledger.",
		promptSnippet: "Queue a ledger work item with lane, dependencies and done-criteria",
		parameters: obj(
			{
				ledger: ledgerParam,
				item: itemParam,
				lane: s("Lane (workstream) the item belongs to"),
				depends: { type: "array", items: { type: "string" }, description: "Item ids that must be integrated first" },
				done: s("Done-criteria, one line"),
				worktree: s("Worktree the item is worked in"),
				note: s("One-line note"),
			},
			["item", "done"],
		),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		async execute(_id, params: Json) {
			return post("queued", params, (st) => {
				const lane = params.lane === undefined ? undefined : line(params.lane, "lane", 64);
				if (lane !== undefined && !ITEM_ID.test(lane)) throw new Error(`bad lane ${JSON.stringify(params.lane)}`);
				const notes: string[] = [];
				if (st?.queued && st.status !== "integrated") notes.push(`re-queued (was ${st.status}); metadata updated`);
				return {
					rec: {
						lane,
						depends: ids(params.depends, "depends") ?? [],
						done: line(params.done, "done", MAX_DONE),
						worktree: line(params.worktree, "worktree", MAX_TEXT, false),
						note: line(params.note, "note", MAX_TEXT, false),
					},
					notes,
				};
			});
		},
	});

	pi.registerTool({
		name: "ledger_integrate",
		label: "Ledger: integrate",
		description: "Orchestrator: record that an item's work is integrated (terminal state).",
		promptSnippet: "Mark a ledger item integrated at a sha",
		parameters: obj(
			{
				ledger: ledgerParam,
				item: itemParam,
				sha: s("Integrated commit sha"),
				evidence: s("One-line evidence"),
				closes: { type: "array", items: { type: "string" }, description: "Labels this closes" },
			},
			["item", "sha"],
		),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		async execute(_id, params: Json) {
			return post("integrated", params, (st) => ({
				rec: {
					sha: sha(params.sha, true),
					evidence: line(params.evidence, "evidence", MAX_TEXT, false),
					closes: ids(params.closes, "closes"),
				},
				notes: st ? (st.holder ? [`was still held by ${st.holder}`] : []) : ["item was never queued"],
			}));
		},
	});

	// -- worker verbs -----------------------------------------------------------

	pi.registerTool({
		name: "ledger_claim",
		label: "Ledger: claim",
		description: "Worker: claim an item before starting it. Refused if someone else holds it unless steal=true.",
		promptSnippet: "Claim a ledger item before working on it",
		parameters: obj(
			{
				ledger: ledgerParam,
				item: itemParam,
				branch: s("Branch you work on"),
				note: s("One-line note"),
				steal: { type: "boolean", description: "Take it over from a holder known to be gone" },
			},
			["item"],
		),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		async execute(_id, params: Json) {
			return post("claimed", params, (st, me) => {
				const notes: string[] = [];
				if (st?.holder && st.holder !== me) {
					if (params.steal !== true) throw new Error(`held by ${st.holder} (${st.status}, #${st.lastSeq}); steal=true only if that worker is gone`);
					notes.push(`stole from ${st.holder}`);
				}
				if (st?.status === "integrated") throw new Error(`already integrated at ${st.sha ?? "?"}; the orchestrator must re-queue it`);
				if (!st?.queued) notes.push("item was never queued");
				if (st?.status === "waiting") notes.push(`unmet deps: ${st.unmet.join(",")}`);
				return {
					rec: { branch: line(params.branch, "branch", 200, false), note: line(params.note, "note", MAX_TEXT, false) },
					notes,
				};
			});
		},
	});

	pi.registerTool({
		name: "ledger_checkpoint",
		label: "Ledger: checkpoint",
		description: "Worker: record a committed checkpoint: sha, one line of evidence, and the receipt path.",
		promptSnippet: "Record a committed ledger checkpoint (sha, evidence, receipt)",
		parameters: obj(
			{
				ledger: ledgerParam,
				item: itemParam,
				sha: s("Commit sha"),
				evidence: s("One line: the fail→pass test and scoped result"),
				receipt: s("Path to the full receipt/log"),
				branch: s("Branch the commit is on"),
				closes: { type: "array", items: { type: "string" }, description: "Labels this closes" },
			},
			["item", "sha", "evidence", "receipt"],
		),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		async execute(_id, params: Json) {
			return post("checkpoint", params, (st, me) => ({
				rec: {
					branch: line(params.branch, "branch", 200, false),
					sha: sha(params.sha, true),
					evidence: line(params.evidence, "evidence"),
					receipt: line(typeof params.receipt === "string" ? params.receipt.replace(/^@/, "") : params.receipt, "receipt"),
					closes: ids(params.closes, "closes"),
				},
				notes: st?.holder && st.holder !== me ? [`held by ${st.holder}, not you`] : [],
			}));
		},
	});

	pi.registerTool({
		name: "ledger_discover",
		label: "Ledger: discover",
		description: "Worker: report follow-up work found but not done, for the orchestrator to queue.",
		promptSnippet: "Report discovered follow-up work on the ledger",
		parameters: obj(
			{
				ledger: ledgerParam,
				item: s("Item you found it under"),
				note: s("One line: what needs doing"),
				suggest: s("Suggested id for the new item"),
			},
			["item", "note"],
		),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		async execute(_id, params: Json) {
			return post("discovered", params, () => ({
				rec: {
					note: line(params.note, "note"),
					suggest: params.suggest === undefined || params.suggest === "" ? undefined : item(params.suggest),
				},
			}));
		},
	});

	pi.registerTool({
		name: "ledger_block",
		label: "Ledger: block",
		description:
			"Worker: record that you are stopping without a checkpoint, and why. awaits=owner when only the human owner can unblock it.",
		promptSnippet: "Record a ledger blocker",
		parameters: obj(
			{
				ledger: ledgerParam,
				item: itemParam,
				blocker: s("One line: what blocks you"),
				next: s("One line: first thing to do once unblocked"),
				awaits: { type: "string", enum: [...AWAITS], description: "Who can unblock it (default orchestrator)" },
			},
			["item", "blocker"],
		),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		async execute(_id, params: Json) {
			return post("blocked", params, () => {
				if (params.awaits !== undefined && !(AWAITS as readonly unknown[]).includes(params.awaits)) {
					throw new Error(`awaits must be one of ${AWAITS.join(", ")}`);
				}
				return {
					rec: {
						blocker: line(params.blocker, "blocker"),
						next: line(params.next, "next", MAX_TEXT, false),
						awaits: params.awaits ?? "orchestrator",
					},
				};
			});
		},
	});

	pi.registerTool({
		name: "ledger_release",
		label: "Ledger: release",
		description: "Worker: release your claim; your last ledger write for the item.",
		promptSnippet: "Release a ledger claim when done",
		parameters: obj({ ledger: ledgerParam, item: itemParam, note: s("One-line note") }, ["item"]),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		async execute(_id, params: Json) {
			return post("released", params, (st, me) => ({
				rec: { note: line(params.note, "note", MAX_TEXT, false) },
				notes: !st?.holder ? ["was not claimed"] : st.holder !== me ? [`held by ${st.holder}, not you`] : [],
			}));
		},
	});

	// -- read side --------------------------------------------------------------

	pi.registerTool({
		name: "ledger_read",
		label: "Ledger: read",
		description:
			"Read a ledger. view=events (default): events after cursor `since` (else the last `limit`). view=items: derived item states. Filter by item, lane, status. Output ends with the cursor to pass as `since` next time.",
		promptSnippet: "Read ledger events since a cursor, or derived item states",
		promptGuidelines: [
			"Use the ledger_* tools, never bash, to read or append ledger files; ledger_read with `since` set to the last cursor returns only what is new.",
		],
		parameters: obj(
			{
				ledger: ledgerParam,
				view: { type: "string", enum: ["events", "items"], description: "events (default) or items" },
				since: { type: "integer", minimum: 0, description: "Cursor from a previous read" },
				item: s("Only this item (shown in full)"),
				lane: s("Only this lane"),
				status: { type: "string", enum: [...STATUSES], description: "Only items in this derived status" },
				by: s("Only events by this author"),
				limit: { type: "integer", minimum: 1, maximum: 500, description: "Max lines (default 20 events / 50 items)" },
			},
			[],
		),
		annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
		async execute(_id, params: Json) {
			const cfg = config();
			checkDir(cfg);
			const { name, ledger } = open(cfg, params.ledger);
			const states = derive(ledger.events);
			const view = params.view === "items" ? "items" : "events";
			const only = params.item === undefined ? undefined : item(params.item);
			const keep = (id: string | undefined) => {
				if (only !== undefined && id !== only) return false;
				if (params.lane === undefined && params.status === undefined) return true;
				const st = id ? states.get(id) : undefined;
				if (params.lane !== undefined && st?.lane !== params.lane) return false;
				if (params.status !== undefined && st?.status !== params.status) return false;
				return true;
			};
			const head = (cursor: number) =>
				`${name} cursor=${cursor} ${formatCounts(states.values())}${ledger.bad ? ` bad_lines=${ledger.bad}` : ""}`;
			const body: string[] = [];
			const full = only !== undefined;
			if (full) {
				const st = states.get(only);
				body.push(st ? formatItem(st, true) : `${only} unknown`);
			}
			if (view === "items") {
				const limit = typeof params.limit === "number" ? params.limit : 50;
				const rank = (st: ItemState) => STATUSES.indexOf(st.status);
				const rows = full
					? []
					: [...states.values()]
							.filter((st) => keep(st.id))
							// integrated items are history: listed only when asked for
							.filter((st) => st.status !== "integrated" || params.status === "integrated")
							.sort((a, b) => rank(a) - rank(b) || a.firstSeq - b.firstSeq);
				for (const st of rows.slice(0, limit)) body.push(formatItem(st));
				if (rows.length > limit) body.push(`… ${rows.length - limit} more (narrow with lane/status)`);
				return text([head(ledger.lines), ...body].join("\n"), { ledger: name, cursor: ledger.lines });
			}
			const limit = typeof params.limit === "number" ? params.limit : 20;
			const since = typeof params.since === "number" ? params.since : undefined;
			const evs = (since === undefined ? ledger.events : ledger.since(since)).filter(
				(e) => keep(e.item) && (params.by === undefined || e.by === params.by),
			);
			const over = Math.max(0, evs.length - limit);
			let cursor = ledger.lines;
			if (since === undefined) {
				// no cursor: the tail
				if (over) body.push(`… ${over} earlier`);
				for (const e of evs.slice(over)) body.push(formatEvent(e, full ? 4000 : 160));
			} else {
				// a cursor: oldest unread first, and never skip past what was not shown
				const shown = evs.slice(0, limit);
				for (const e of shown) body.push(formatEvent(e, full ? 4000 : 160));
				if (over) {
					cursor = shown[shown.length - 1].seq;
					body.push(`… ${over} more; read again with since=${cursor}`);
				}
			}
			if (!evs.length) body.push("(no events)");
			return text([head(cursor), ...body].join("\n"), { ledger: name, cursor });
		},
	});

	// -- broker wake ------------------------------------------------------------

	// Keyed by session so a /reload replaces its own session's timer and nobody else's.
	const g = globalThis as Record<symbol, Map<string, ReturnType<typeof setInterval>> | undefined>;
	const timers = (g[BROKER] ??= new Map());
	let sessionKey = "default";
	const cursors = new Map<string, number>(); // ledger path → last line seen

	function stopBroker() {
		const t = timers.get(sessionKey);
		if (t) clearInterval(t);
		timers.delete(sessionKey);
	}

	function keyOf(c: ExtensionContext): string {
		try {
			return c.sessionManager.getSessionId() || c.sessionManager.getSessionFile() || "default";
		} catch {
			return "default";
		}
	}

	function restoreCursors(c: ExtensionContext) {
		cursors.clear();
		try {
			for (const e of c.sessionManager.getBranch() as Array<Json>) {
				if (e.type !== "custom" || e.customType !== CURSOR_ENTRY) continue;
				const d = e.data as { path?: unknown; seq?: unknown } | undefined;
				if (typeof d?.path === "string" && typeof d.seq === "number") cursors.set(d.path, d.seq);
			}
		} catch {
			// no session history to resume from: start at the end
		}
	}

	/** One poll: collect new wake-worthy events on every brokered ledger and deliver them as one message. */
	function tick() {
		const loaded = loadConfig(opts.configPath);
		if (!loaded.ok || !ctx) return;
		const cfg = loaded.config;
		const me = who();
		const names = cfg.brokers[me];
		if (!names?.length) return;
		const blocks: string[] = [];
		const moved: Array<{ path: string; seq: number }> = [];
		for (const n of names) {
			let opened: { name: string; ledger: Ledger };
			try {
				opened = open(cfg, n);
			} catch {
				continue;
			}
			const { ledger } = opened;
			const prev = cursors.get(ledger.path);
			if (prev === undefined || prev > ledger.lines) {
				cursors.set(ledger.path, ledger.lines); // first look (or file replaced): only new lines wake
				continue;
			}
			if (prev === ledger.lines) continue;
			const fresh = ledger.since(prev).filter((e) => cfg.wake.includes(e.event) && e.by !== me);
			cursors.set(ledger.path, ledger.lines);
			if (!fresh.length) continue;
			moved.push({ path: ledger.path, seq: ledger.lines });
			const states = derive(ledger.events);
			const touched = [...new Set(fresh.map((e) => e.item).filter((i): i is string => !!i))].slice(0, MAX_WAKE);
			const over = fresh.length - MAX_WAKE;
			blocks.push(
				[
					`tattle: ${opened.name} +${fresh.length} cursor=${ledger.lines}`,
					...(over > 0 ? [`… ${over} earlier; ledger_read ledger=${opened.name} since=${prev}`] : []),
					...fresh.slice(Math.max(0, over)).map((e) => formatEvent(e)),
					...touched.map((i) => states.get(i)).filter((st): st is ItemState => !!st).map((st) => `= ${formatItem(st)}`),
				].join("\n"),
			);
		}
		if (!blocks.length) return;
		for (const m of moved) pi.appendEntry(CURSOR_ENTRY, m);
		const msg = blocks.join("\n\n");
		if (ctx.isIdle()) pi.sendUserMessage(msg);
		else pi.sendUserMessage(msg, { deliverAs: "followUp" });
	}

	/** Start or stop the broker poller to match tattle.json and this session's current name. */
	function syncBroker() {
		stopBroker();
		const loaded = loadConfig(opts.configPath);
		if (!loaded.ok) return;
		const names = loaded.config.brokers[who()];
		if (!names?.length) {
			try {
				ctx?.ui.setStatus("tattle", undefined);
			} catch {}
			return;
		}
		// Prime cursors now so events appended between here and the first tick still wake.
		for (const n of names) {
			try {
				const { ledger } = open(loaded.config, n);
				if (!cursors.has(ledger.path) || cursors.get(ledger.path)! > ledger.lines) cursors.set(ledger.path, ledger.lines);
			} catch {}
		}
		const t = setInterval(() => {
			try {
				tick();
			} catch {
				// a bad tick must never take the session down; the next one retries
			}
		}, loaded.config.pollMs);
		t.unref?.(); // never keep `pi -p` or an RPC process alive
		timers.set(sessionKey, t);
		try {
			ctx?.ui.setStatus("tattle", `broker: ${names.join(",")}`);
		} catch {}
	}

	function syncTools() {
		const loaded = loadConfig(opts.configPath);
		if (loaded.ok) return;
		// Without a ledger dir the tools can only fail: keep them out of the prompt.
		const ours = new Set<string>(TOOLS);
		pi.setActiveTools(pi.getActiveTools().filter((n) => !ours.has(n)));
		if (!loaded.missing) {
			try {
				ctx?.ui.notify(`tattle: ${loaded.error}`, "error");
			} catch {}
		}
	}

	pi.on("session_start", async (_event, c) => {
		ctx = c;
		sessionKey = keyOf(c);
		restoreCursors(c);
		syncTools();
		syncBroker();
	});

	// Sub-agent sessions get their name from another extension's session_start, which
	// may run after ours: re-check the broker role whenever the name changes.
	pi.on("session_info_changed", async (_event, c) => {
		ctx = c;
		syncBroker();
	});

	pi.on("session_shutdown", async () => {
		stopBroker();
		ctx = undefined;
	});

	pi.registerCommand("tattle", {
		description: "Show tattle config, identity and broker state",
		handler: async (_args, c) => {
			const loaded = loadConfig(opts.configPath);
			const lines = [`tattle: by=${who()} config=${opts.configPath}`];
			if (!loaded.ok) lines.push(loaded.error);
			else {
				const cfg = loaded.config;
				lines.push(`dir=${cfg.dir} default=${cfg.default ?? "-"} wake=${cfg.wake.join(",")} pollMs=${cfg.pollMs}`);
				const names = cfg.brokers[who()];
				lines.push(names?.length ? `broker for ${names.join(",")} (${timers.has(sessionKey) ? "polling" : "stopped"})` : "not a broker");
				for (const [path, seq] of cursors) lines.push(`  ${path} cursor=${seq}`);
			}
			c.ui.notify(lines.join("\n"), loaded.ok ? "info" : "warning");
		},
	});

	return { tick, syncBroker, stopBroker };
}
