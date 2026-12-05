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
import { execFileSync } from "node:child_process";
import { statSync } from "node:fs";
import { type Config, ledgerPath, resolveConfig } from "./config.ts";
import {
	AWAITS,
	appendEvent,
	burndownFor,
	derive,
	discardLines,
	EVENTS,
	findOverlaps,
	formatEvent,
	formatItem,
	hygieneNudge,
	type ItemState,
	Ledger,
	type LedgerEvent,
	oneLine,
	readView,
	SCHEMA_VERSION,
	STATUSES,
} from "./ledger.ts";
import { deriveAcceptance, editRows, formatAcceptance, LABEL, loadRows, notARow, pace, type Rows, rowLines, rowsPathFor } from "./rows.ts";

export interface Options {
	configPath: string;
	now?: () => Date;
	env?: Record<string, string | undefined>;
	/** The commit the session's worktree is at; `ledger_claim` records it as `base`. */
	head?: () => string | undefined;
}

/** A full commit id, as `git rev-parse HEAD` prints it (SHA-1 or SHA-256). */
const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** HEAD of the git checkout pi runs in (a worker's worktree), or undefined outside one. */
export function gitHead(cwd = process.cwd()): string | undefined {
	try {
		const out = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "ignore"] });
		const sha = out.trim().toLowerCase();
		return FULL_SHA.test(sha) ? sha : undefined;
	} catch {
		return undefined;
	}
}

