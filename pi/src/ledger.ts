// The ledger itself: an append-only JSONL file of events, the item states derived
// from it, and the terse text the tools hand back to the model.
//
// Pure Node, no pi imports, so the protocol can be tested (and reused) without a
// running agent.
import { closeSync, constants, fstatSync, fsyncSync, openSync, readSync, statSync, writeSync } from "node:fs";
import { deriveAcceptance, formatAcceptance, openFamilies, pace, type OpenFamilies, type Rows } from "./rows.ts";

/** Events this protocol writes. Anything else in a ledger is read and shown, never derived from. */
export const ORCHESTRATOR_EVENTS = ["queued", "integrated", "discarded", "unblocked"] as const;
export const WORKER_EVENTS = ["claimed", "checkpoint", "discovered", "blocked", "released"] as const;
export const EVENTS = [...ORCHESTRATOR_EVENTS, ...WORKER_EVENTS] as const;
export type EventName = (typeof EVENTS)[number];

/** Derived item states, in the order the items view lists them (most urgent first). */
export const STATUSES = ["blocked", "review", "claimed", "ready", "waiting", "integrated", "discarded"] as const;
export type Status = (typeof STATUSES)[number];
/** Statuses an item leaves only by being re-queued; views leave them out unless asked for. */
export const TERMINAL: readonly Status[] = ["integrated", "discarded"];

/**
 * Version of the line format tattle writes (the `v` key on every line). Within a
 * version, changes are additive only: new optional keys, new event names. Renaming
 * or removing a key, or changing what one means, bumps it. Lines without `v` are
 * the ad-hoc pre-tattle format, read through the aliases in `normalize`.
 */
export const SCHEMA_VERSION = 1;

/** Who a blocker is waiting on: the orchestrator can resolve it, or only the human owner can. */
export const AWAITS = ["orchestrator", "owner"] as const;
export type Awaits = (typeof AWAITS)[number];

/** One ledger line, normalised. `seq` is the 1-based line number: the cursor unit. */
export interface LedgerEvent {
	seq: number;
	/** Schema version of the line; 0 for pre-tattle lines without `v`. */
	v: number;
	ts: string;
	by: string;
	event: string;
	item?: string;
	command_id?: string;
	payload_hash?: string;
	lane?: string;
	depends?: string[];
	done?: string;
	worktree?: string;
	/** On `queued`: the acceptance rows the item advances. */
	rows?: string[];
	branch?: string;
	/** On `claimed`: the commit the worker starts from (full `git rev-parse HEAD`). */
	base?: string;
	sha?: string;
	evidence?: string;
	receipt?: string;
	closes?: string[];
	note?: string;
	blocker?: string;
	next?: string;
	awaits?: Awaits;
	suggest?: string;
	/** On `discarded`: the item that absorbed or replaced it. */
	superseded_by?: string;
}

/** Where an event sits in the ledger, for linking back to it. */
export interface Stamp {
	seq: number;
	ts: string;
	by: string;
}

export interface Checkpoint extends Stamp {
	sha?: string;
	evidence?: string;
	receipt?: string;
	branch?: string;
	closes: string[];
}

export interface Integration extends Stamp {
	sha?: string;
	evidence?: string;
	closes: string[];
}

export interface Block extends Stamp {
	blocker: string;
	next?: string;
	awaits: Awaits;
}

/** The orchestrator dropped the item: obsolete, out of scope, or absorbed by `superseded_by`. */
export interface Discard extends Stamp {
	reason: string;
	superseded_by?: string;
}

export interface Discovery extends Stamp {
	note: string;
	suggest?: string;
}

/**
 * The derived state of one item: what `derive` returns and `tattlectl state` prints.
 * Same stability rule as the line format: additive within SCHEMA_VERSION.
 */
export interface ItemState {
	id: string;
	status: Status;
	/** False for items that only ever appeared through worker events (never queued). */
	queued: boolean;
	lane?: string;
	depends: string[];
	/** Dependencies not yet integrated; empty unless status is waiting. */
	unmet: string[];
	done?: string;
	worktree?: string;
	/** Acceptance rows the item advances, from the latest `queued` that names them. */
	rows: string[];
	/** The worker holding the item (claimed, or blocked without releasing). */
	holder?: string;
	branch?: string;
	/** The commit the latest claim started from. */
	base?: string;
	/** Latest sha: of the last checkpoint, or of the integration. */
	sha?: string;
	/** Checkpoints since the item was last queued or integrated. */
	pending: number;
	/** Every checkpoint, oldest first (across re-queues). */
	checkpoints: Checkpoint[];
	/** The latest integration, if any. */
	integrated?: Integration;
	/** Present exactly when status is blocked. */
	block?: Block;
	/** Present exactly when status is discarded. */
	discarded?: Discard;
	/** Every label closed by its checkpoints and integrations, first-seen order. */
	closes: string[];
	discovered: Discovery[];
	firstSeq: number;
	lastSeq: number;
	/** ts of the last event on the item. */
	updated: string;
	/** Work was done on it: a checkpoint, a commit, a closed row. A bare claim and release is not progress. */
	hasProgress: boolean;
	/** Open, unheld, and has progress: started work to finish before starting anything new. */
	resumable: boolean;
	/** How actionable it is now (see `actionability`); higher first. 0 for integrated and discarded items. */
	score: number;
	/** Open, unheld and at the bottom of the stack: untouched for 120 lines holding nothing up, or scored under 10. */
	stale: boolean;
	/**
	 * Against the ledger's burndown list, when it declares one and the item is live: `direct` names an open
	 * row, `enabling` is what such an item depends on, `unmapped` is neither: a side quest.
	 */
	burndown?: Burnt;
}

