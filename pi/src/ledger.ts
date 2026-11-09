// The ledger itself: an append-only JSONL file of events, the item states derived
// from it, and the terse text the tools hand back to the model.
//
// Pure Node, no pi imports, so the protocol can be tested (and reused) without a
// running agent.
import { closeSync, constants, fstatSync, openSync, readSync, statSync, writeSync } from "node:fs";
import { deriveAcceptance, formatAcceptance, pace, type Rows } from "./rows.ts";

/** Events this protocol writes. Anything else in a ledger is read and shown, never derived from. */
export const ORCHESTRATOR_EVENTS = ["queued", "integrated"] as const;
export const WORKER_EVENTS = ["claimed", "checkpoint", "discovered", "blocked", "released"] as const;
export const EVENTS = [...ORCHESTRATOR_EVENTS, ...WORKER_EVENTS] as const;
export type EventName = (typeof EVENTS)[number];

/** Derived item states, in the order the items view lists them (most urgent first). */
export const STATUSES = ["blocked", "review", "claimed", "ready", "waiting", "integrated"] as const;
export type Status = (typeof STATUSES)[number];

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
	/** Every label closed by its checkpoints and integrations, first-seen order. */
	closes: string[];
	discovered: Discovery[];
	firstSeq: number;
	lastSeq: number;
	/** ts of the last event on the item. */
	updated: string;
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

type Phase = "open" | "claimed" | "blocked" | "review" | "integrated";

interface Acc extends Omit<ItemState, "status" | "unmet"> {
	phase: Phase;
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
 *   discovered  → no state change; recorded on the item it was found under
 *
 * Claims, checkpoints and blocks on an item that was never queued create it
 * (queued=false); a discovery or release on an unknown item does not.
 */
export function derive(events: LedgerEvent[]): Map<string, ItemState> {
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
			};
			acc.set(id, a);
		}
		if (a) {
			a.lastSeq = ev.seq;
			a.updated = ev.ts;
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
				if (ev.lane !== undefined) a.lane = ev.lane;
				if (ev.depends !== undefined) a.depends = ev.depends;
				if (ev.done !== undefined) a.done = ev.done;
				if (ev.worktree !== undefined) a.worktree = ev.worktree;
				if (ev.rows !== undefined) a.rows = ev.rows;
				if (a.phase === "integrated") {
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
			case "discovered": {
				const a = get(ev, false);
				if (a) a.discovered.push({ ...stamp(ev), note: ev.note ?? "", suggest: ev.suggest });
				break;
			}
			default:
				break; // coordination notes etc. are shown, never derived from
		}
	}
	const out = new Map<string, ItemState>();
	for (const a of acc.values()) {
		const { phase, ...rest } = a;
		const unmet = a.depends.filter((d) => acc.get(d)?.phase !== "integrated");
		const status: Status = phase === "open" ? (unmet.length ? "waiting" : "ready") : phase;
		out.set(a.id, { ...rest, status, unmet: status === "waiting" ? unmet : [] });
	}
	return out;
}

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
	if (it.discovered.length) parts.push(`found=${it.discovered.length}`);
	if (full) {
		if (it.closes.length) parts.push(`closes=${it.closes.join(",")}`);
		if (it.branch) parts.push(`branch=${it.branch}`);
		if (it.base) parts.push(`base=${it.base}`);
		if (it.depends.length) parts.push(`deps=${it.depends.join(",")}`);
		if (it.worktree) parts.push(`wt=${it.worktree}`);
		if (it.done) parts.push(`done=${val(it.done, max)}`);
	}
	return parts.join(" ");
}

/** `waiting=98 ready=8 claimed=3 …` in status order, zero counts omitted. */
export function formatCounts(items: Iterable<ItemState>): string {
	const n = new Map<Status, number>();
	for (const it of items) n.set(it.status, (n.get(it.status) ?? 0) + 1);
	const parts = STATUSES.filter((s) => n.get(s)).map((s) => `${s}=${n.get(s)}`);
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
	const states = derive(ledger.events);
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
	const head = (cursor: number) =>
		`${name} cursor=${cursor} ${formatCounts(states.values())}${acc}${ledger.bad ? ` bad_lines=${ledger.bad}` : ""}`;
	const body: string[] = [];
	const full = only !== undefined;
	if (full) {
		const st = states.get(only);
		body.push(st ? formatItem(st, true) : `${only} unknown`);
	}
	if (view === "items") {
		const limit = params.limit ?? 50;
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
		return { text: [head(ledger.lines), ...body].join("\n"), cursor: ledger.lines };
	}
	const limit = params.limit ?? 20;
	const since = params.since;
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
export function appendEvent(path: string, obj: Record<string, unknown>, opts: { create: boolean }): string {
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
	} finally {
		closeSync(fd);
	}
	return line;
}