export const TOOLS = [
	"ledger_queue",
	"ledger_discard",
	"ledger_rows",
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

/** An item of ledger `name`. Its id never repeats the ledger's name: `plan/x` in `plan` would be a
 * second item quietly aliasing `x`, which nothing reconciles. */
function itemIn(name: string, v: unknown): string {
	const id = item(v);
	if (id.startsWith(`${name}/`)) {
		throw new Error(
			`item ${JSON.stringify(id)} repeats its ledger's name: in ledger ${name} it is ${JSON.stringify(id.slice(name.length + 1))}`,
		);
	}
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

/**
 * Acceptance labels (`closes`, `rows`). Once the ledger declares its rows, only
 * those: a prerequisite item id is not a row, and counting it as one is how a
 * burn-down lies.
 */
function labels(v: unknown, field: string, ledger: string, rows: () => Rows | undefined): string[] | undefined {
	if (v === undefined) return undefined;
	const list = (Array.isArray(v) ? v : [v]).map((x) => {
		const l = typeof x === "string" ? x.trim() : "";
		if (!LABEL.test(l)) throw new Error(`bad ${field} entry ${JSON.stringify(x)}`);
		return l;
	});
	if (!list.length) return list;
	const declared = rows();
	if (!declared) {
		if (field === "rows") throw new Error(`rows: ${ledger} declares no acceptance rows (no ${ledger}.rows.json)`);
		return list;
	}
	const bad = list.map((l) => notARow(declared, l, field, ledger)).filter((m): m is string => !!m);
	if (bad.length) throw new Error(bad.join("\n"));
	return list;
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
	const head = opts.head ?? (() => gitHead());
	const ledgers = new Map<string, Ledger>();
	let ctx: ExtensionContext | undefined;

	const who = () => pi.getSessionName()?.trim() || env.PI_SUBAGENT_NAME?.trim() || "anon";

	function config(): Config {
		const c = resolveConfig(opts.configPath, env);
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

	/** Who is writing, in a ledger dir that exists: a host-owned ledger refuses a writer with no name. */
	function writer(): { cfg: Config; me: string } {
		const cfg = config();
		checkDir(cfg);
		const me = who();
		// A host that owns the ledgers names its writers; a line it cannot attribute is a host defect.
		if (me === "anon" && env.TATTLE_HOME?.trim()) {
			throw new Error("a host-owned ledger (TATTLE_HOME) needs a writer's name: the host sets PI_SUBAGENT_NAME");
		}
		return { cfg, me };
	}

	/** Append one line and answer with its sequence number. */
	function append(ledger: Ledger, me: string, rec: Json, create: boolean): number {
		const ts = now().toISOString();
		const full = prune({ v: SCHEMA_VERSION, ts, by: me, ...rec });
		appendEvent(ledger.path, full, { create });
		ledger.refresh();
		for (let i = ledger.events.length - 1; i >= 0; i--) {
			const e = ledger.events[i];
			if (e.ts === ts && e.by === me && e.event === rec.event && e.item === rec.item) return e.seq;
		}
		return ledger.lines;
	}

	/**
	 * Append one event, and any lines it brings with it (`also`), and answer with each one's sequence
	 * number and its item's new state.
	 */
	function post(
		event: (typeof EVENTS)[number],
		params: Json,
		fields: (
			state: ItemState | undefined,
			me: string,
			label: (v: unknown, field: string) => string[] | undefined,
			states: Map<string, ItemState>,
			id: string,
		) => { rec: Json; notes?: string[]; also?: Json[] },
	) {
		const { cfg, me } = writer();
		const { name, ledger } = open(cfg, params.ledger);
		const id = itemIn(name, params.item);
		const states = derive(ledger.events);
		const label = (v: unknown, field: string) => labels(v, field, name, () => loadRows(rowsPathFor(ledger.path)));
		const { rec, notes = [], also = [] } = fields(states.get(id), me, label, states, id);
		const seq = append(ledger, me, { event, item: id, ...rec }, event === "queued");
		// With a burndown list, items are read against it: a side quest says so. A malformed list refuses
		// only the labels checked against it (above), never the write itself.
		let rows: Rows | undefined;
		try {
			rows = loadRows(rowsPathFor(ledger.path));
		} catch {
			rows = undefined;
		}
		const ranked = () =>
			derive(ledger.events, rows ? burndownFor(rows, ledger.events, { now: now(), stallMinutes: cfg.rowStallMinutes }) : undefined);
		const out: string[] = [];
		const show = (n: number, ev: string, item: string) => {
			const st = ranked().get(item);
			out.push(`${name}#${n} ${ev} ${st ? formatItem(st) : item}`);
		};
		show(seq, event, id);
		for (const extra of also) show(append(ledger, me, extra, false), String(extra.event), String(extra.item));
		const after = ranked();
		if (event === "queued" && after.get(id)?.burndown === "unmapped") {
			notes.push(
				`Unmapped task: '${id}' names no burndown rows (rows=[]). Pass rows=[...] to map it (many-to-one) to the burndown ` +
					"list, link a burndown item's depends to it, or discard side quests with ledger_discard.",
			);
		}
		const nudge = event === "queued" ? hygieneNudge(after) : undefined;
		out.push(...notes.map((n) => `! ${n}`), ...(nudge ? [nudge] : []));
		return text(out.join("\n"), { ledger: name, seq, event, item: id, status: after.get(id)?.status });
	}

	// -- orchestrator verbs -----------------------------------------------------

	pi.registerTool({
		name: "ledger_queue",
		label: "Ledger: queue",
		description:
			"Orchestrator: queue a work item (or update a queued one) on the ledger. `rows`: the acceptance rows it advances (declared labels only).",
		promptSnippet: "Queue a ledger work item with lane, dependencies, done-criteria and the acceptance rows it advances",
		parameters: obj(
			{
				ledger: ledgerParam,
				item: itemParam,
				lane: s("Lane (workstream) the item belongs to"),
				depends: { type: "array", items: { type: "string" }, description: "Item ids that must be integrated first" },
				rows: {
					type: "array",
					items: { type: "string" },
					description: "Acceptance row labels this item advances (declared in <ledger>.rows.json)",
				},
				done: s("Done-criteria, one line"),
				worktree: s("Worktree the item is worked in"),
				note: s("One-line note"),
				supersedes: {
					type: "array",
					items: { type: "string" },
					description: "Open items this one absorbs or replaces: each is discarded, superseded by this item, with the queue",
				},
				allow_duplicate: {
					type: "boolean",
					description: "Queue it though it overlaps an open item; only when the two are genuinely distinct work",
				},
			},
			["item", "done"],
		),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		async execute(_id, params: Json) {
			return post("queued", params, (st, _me, label, states, id) => {
				const lane = params.lane === undefined ? undefined : line(params.lane, "lane", 64);
				if (lane !== undefined && !ITEM_ID.test(lane)) throw new Error(`bad lane ${JSON.stringify(params.lane)}`);
				const notes: string[] = [];
				if (st?.queued && st.status !== "integrated" && st.status !== "discarded") {
					notes.push(`re-queued (was ${st.status}); metadata updated`);
				}
				const rec = {
					lane,
					depends: ids(params.depends, "depends") ?? [],
					rows: label(params.rows, "rows"),
					done: line(params.done, "done", MAX_DONE)!,
					worktree: line(params.worktree, "worktree", MAX_TEXT, false),
					note: line(params.note, "note", MAX_TEXT, false),
				};
				const supersedes = [...new Set(ids(params.supersedes, "supersedes") ?? [])];
				if (supersedes.includes(id)) throw new Error(`supersedes: ${id} cannot supersede itself`);
				const also = supersedes.length
					? discardLines(states, supersedes, `superseded by ${id}`).map((l) => ({ ...l, superseded_by: id }))
					: [];
				const overlaps = findOverlaps(states, { item: id, done: rec.done, note: rec.note, rows: rec.rows }, supersedes);
				if (overlaps.duplicates.length && params.allow_duplicate !== true) {
					const [first] = overlaps.duplicates;
					throw new Error(
						`Refused duplicate ledger item '${id}': overlaps open item(s) ${overlaps.duplicates.map((m) => `${m.id} (${m.why})`).join(", ")} ` +
							`('${oneLine(first.done ?? "", 100)}'). Update '${first.id}' directly with ledger_queue(item='${first.id}', ...), ` +
							`pass supersedes=['${first.id}'] to fold and discard it, or pass allow_duplicate=true if genuinely distinct.`,
					);
				}
				if (overlaps.similar.length) {
					notes.push(
						`similar open item(s): ${overlaps.similar.map((m) => `${m.id} (${m.why})`).join(", ")}; ` +
							"if they are one piece of work, fold them with ledger_discard",
					);
				}
				return { rec, notes, also };
			});
		},
	});

	pi.registerTool({
		name: "ledger_discard",
		label: "Ledger: discard",
		description:
			"Orchestrator: drop work that is obsolete, out of scope or absorbed by another item (terminal until re-queued). " +
			"What depended on it then depends on `superseded_by`, or, with none, no longer waits on it. Never fake an integration " +
			"or rewrite an item's done-criteria to say it was superseded: discard it.",
		promptSnippet: "Discard obsolete or superseded ledger items, one or a batch, with the reason",
		parameters: obj(
			{
				ledger: ledgerParam,
				item: itemParam,
				items: { type: "array", items: { type: "string" }, description: "Several item ids to discard at once" },
				reason: s("Why the work is dropped, one line"),
				superseded_by: s("The item that absorbed or replaced it, if any"),
			},
			["reason"],
		),
		annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
		async execute(_id, params: Json) {
			const { cfg, me } = writer();
			const { name, ledger } = open(cfg, params.ledger);
			const named = [...(params.item === undefined ? [] : [params.item]), ...((ids(params.items, "items") ?? []) as unknown[])];
			const list = [...new Set(named.map((v) => itemIn(name, v)))];
			const reason = line(params.reason, "reason") ?? "";
			const next = params.superseded_by === undefined ? undefined : itemIn(name, params.superseded_by);
			const states = derive(ledger.events);
			const recs = discardLines(states, list, reason, next);
			const notes = list.flatMap((id) => (states.get(id)?.holder ? [`! ${id} was held by ${states.get(id)!.holder}`] : []));
			const out = recs.map((rec) => {
				const n = append(ledger, me, rec, false);
				const st = derive(ledger.events).get(String(rec.item));
				return `${name}#${n} discarded ${st ? formatItem(st) : rec.item}`;
			});
			const after = derive(ledger.events);
			const healed = [...after.values()].filter((st) => states.get(st.id)?.status === "waiting" && st.status === "ready").map((st) => st.id);
			if (healed.length) out.push(`! no longer waiting: ${healed.join(", ")}`);
			const nudge = hygieneNudge(after);
			return text([...out, ...notes, ...(nudge ? [nudge] : [])].join("\n"), { ledger: name, items: list, event: "discarded" });
		},
	});

	pi.registerTool({
		name: "ledger_rows",
		label: "Ledger: rows",
		description:
			"Orchestrator: the ledger's burndown list, the rows its items burn down (many items to a row). `read` shows it; " +
			"`set` replaces it, `add` lists new rows open, `close` closes rows that are done. Make one for work no tracked " +
			"ledger measures (files to audit, bugs to close); a job's tracked debt ledgers keep their own.",
		promptSnippet: "Make, read or burn down a ledger's list of acceptance rows",
		parameters: obj(
			{
				ledger: ledgerParam,
				op: { type: "string", enum: ["read", "set", "add", "close"], description: "What to do with the list" },
				labels: { type: "array", items: { type: "string" }, description: "set/add/close: the rows, one token each" },
				family: s("set/add: a grouping shown with the rows"),
				all: { type: "boolean", description: "read: closed and landed rows too" },
			},
			["op"],
		),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		async execute(_id, params: Json) {
			const op = String(params.op);
			if (!["read", "set", "add", "close"].includes(op)) throw new Error(`op is read, set, add or close, not ${JSON.stringify(params.op)}`);
			const cfg = op === "read" ? config() : writer().cfg;
			checkDir(cfg);
			const { name, ledger } = open(cfg, params.ledger);
			const path = rowsPathFor(ledger.path);
			if (op !== "read") {
				const labels = Array.isArray(params.labels) ? params.labels.map(String) : [];
				const family = params.family === undefined ? undefined : line(params.family, "family", 64);
				editRows(path, op as "set" | "add" | "close", labels, family);
			}
			const rows = loadRows(path);
			if (!rows) return text(`${name} has no burndown list; make one with ledger_rows {op: "set", labels: [...]}`);
			const states = derive(ledger.events, burndownFor(rows, ledger.events));
			const acc = deriveAcceptance(rows, states.values(), ledger.events);
			return text([`${name} ${formatAcceptance(acc)}`, ...rowLines(acc, states, params.all === true)].join("\n"), { ledger: name });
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
				closes: { type: "array", items: { type: "string" }, description: "Acceptance row labels this closes; nothing else" },
			},
			["item", "sha"],
		),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		async execute(_id, params: Json) {
			return post("integrated", params, (st, _me, label) => ({
				rec: {
					sha: sha(params.sha, true),
					evidence: line(params.evidence, "evidence", MAX_TEXT, false),
					closes: label(params.closes, "closes"),
				},
				notes: st ? (st.holder ? [`was still held by ${st.holder}`] : []) : ["item was never queued"],
			}));
		},
	});

	// -- worker verbs -----------------------------------------------------------

	pi.registerTool({
		name: "ledger_claim",
		label: "Ledger: claim",
		description:
			"Worker: claim an item before starting it. Records the commit you start from (`base`, your worktree's HEAD) automatically. Refused if someone else holds it unless steal=true.",
		promptSnippet: "Claim a ledger item before working on it",
		parameters: obj(
			{
				ledger: ledgerParam,
				item: itemParam,
				branch: s("Branch you work on"),
				base: s("Full sha you start from; only needed when the tool cannot read your worktree's HEAD"),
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
				if (st?.status === "discarded") throw new Error(`discarded (${st.discarded?.reason ?? "?"}); the orchestrator must re-queue it`);
				if (!st?.queued) notes.push("item was never queued");
				if (st?.status === "waiting") notes.push(`unmet deps: ${st.unmet.join(",")}`);
				let base: string | undefined;
				if (params.base !== undefined) {
					base = typeof params.base === "string" ? params.base.trim().toLowerCase() : "";
					if (!FULL_SHA.test(base)) throw new Error(`base must be a full commit sha (git rev-parse HEAD), not ${JSON.stringify(params.base)}`);
				} else {
					base = head();
					if (!base) throw new Error("cannot read this worktree's HEAD; pass base (the output of git rev-parse HEAD)");
				}
				return {
					rec: { branch: line(params.branch, "branch", 200, false), base, note: line(params.note, "note", MAX_TEXT, false) },
					notes,
				};
			});
		},
	});

	pi.registerTool({
		name: "ledger_checkpoint",
		label: "Ledger: checkpoint",
		description:
			"Worker: record a committed checkpoint: sha, one line of evidence, and the receipt path. `closes`: only acceptance row labels this commit makes pass (e.g. //pkg:test), never item ids; omit it for prerequisite work.",
		promptSnippet: "Record a committed ledger checkpoint (sha, evidence, receipt)",
		parameters: obj(
			{
				ledger: ledgerParam,
				item: itemParam,
				sha: s("Commit sha"),
				evidence: s("One line: the fail→pass test and scoped result"),
				receipt: s("Path to the full receipt/log"),
				branch: s("Branch the commit is on"),
				closes: { type: "array", items: { type: "string" }, description: "Acceptance row labels this closes; nothing else" },
			},
			["item", "sha", "evidence", "receipt"],
		),
		annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
		async execute(_id, params: Json) {
			return post("checkpoint", params, (st, me, label) => ({
				rec: {
					branch: line(params.branch, "branch", 200, false),
					sha: sha(params.sha, true),
					evidence: line(params.evidence, "evidence"),
					receipt: line(typeof params.receipt === "string" ? params.receipt.replace(/^@/, "") : params.receipt, "receipt"),
					closes: label(params.closes, "closes"),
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
			"Read a ledger. view=events (default): events after cursor `since` (else the last `limit`). view=items: derived item states. Filter by item, lane, status. The header has the cursor to pass as `since` next time and, when the ledger declares rows, `rows_open=N/M` (acceptance rows still open of those open at baseline), `last_row_close`, `rows_closed_1h`, and `ROW-STALL Nm` when no row has closed for too long: activity is not progress.",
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
			let rows: Rows | undefined;
			let warn = "";
			try {
				rows = loadRows(rowsPathFor(ledger.path));
			} catch (e) {
				warn = `! ${(e as Error).message}\n`;
			}
			const read = readView(name, ledger, {
				view: params.view === "items" ? "items" : "events",
				item: params.item === undefined ? undefined : item(params.item),
				lane: params.lane,
				status: params.status,
				by: params.by,
				since: typeof params.since === "number" ? params.since : undefined,
				limit: typeof params.limit === "number" ? params.limit : undefined,
			}, rows, { now: now(), stallMinutes: cfg.rowStallMinutes });
			return text(warn + read.text, { ledger: name, cursor: read.cursor });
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
		const loaded = resolveConfig(opts.configPath, env);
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
			let stall = "";
			try {
				const rows = loadRows(rowsPathFor(ledger.path));
				const p = rows ? pace(deriveAcceptance(rows, states.values(), ledger.events), ledger.events, now(), cfg.rowStallMinutes) : undefined;
				if (p?.stalled !== undefined) stall = ` ROW-STALL ${p.stalled}m`;
			} catch {
				// a malformed declaration is reported by ledger_read; a wake still goes out
			}
			const touched = [...new Set(fresh.map((e) => e.item).filter((i): i is string => !!i))].slice(0, MAX_WAKE);
			const over = fresh.length - MAX_WAKE;
			blocks.push(
				[
					`tattle: ${opened.name} +${fresh.length} cursor=${ledger.lines}${stall}`,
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
		const loaded = resolveConfig(opts.configPath, env);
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
		const loaded = resolveConfig(opts.configPath, env);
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
			const loaded = resolveConfig(opts.configPath, env);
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