export type Burnt = "direct" | "enabling" | "unmapped";

/** A ledger's burndown list as ranking reads it: its rows still open, and whether closing them has stalled. */
export interface Burndown {
	open: ReadonlySet<string>;
	stalled: boolean;
	families?: OpenFamilies;
}

/** Field order for rendering events: identity first, then evidence. */
const FIELDS: [keyof LedgerEvent, string][] = [
	["lane", "lane"],
	["depends", "deps"],
	["rows", "rows"],
	["branch", "branch"],
	["base", "base"],
	["sha", "sha"],
	["evidence", "ev"],
	["receipt", "rcpt"],
	["closes", "closes"],
	["superseded_by", "superseded_by"],
	["blocker", "blk"],
	["next", "next"],
	["awaits", "awaits"],
	["suggest", "new"],
	["note", "note"],
	["done", "done"],
	["worktree", "wt"],
];

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

function str(v: unknown): string | undefined {
	if (typeof v === "string") return v;
	if (typeof v === "number" || typeof v === "boolean") return String(v);
	return undefined;
}

function strs(v: unknown): string[] | undefined {
	if (Array.isArray(v)) return v.map(str).filter((s): s is string => s !== undefined && s !== "");
	const s = str(v);
	return s ? [s] : undefined;
}

/**
 * Normalise one parsed line. Accepts the ad-hoc shapes earlier ledgers used
 * (`id`, `depends-on`, `done-criteria`, `rows_closed`, and `label` for the one row
 * a queued item advances) so an existing ledger reads the same as one this
 * extension wrote.
 */
export function normalize(seq: number, raw: Record<string, unknown>): LedgerEvent {
	const ev: LedgerEvent = {
		seq,
		v: typeof raw.v === "number" && Number.isInteger(raw.v) ? raw.v : 0,
		ts: str(raw.ts) ?? "",
		by: str(raw.by) ?? "?",
		event: str(raw.event) ?? "?",
	};
	const set = <K extends keyof LedgerEvent>(k: K, v: LedgerEvent[K] | undefined) => {
		if (v !== undefined && !(Array.isArray(v) && v.length === 0 && k !== "depends")) ev[k] = v;
	};
	set("item", str(raw.item) ?? str(raw.id));
	set("command_id", str(raw.command_id));
	set("payload_hash", str(raw.payload_hash));
	set("lane", str(raw.lane));
	set("depends", strs(raw.depends ?? raw["depends-on"]));
	set("done", str(raw.done ?? raw["done-criteria"]));
	set("worktree", str(raw.worktree));
	set("rows", strs(raw.rows ?? (raw.v === undefined && raw.event === "queued" ? raw.label : undefined)));
	set("branch", str(raw.branch));
	set("base", str(raw.base));
	set("sha", str(raw.sha));
	set("evidence", str(raw.evidence));
	set("receipt", str(raw.receipt));
	set("closes", strs(raw.closes ?? raw.rows_closed));
	set("note", str(raw.note));
	set("blocker", str(raw.blocker));
	set("next", str(raw.next));
	const awaits = str(raw.awaits);
	set("awaits", (AWAITS as readonly string[]).includes(awaits ?? "") ? (awaits as Awaits) : undefined);
	set("suggest", str(raw.suggest));
	set("superseded_by", str(raw.superseded_by));
	return ev;
}

function parseObject(text: string): Record<string, unknown> | undefined {
	try {
		const v = JSON.parse(text);
		return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Parse one line. If it is not JSON, it may be a torn foreign write with a whole
 * event glued on after it (`{"ts":"…","by":"x","eve{"ts":…}`): recover the last
 * embedded object that starts like an event.
 */
export function parseLine(line: string): Record<string, unknown> | undefined {
	const whole = parseObject(line);
	if (whole) return whole;
	for (let i = line.lastIndexOf("{"); i > 0; i = line.lastIndexOf("{", i - 1)) {
		if (!/^\{\s*"(ts|event|by)"/.test(line.slice(i))) continue;
		const tail = parseObject(line.slice(i));
		if (tail) return tail;
	}
	return undefined;
}

/**
 * An incrementally-read view of one ledger file. Only complete lines count: a
 * trailing line without its newline is a write still in flight and is picked up
 * on the next refresh. Lines that are not JSON objects still take a sequence
 * number (so cursors match `wc -l`) but produce no event.
 */
export class Ledger {
	readonly path: string;
	events: LedgerEvent[] = [];
	/** Number of complete lines read: the cursor value of the end of the file. */
	lines = 0;
	bad = 0;
	private offset = 0;
	private ino = -1;

	constructor(path: string) {
		this.path = path;
	}

	/** Re-read whatever was appended since the last refresh. Missing file = empty ledger. */
	refresh(): this {
		let size: number;
		let ino: number;
		try {
			const st = statSync(this.path);
			size = st.size;
			ino = st.ino;
		} catch {
			this.reset();
			return this;
		}
		if (ino !== this.ino || size < this.offset) {
			this.reset(); // replaced or truncated: start over rather than read garbage
			this.ino = ino;
		}
		if (size === this.offset) return this;
		const fd = openSync(this.path, "r");
		let buf: Buffer;
		try {
			buf = Buffer.alloc(size - this.offset);
			let got = 0;
			while (got < buf.length) {
				const n = readSync(fd, buf, got, buf.length - got, this.offset + got);
				if (n === 0) break;
				got += n;
			}
			buf = buf.subarray(0, got);
		} finally {
			closeSync(fd);
		}
		const end = buf.lastIndexOf(0x0a);
		if (end < 0) return this;
		const text = buf.subarray(0, end).toString("utf8");
		this.offset += end + 1;
		for (const line of text.split("\n")) {
			this.lines += 1;
			if (!line.trim()) continue;
			const raw = parseLine(line);
			if (raw) this.events.push(normalize(this.lines, raw));
			else this.bad += 1;
		}
		return this;
	}

	since(cursor: number): LedgerEvent[] {
		// events are seq-ordered; scan from the end since callers mostly want the tail
		let i = this.events.length;
		while (i > 0 && this.events[i - 1].seq > cursor) i--;
		return this.events.slice(i);
	}

	private reset() {
		this.events = [];
		this.lines = 0;
		this.bad = 0;
		this.offset = 0;
		this.ino = -1;
	}
}

// ---------------------------------------------------------------------------
// Deriving item states
// ---------------------------------------------------------------------------

type Phase = "open" | "claimed" | "blocked" | "review" | "integrated" | "discarded";

interface Acc extends Omit<ItemState, "status" | "unmet" | "hasProgress" | "resumable" | "score" | "stale"> {
	phase: Phase;
	/** Every event naming the item, for the churn penalty. */
	touches: number;
	/** Who wrote its latest `queued`. */
	queuedBy?: string;
}

const stamp = (ev: LedgerEvent): Stamp => ({ seq: ev.seq, ts: ev.ts, by: ev.by });

/**
 * Fold the event stream into one state per item. The machine:
 *
 *   queued      → open (ready if every dependency is integrated, else waiting);
 *                 a re-queue of a live item only updates its metadata, of an
 *                 integrated item reopens it, of an unheld blocked item unblocks it
 *   claimed     → claimed by `by` (clears any block)
 *   checkpoint  → claimed (records the checkpoint, counts it pending)
 *   blocked     → blocked, until the next claim, queue or integration
 *   released    → review if checkpoints are pending, blocked stays blocked, else open
 *   integrated  → integrated (terminal until re-queued)
 *   discarded   → discarded (terminal until re-queued); what depended on it depends on its
 *                 `superseded_by` instead, or, with none, no longer waits on it
 *   discovered  → no state change; recorded on the item it was found under
 *
 * Claims, checkpoints and blocks on an item that was never queued create it
 * (queued=false); a discovery or release on an unknown item does not.
 */
export function derive(events: LedgerEvent[], burndown?: Burndown): Map<string, ItemState> {
	const acc = new Map<string, Acc>();
	const get = (ev: LedgerEvent, create: boolean): Acc | undefined => {
		const id = ev.item;
		if (!id) return undefined;
		let a = acc.get(id);
		if (!a && create) {
			a = {
				id,
				phase: "open",
				queued: false,
				depends: [],
				rows: [],
				pending: 0,
				checkpoints: [],
				closes: [],
				discovered: [],
				firstSeq: ev.seq,
				lastSeq: ev.seq,
				updated: ev.ts,
				touches: 0,
			};
			acc.set(id, a);
		}
		if (a) {
			a.lastSeq = ev.seq;
			a.updated = ev.ts;
			a.touches += 1;
		}
		return a;
	};
	const close = (a: Acc, labels: string[] | undefined) => {
		for (const l of labels ?? []) if (!a.closes.includes(l)) a.closes.push(l);
	};
	for (const ev of events) {
		switch (ev.event) {
			case "queued": {
				const a = get(ev, true)!;
				a.queued = true;
				a.queuedBy = ev.by;
				if (ev.lane !== undefined) a.lane = ev.lane;
				if (ev.depends !== undefined) a.depends = ev.depends;
				if (ev.done !== undefined) a.done = ev.done;
				if (ev.worktree !== undefined) a.worktree = ev.worktree;
				if (ev.rows !== undefined) a.rows = ev.rows;
				if (a.phase === "integrated" || a.phase === "discarded") {
					a.phase = "open";
					a.pending = 0;
				}
				if (a.phase === "blocked" && !a.holder) {
					a.phase = "open";
					a.block = undefined;
				}
				break;
			}
			case "claimed": {
				const a = get(ev, true)!;
				a.phase = "claimed";
				a.holder = ev.by;
				a.block = undefined;
				if (ev.branch) a.branch = ev.branch;
				a.base = ev.base; // each claim starts from its own commit (none on pre-tattle lines)
				break;
			}
			case "checkpoint": {
				const a = get(ev, true)!;
				if (a.phase !== "claimed") {
					a.phase = "claimed";
					a.holder ??= ev.by;
					a.block = undefined;
				}
				a.pending += 1;
				if (ev.sha) a.sha = ev.sha;
				if (ev.branch) a.branch = ev.branch;
				a.checkpoints.push({
					...stamp(ev),
					sha: ev.sha,
					evidence: ev.evidence,
					receipt: ev.receipt,
					branch: ev.branch,
					closes: ev.closes ?? [],
				});
				close(a, ev.closes);
				break;
			}
			case "blocked": {
				const a = get(ev, true)!;
				a.phase = "blocked";
				a.holder ??= ev.by;
				a.block = {
					...stamp(ev),
					blocker: ev.blocker ?? ev.note ?? "",
					next: ev.next,
					awaits: ev.awaits ?? "orchestrator",
				};
				break;
			}
			case "unblocked": {
				const a = get(ev, false);
				if (a?.phase !== "blocked") break;
				a.phase = a.pending > 0 ? "review" : "open";
				a.holder = undefined;
				a.block = undefined;
				break;
			}
			case "released": {
				const a = get(ev, false);
				if (!a) break;
				a.holder = undefined;
				if (a.phase === "claimed") a.phase = a.pending > 0 ? "review" : "open";
				break;
			}
			case "integrated": {
				const a = get(ev, true)!;
				a.phase = "integrated";
				a.holder = undefined;
				a.block = undefined;
				a.pending = 0;
				if (ev.sha) a.sha = ev.sha;
				a.integrated = { ...stamp(ev), sha: ev.sha, evidence: ev.evidence, closes: ev.closes ?? [] };
				close(a, ev.closes);
				break;
			}
			case "discarded": {
				const a = get(ev, false);
				if (!a) break;
				a.phase = "discarded";
				a.holder = undefined;
				a.block = undefined;
				a.pending = 0;
				a.discarded = { ...stamp(ev), reason: ev.note ?? "", superseded_by: ev.superseded_by };
				break;
			}
			case "discovered": {
				const a = get(ev, false);
				if (a) a.discovered.push({ ...stamp(ev), note: ev.note ?? "", suggest: ev.suggest });
				break;
			}
			default:
				break; // coordination notes etc. are shown, never derived from
		}
	}
	// A dependency is met when it landed, or was discarded with nothing to supersede it; one discarded
	// for a successor is the successor's to meet.
	const resolve = (dep: string, self: string, seen: Set<string>): { met: boolean; id: string; seq: number } => {
		const d = acc.get(dep);
		if (d?.phase === "integrated") return { met: true, id: dep, seq: d.integrated?.seq ?? 0 };
		if (d?.phase === "discarded") {
			const next = d.discarded?.superseded_by;
			if (next && next !== self && !seen.has(next)) return resolve(next, self, seen.add(dep));
			return { met: true, id: dep, seq: d.discarded?.seq ?? 0 };
		}
		return { met: false, id: dep, seq: 0 };
	};
	const unmetOf = new Map<string, string[]>();
	const landedOf = new Map<string, number>();
	for (const a of acc.values()) {
		const deps = a.depends.map((d) => resolve(d, a.id, new Set()));
		unmetOf.set(a.id, [...new Set(deps.filter((d) => !d.met).map((d) => d.id))]);
		landedOf.set(a.id, Math.max(0, ...deps.filter((d) => d.met).map((d) => d.seq)));
	}
	const cursor = events.length ? events[events.length - 1].seq : 0;
	const fanout = unblocks(acc, unmetOf);
	const burnt = burndown ? classify(acc, burndown) : new Map<string, Burnt>();
	const out = new Map<string, ItemState>();
	for (const a of acc.values()) {
		const { phase, touches, queuedBy, discarded, ...rest } = a;
		const unmet = unmetOf.get(a.id)!;
		const status: Status = phase === "open" ? (unmet.length ? "waiting" : "ready") : phase;
		const hasProgress = a.pending > 0 || a.checkpoints.length > 0 || Boolean(a.sha) || a.closes.length > 0;
		const terminal = TERMINAL.includes(status);
		const resumable = hasProgress && !terminal && status !== "claimed";
		const kind = terminal ? undefined : burnt.get(a.id);
		const rank = terminal
			? { score: 0, age: 0, holds: 0 }
			: actionability({ item: a, unmet, landed: landedOf.get(a.id)!, cursor, touches, queuedBy, hasProgress, fanout: fanout.get(a.id) });
		if (kind) {
			// Coupled loosely, many to one, to the burndown list: the pressure on a side quest doubles in a stall.
			const hits = a.rows.filter((r) => burndown!.open.has(r)).length;
			rank.score += kind === "direct" ? 25 + 3 * Math.min(hits, 5) : kind === "enabling" ? 15 : burndown!.stalled ? -30 : -15;
			if (kind === "direct" && burndown!.families) rank.score += completionBoost(a.rows, burndown!.families);
			rank.score = Math.round(rank.score * 10) / 10;
		}
		const stale = !terminal && status !== "claimed" && !a.holder && ((rank.age > 120 && rank.holds === 0) || rank.score < 10);
		out.set(a.id, {
			...rest,
			...(status === "discarded" ? { discarded } : {}),
			status,
			unmet: status === "waiting" ? unmet : [],
			hasProgress,
			resumable,
			score: rank.score,
			stale,
			...(kind ? { burndown: kind } : {}),
		});
	}
	return out;
}

// ---------------------------------------------------------------------------
// Ranking: how actionable an item is now
// ---------------------------------------------------------------------------

/** Lane tokens that mark an item urgent. */
const URGENT_LANE = /(^|[^a-z0-9])(p0|urgent|blocker|hygiene|hotfix)([^a-z0-9]|$)/i;
/** Writers whose `queued` is the human's: a slip from the director or owner is urgent. */
const URGENT_BY = new Set(["director", "owner"]);

/** Each live item against the burndown list: naming an open row, an ancestor of one that does, or neither. */
function classify(acc: Map<string, Acc>, burndown: Burndown): Map<string, Burnt> {
	const live = [...acc.values()].filter((a) => a.phase !== "integrated" && a.phase !== "discarded");
	const out = new Map<string, Burnt>();
	const stack = live.filter((a) => a.rows.some((r) => burndown.open.has(r))).map((a) => a.id);
	for (const id of stack) out.set(id, "direct");
	while (stack.length) {
		for (const dep of acc.get(stack.pop()!)?.depends ?? []) {
			if (out.has(dep) || !live.some((a) => a.id === dep)) continue;
			out.set(dep, "enabling");
			stack.push(dep);
		}
	}
	for (const a of live) if (!out.has(a.id)) out.set(a.id, "unmapped");
	return out;
}

/** The burndown list a ledger's declared rows make: those open at baseline and not landed, and whether closing them has stalled. */
export function burndownFor(rows: Rows, events: LedgerEvent[], clock?: { now: Date; stallMinutes: number }): Burndown {
	const a = deriveAcceptance(rows, derive(events).values(), events);
	const openRows = a.rows.filter((r) => r.open && r.state !== "landed");
	return {
		open: new Set(openRows.map((r) => r.label)),
		families: openFamilies(openRows),
		stalled: clock ? pace(a, events, clock.now, clock.stallMinutes).stalled !== undefined : false,
	};
}

/** Give each item the strongest completion opportunity across the open families it advances. */
function completionBoost(rows: string[], families: OpenFamilies): number {
	const covered = new Map<string, number>();
	for (const label of new Set(rows)) {
		const family = families.familyByLabel.get(label);
		if (family) covered.set(family, (covered.get(family) ?? 0) + 1);
	}
	let boost = 0;
	for (const [family, count] of covered) {
		const open = families.familyOpen.get(family)!;
		if (count === open || open <= 5) return 25;
		boost = Math.max(boost, open <= 25 ? 15 : open <= 75 ? 8 : 0);
	}
	return boost;
}

/** Per item, how many live items it alone holds up, and how many it holds up with others. */
function unblocks(acc: Map<string, Acc>, unmetOf: Map<string, string[]>): Map<string, { sole: number; shared: number }> {
	const out = new Map<string, { sole: number; shared: number }>();
	for (const a of acc.values()) {
		if (a.phase === "integrated" || a.phase === "discarded") continue;
		const unmet = unmetOf.get(a.id)!;
		for (const d of unmet) {
			const f = out.get(d) ?? { sole: 0, shared: 0 };
			if (unmet.length === 1) f.sole += 1;
			else f.shared += 1;
			out.set(d, f);
		}
	}
	return out;
}

/**
 * One continuous scale for every live item, highest first. The dependency graph is a hypothesis, not a
 * wall: an unmet dependency discounts an item rather than hiding it, so a recent, urgent or half-done
 * item still surfaces. In points:
 *
 *   recency      0..25   by age since its last event, or since a dependency of it landed (or was
 *                       discarded) if later
 *   urgency      +25     queued by the director or owner, or in a p0/urgent/blocker/hygiene/hotfix lane
 *   resumption   +24..36 it has progress (+3 a checkpoint, up to 4), unless it is old and blocks nothing
 *   dependencies +15 with none unmet, else -6 per unmet (up to 3); +15 when one landed in the last
 *                60 lines and none is unmet (+8 if others still are); +10 per live item it alone
 *                holds up and +6 per one it holds up with others (up to 36)
 *   churn        -0..35  events beyond its checkpoints that never landed anything
 *   staleness    -0..35  past 120 lines untouched, when it holds nothing up
 */
function actionability(x: {
	item: Acc;
	unmet: string[];
	/** The latest line at which one of its dependencies was met. */
	landed: number;
	cursor: number;
	touches: number;
	queuedBy?: string;
	hasProgress: boolean;
	fanout?: { sole: number; shared: number };
}): { score: number; age: number; holds: number } {
	const { item, unmet, cursor, landed } = x;
	const age = Math.max(0, cursor - Math.max(item.lastSeq, landed));
	const fan = x.fanout ?? { sole: 0, shared: 0 };
	const holds = fan.sole + fan.shared;
	const ckpts = Math.min(item.checkpoints.length, 4);
	let score = 25 * Math.max(0, 1 - age / 100);
	if (URGENT_BY.has((x.queuedBy ?? "").replace(/^@/, "")) || URGENT_LANE.test(item.lane ?? "")) score += 25;
	if (x.hasProgress && (age <= 150 || holds > 0)) score += 24 + 3 * ckpts;
	score += unmet.length ? -6 * Math.min(unmet.length, 3) : 15;
	if (landed > 0 && cursor - landed <= 60) score += unmet.length ? 8 : 15;
	score += Math.min(36, 10 * fan.sole + 6 * fan.shared);
	score -= Math.min(35, 1.5 * Math.max(0, x.touches - 2 * item.checkpoints.length - 3));
	if (holds === 0) score -= Math.min(35, Math.max(0, age - 120) / 6);
	return { score: Math.round(score * 10) / 10, age, holds };
}

/**
 * One line naming the stale items at the bottom of the stack, lowest first, when there are at least
 * three of them: started-and-forgotten or superseded work that only `ledger_discard` clears.
 */
export function hygieneNudge(states: Map<string, ItemState>): string | undefined {
	const stale = [...states.values()].filter((st) => st.stale).sort((a, b) => a.score - b.score || a.firstSeq - b.firstSeq);
	if (stale.length < 3) return undefined;
	const named = stale.slice(0, 6).map((st) => st.id);
	const more = stale.length > named.length ? `, +${stale.length - named.length} more` : "";
	return (
		`! Tree hygiene: ${stale.length} stale open items sit at the bottom of the stack (${named.join(", ")}${more}). ` +
		"Call ledger_discard({items: [...], reason, superseded_by?}) to prune obsolete or subsumed work."
	);
}

// ---------------------------------------------------------------------------
// Overlap: one piece of work queued twice
// ---------------------------------------------------------------------------

const STOPWORDS = new Set(
	"the and for with from into onto out once its it's that this then than are was were has have had not but all any each per via can may must should when where which who what why how our your their them they there here only also more most less very just into over under upon about after before again until while".split(
		" ",
	),
);

/** Normalised words of an item: lower case, no stopwords or short words, a crude suffix strip. */
export function tokens(text: string): Set<string> {
	const out = new Set<string>();
	for (const raw of text.toLowerCase().split(/[^a-z0-9]+/)) {
		if (raw.length < 3 || STOPWORDS.has(raw)) continue;
		const stem = raw.replace(/(ing|ed|es|s|e)$/, "");
		out.add(stem.length >= 4 ? stem : raw);
	}
	return out;
}

const prs = (text: string) => new Set([...text.matchAll(/#(\d{2,})\b/g)].map((m) => `#${m[1]}`));

export interface Overlap {
	id: string;
	done?: string;
	/** What they share: a pull request, acceptance rows, or how alike their words are. */
	why: string;
	jaccard: number;
}

/**
 * Open items a candidate `queued` repeats. A duplicate shares a pull request or acceptance rows with
 * one, or its words (id and done) overlap by a Jaccard index of 0.45 (0.55 when it edits an item
 * already queued); 0.28 and above is only similar. Fewer than two shared words is no overlap. Landed, discarded and `exclude`d items, and the
 * item itself, are never compared.
 */
export function findOverlaps(
	states: Map<string, ItemState>,
	cand: { item: string; done: string; note?: string; rows?: string[] },
	exclude: string[] = [],
): { duplicates: Overlap[]; similar: Overlap[] } {
	const strong = states.get(cand.item)?.queued ? 0.55 : 0.45;
	const words = tokens(`${cand.item} ${cand.done}`);
	const pulls = prs(`${cand.done} ${cand.note ?? ""}`);
	const duplicates: Overlap[] = [];
	const similar: Overlap[] = [];
	for (const st of states.values()) {
		if (st.id === cand.item || TERMINAL.includes(st.status) || exclude.includes(st.id)) continue;
		const theirs = tokens(`${st.id} ${st.done ?? ""}`);
		const both = [...words].filter((w) => theirs.has(w)).length;
		// one shared word is a coincidence, whatever the index of two short items says
		const jaccard = both >= 2 ? both / (words.size + theirs.size - both) : 0;
		const pr = [...prs(st.done ?? "")].filter((n) => pulls.has(n));
		const rows = st.rows.filter((r) => cand.rows?.includes(r));
		const why = pr.length ? pr.join(",") : rows.length ? `rows=${rows.join(",")}` : `${Math.round(jaccard * 100)}% alike`;
		const match = { id: st.id, done: st.done, why, jaccard };
		if (pr.length || rows.length || jaccard >= strong) duplicates.push(match);
		else if (jaccard >= 0.28) similar.push(match);
	}
	const order = (a: Overlap, b: Overlap) => b.jaccard - a.jaccard;
	return { duplicates: duplicates.sort(order), similar: similar.sort(order) };
}

/**
 * Check a discard of `items` (for `superseded_by`) against the ledger, and return the lines to append:
 * each item must be known and not already terminal; a successor must be known, live or landed, and not
 * among those discarded.
 */
export function discardLines(
	states: Map<string, ItemState>,
	items: string[],
	reason: string,
	supersededBy?: string,
): Record<string, unknown>[] {
	if (!items.length) throw new Error("name an item, or items, to discard");
	if (!reason.trim()) throw new Error("reason is required: why the work is dropped");
	for (const id of items) {
		const st = states.get(id);
		if (!st) throw new Error(`no item ${id} on this ledger`);
		if (st.status === "integrated") throw new Error(`${id} is integrated at ${shortSha(st.sha) ?? "?"}; landed work is not discarded`);
		if (st.status === "discarded") throw new Error(`${id} is already discarded`);
	}
	if (supersededBy !== undefined) {
		const next = states.get(supersededBy);
		if (!next) throw new Error(`superseded_by: no item ${supersededBy} on this ledger`);
		if (items.includes(supersededBy)) throw new Error(`superseded_by: ${supersededBy} is itself being discarded`);
		if (next.status === "discarded") throw new Error(`superseded_by: ${supersededBy} is discarded`);
	}
	return items.map((item) => ({ event: "discarded", item, note: reason, superseded_by: supersededBy }));
}

/** Highest score first; ties in order of first appearance. */
export const byActionability = (a: ItemState, b: ItemState): number => b.score - a.score || a.firstSeq - b.firstSeq;

// ---------------------------------------------------------------------------
// Rendering (terse is the point)
// ---------------------------------------------------------------------------

/** Collapse whitespace and cap length: every free-text field is one line. */
export function oneLine(s: string, max: number): string {
	const t = s.replace(/\s+/g, " ").trim();
	return t.length > max ? `${t.slice(0, Math.max(0, max - 1))}…` : t;
}

function val(v: string, max: number): string {
	const t = oneLine(v, max);
	return /^[^\s"=]+$/.test(t) ? t : JSON.stringify(t);
}

/** `2026-11-08T08:24:00Z` → `11-08 08:24`; anything unparseable is shown as-is. */
export function shortTs(ts: string): string {
	const m = /^\d{4}-(\d\d-\d\d)T(\d\d:\d\d)/.exec(ts);
	return m ? `${m[1]} ${m[2]}` : ts || "?";
}

export function shortSha(sha: string | undefined): string | undefined {
	return sha && /^[0-9a-f]{12,}$/i.test(sha) ? sha.slice(0, 10) : sha;
}

/** `#130 11-08 08:24 integrate-door checkpoint integrate:ba9e2ee8 sha=31798fb ev="…"` */
export function formatEvent(ev: LedgerEvent, max = 160): string {
	const parts = [`#${ev.seq}`, shortTs(ev.ts), ev.by, ev.event];
	if (ev.item) parts.push(ev.item);
	for (const [k, label] of FIELDS) {
		const v = ev[k];
		if (v === undefined || (k === "awaits" && v === "orchestrator")) continue;
		if (k === "sha" || k === "base") parts.push(`${label}=${shortSha(v as string)}`);
		else if (Array.isArray(v)) parts.push(`${label}=${v.length ? v.map((x) => val(x, max)).join(",") : "-"}`);
		else parts.push(`${label}=${val(String(v), max)}`);
	}
	return parts.join(" ");
}

/** `source-grid-policy waiting lane=source unmet=source-capsule-contact` */
export function formatItem(it: ItemState, full = false): string {
	const max = full ? 4000 : 120;
	const parts = [it.id, it.status];
	if (it.resumable) parts.push("resumable");
	if (it.burndown === "unmapped") parts.push("unmapped");
	if (it.holder) parts.push(`@${it.holder}`);
	if (it.lane) parts.push(`lane=${it.lane}`);
	if (!it.queued) parts.push("unqueued");
	if (it.rows.length) parts.push(full ? `rows=${it.rows.join(",")}` : `rows=${it.rows.length}`);
	if (it.sha) parts.push(`sha=${shortSha(it.sha)}`);
	if (it.pending && it.status !== "integrated") parts.push(`ckpts=${it.pending}`);
	if (it.unmet.length) parts.push(`unmet=${it.unmet.join(",")}`);
	if (it.block) {
		parts.push(`blk=${val(it.block.blocker || "-", max)}`);
		if (it.block.awaits === "owner") parts.push("awaits=owner");
	}
	if (it.discarded?.superseded_by) parts.push(`superseded_by=${it.discarded.superseded_by}`);
	if (it.discovered.length) parts.push(`found=${it.discovered.length}`);
	if (full) {
		if (it.discarded) parts.push(`reason=${val(it.discarded.reason || "-", max)}`);
		if (it.closes.length) parts.push(`closes=${it.closes.join(",")}`);
		if (it.branch) parts.push(`branch=${it.branch}`);
		if (it.base) parts.push(`base=${it.base}`);
		if (it.depends.length) parts.push(`deps=${it.depends.join(",")}`);
		if (it.worktree) parts.push(`wt=${it.worktree}`);
		if (it.done) parts.push(`done=${val(it.done, max)}`);
	}
	return parts.join(" ");
}

/**
 * `waiting=98 ready=8 claimed=3 …` in status order, zero counts omitted; `integrated=N omitted` for each
 * status the view below it leaves out.
 */
export function formatCounts(items: Iterable<ItemState>, omitted: readonly Status[] = []): string {
	const n = new Map<Status, number>();
	for (const it of items) n.set(it.status, (n.get(it.status) ?? 0) + 1);
	const parts = STATUSES.filter((s) => n.get(s)).map((s) => `${s}=${n.get(s)}${omitted.includes(s) ? " omitted" : ""}`);
	return parts.length ? parts.join(" ") : "no items";
}

/** What `ledger_read` (and `tattlectl items|log|show`) is asked for. */
export interface ReadParams {
	view?: "events" | "items";
	/** Show only this item, in full. */
	item?: string;
	lane?: string;
	status?: string;
	by?: string;
	/** Cursor: only events after this line. */
	since?: number;
	limit?: number;
}

/**
 * The terse read view agents get from `ledger_read` and people get from
 * `tattlectl`: one header line (`<name> cursor=N <counts>`, plus
 * `rows_open=N/M … last_row_close=… rows_closed_1h=N [ROW-STALL Nm]` when the
 * ledger declares acceptance rows), then one line per
 * event or item. Returns the cursor to read from next.
 */
export function readView(
	name: string,
	ledger: Ledger,
	params: ReadParams,
	rows?: Rows,
	/** With rows: the clock and stall threshold for `last_row_close=… rows_closed_1h=… [ROW-STALL Nm]`. */
	clock?: { now: Date; stallMinutes: number },
): { text: string; cursor: number } {
	const states = derive(ledger.events, rows ? burndownFor(rows, ledger.events, clock) : undefined);
	let acc = "";
	if (rows) {
		const a = deriveAcceptance(rows, states.values(), ledger.events);
		const p = clock ? { pace: pace(a, ledger.events, clock.now, clock.stallMinutes), now: clock.now } : undefined;
		acc = ` ${formatAcceptance(a, p)}`;
	}
	const view = params.view === "items" ? "items" : "events";
	const only = params.item;
	const keep = (id: string | undefined) => {
		if (only !== undefined && id !== only) return false;
		if (params.lane === undefined && params.status === undefined) return true;
		const st = id ? states.get(id) : undefined;
		if (params.lane !== undefined && st?.lane !== params.lane) return false;
		if (params.status !== undefined && st?.status !== params.status) return false;
		return true;
	};
	const full = only !== undefined;
	// Landed and discarded work is history: left out unless that item, or that status, is asked for.
	const hidden = full ? [] : TERMINAL.filter((st) => st !== params.status);
	const head = (cursor: number) =>
		`${name} cursor=${cursor} ${formatCounts(states.values(), hidden)}${acc}${ledger.bad ? ` bad_lines=${ledger.bad}` : ""}`;
	const body: string[] = [];
	if (full) {
		const st = states.get(only);
		body.push(st ? formatItem(st, true) : `${only} unknown`);
	}
	if (view === "items") {
		const limit = params.limit ?? 20;
		const rows = full
			? []
			: [...states.values()]
					.filter((st) => keep(st.id))
					.filter((st) => !hidden.includes(st.status))
					.sort(byActionability);
		for (const st of rows.slice(0, limit)) body.push(formatItem(st));
		if (rows.length > limit)
			body.push(`… ${rows.length - limit} more lower-ranked open items (pass limit or lane/status to inspect)`);
		const nudge = full ? undefined : hygieneNudge(states);
		if (nudge) body.push(nudge);
		return { text: [head(ledger.lines), ...body].join("\n"), cursor: ledger.lines };
	}
	const limit = params.limit ?? 20;
	const since = params.since;
	// Without a cursor the tail leaves landed and discarded items out; a reader following with a cursor
	// still hears that an item landed or was dropped, never the work before it.
	const landed = (e: LedgerEvent) => {
		const st = e.item ? states.get(e.item) : undefined;
		if (!st || !hidden.includes(st.status)) return false;
		return since === undefined || e.seq < (st.integrated?.seq ?? st.discarded?.seq ?? 0);
	};
	const evs = (since === undefined ? ledger.events : ledger.since(since)).filter(
		(e) => keep(e.item) && (params.by === undefined || e.by === params.by) && !landed(e),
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
	return { text: [head(cursor), ...body].join("\n"), cursor };
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/** Lines longer than this are refused: a ledger line is a pointer to evidence, not the evidence. */
export const MAX_LINE = 4096;

/**
 * Append one event as one line with a single O_APPEND write(2), so concurrent
 * writers (other pi processes, `printf >>` from a shell) never interleave within
 * a line. Symlinked ledgers are refused (O_NOFOLLOW): the configured directory is
 * the whole write surface.
 *
 * There is deliberately no "fix up a torn last line first" step: checking the
 * tail and then writing is a race against the other writers (a concurrent append
 * can be seen half-way through). A foreign writer that dies mid-line glues the
 * next event onto its fragment; the reader recovers that event (see parseLine).
 */
export function appendEvent(path: string, obj: Record<string, unknown>, opts: { create: boolean; durable?: boolean }): string {
	const line = JSON.stringify(obj);
	if (line.includes("\n")) throw new Error("internal: event serialised with a newline");
	if (Buffer.byteLength(line) > MAX_LINE) throw new Error(`event too large (> ${MAX_LINE} bytes); point at a receipt instead`);
	let flags = constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW;
	if (opts.create) flags |= constants.O_CREAT;
	let fd: number;
	try {
		fd = openSync(path, flags, 0o644);
	} catch (e) {
		const code = (e as NodeJS.ErrnoException).code;
		if (code === "ENOENT") throw new Error(`no ledger at ${path} (only queued creates one)`);
		if (code === "ELOOP") throw new Error(`refusing symlinked ledger ${path}`);
		throw e;
	}
	try {
		if (!fstatSync(fd).isFile()) throw new Error(`${path} is not a regular file`);
		const buf = Buffer.from(`${line}\n`, "utf8");
		const n = writeSync(fd, buf);
		if (n !== buf.length) throw new Error(`short write to ${path} (${n}/${buf.length} bytes)`);
		if (opts.durable) fsyncSync(fd);
	} finally {
		closeSync(fd);
	}
	return line;
}
