// Acceptance rows: the labels a ledger's work is measured against, and the
// burn-down derived from them.
//
// A ledger declares its rows in a sidecar next to it, `<dir>/<name>.rows.json`
// (schema/rows.v1.schema.json). The shape is the one contact-light's
// consumer-acceptance-ledger.json already has, so that file can be copied in as
// is: `{"rows": [{"label": "//pkg:test", "status": "OPEN", "family": "…"}, …]}`.
// Rows whose status is `OPEN` are the work; the rest were closed before the
// ledger started. Other keys are ignored.
//
// With rows declared, `closes` (checkpoint, integrated) and `rows` (queued) may
// only name declared labels: the tools refuse anything else, `tattlectl check`
// flags it in existing lines, and readers count only those closures.
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import type { ItemState, LedgerEvent, Stamp } from "./ledger.ts";

export interface Row {
	label: string;
	/** As declared; `OPEN` (any case) means open at baseline. */
	status: string;
	family?: string;
	open: boolean;
}

export interface Rows {
	/** Where the declaration was read from. */
	path: string;
	rows: Row[];
	byLabel: Map<string, Row>;
}

/** `<ledger>.jsonl` → `<ledger>.rows.json`. */
export function rowsPathFor(ledgerPath: string): string {
	return `${ledgerPath.replace(/\.jsonl$/, "")}.rows.json`;
}

/** Parse a declaration. Throws a one-line error on anything malformed. */
export function parseRows(text: string, path: string): Rows {
	let raw: unknown;
	try {
		raw = JSON.parse(text);
	} catch (e) {
		throw new Error(`${path}: not JSON (${(e as Error).message})`);
	}
	const list = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>).rows : undefined;
	if (!Array.isArray(list)) throw new Error(`${path}: expected {"rows": [...]}`);
	const rows: Row[] = [];
	const byLabel = new Map<string, Row>();
	list.forEach((r, i) => {
		const o = r && typeof r === "object" && !Array.isArray(r) ? (r as Record<string, unknown>) : {};
		const label = typeof o.label === "string" ? o.label : "";
		if (!LABEL.test(label)) throw new Error(`${path}: rows[${i}] needs a label (no whitespace, quotes or commas)`);
		if (typeof o.status !== "string") throw new Error(`${path}: rows[${i}] (${label}) needs a status`);
		if (byLabel.has(label)) throw new Error(`${path}: ${label} declared twice`);
		const row: Row = { label, status: o.status, open: o.status.trim().toUpperCase() === "OPEN" };
		if (typeof o.family === "string" && o.family) row.family = o.family;
		rows.push(row);
		byLabel.set(label, row);
	});
	return { path, rows, byLabel };
}

/** What a label may look like, declared or not: one token (`//pkg:test`, `some-id`). */
export const LABEL = /^[^\s",]{1,200}$/;

/** The ledger's declaration, or undefined when it has none. Throws if one exists but is malformed. */
export function loadRows(path: string): Rows | undefined {
	let text: string;
	try {
		text = readFileSync(path, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw new Error(`${path}: ${(e as Error).message}`);
	}
	return parseRows(text, path);
}

/** Why `label` is not a declared row, in one line, or undefined if it is one. */
export function notARow(rows: Rows, label: string, field: string, of?: string): string | undefined {
	if (rows.byLabel.has(label)) return undefined;
	const m = /^[a-z][a-z0-9+.-]*:(\/\/.*)$/.exec(label);
	const hint = m && rows.byLabel.has(m[1]) ? `; did you mean ${JSON.stringify(m[1])}?` : "";
	return `${field}: ${JSON.stringify(label)} is not an acceptance row${of ? ` of ${of}` : ""}${hint}`;
}

// ---------------------------------------------------------------------------
// The burn-down
// ---------------------------------------------------------------------------

/** Where a row was closed: the line, its stamp, and the item it was closed under. */
export interface Closure {
	seq: number;
	/** The closing line's `ts`, as written. */
	ts: string;
	item: string;
}

export type RowStateName = "closed-before" | "open" | "reported" | "landed";

export interface RowState {
	label: string;
	status: string;
	family?: string;
	/** Open at baseline. */
	open: boolean;
	/**
	 * closed-before: not open at baseline. open: nothing closes it yet.
	 * reported: a checkpoint or integration closes it (a claim, usually on a branch).
	 * landed: an item that closes it is integrated now.
	 */
	state: RowStateName;
	/** The earliest checkpoint or integration that closes it. */
	reported?: Closure;
	/** The earliest integration, of an item integrated now, that closes it. */
	landed?: Closure;
	/** Items queued as advancing it (`rows` on their latest `queued`), first-seen order. */
	items: string[];
}

export interface OpenFamilies {
	familyByLabel: ReadonlyMap<string, string>;
	familyOpen: ReadonlyMap<string, number>;
}

/** Index the families of rows that are still open after integrations. */
export function openFamilies(openRows: RowState[]): OpenFamilies {
	const familyByLabel = new Map<string, string>();
	const familyOpen = new Map<string, number>();
	for (const row of openRows) {
		if (!row.family) continue;
		familyByLabel.set(row.label, row.family);
		familyOpen.set(row.family, (familyOpen.get(row.family) ?? 0) + 1);
	}
	return { familyByLabel, familyOpen };
}

/** A `closes` or `rows` entry naming no declared row. */
export interface Stray {
	seq: number;
	item: string;
	field: "closes" | "rows";
	label: string;
}

export interface Acceptance {
	path: string;
	/** Rows declared. */
	total: number;
	/** Rows open at baseline. */
	baseline: number;
	/** Baseline-open rows nothing closes yet: the headline. */
	open: number;
	/** Baseline-open rows not landed. */
	unlanded: number;
	/** Live items (queued, not integrated) that advance no declared row. */
	unmapped: string[];
	rows: RowState[];
	strays: Stray[];
}

/**
 * Set derived item states against the declared rows. Only declared labels
 * count; everything else is a stray, listed so it can be fixed.
 */
export function deriveAcceptance(rows: Rows, items: Iterable<ItemState>, events: LedgerEvent[]): Acceptance {
	// the line each item's current `rows` came from: its latest queued that set them
	const rowsAt = new Map<string, number>();
	for (const ev of events) if (ev.event === "queued" && ev.item && ev.rows !== undefined) rowsAt.set(ev.item, ev.seq);
	const reported = new Map<string, Closure>();
	const landed = new Map<string, Closure>();
	const advancing = new Map<string, string[]>();
	const strays: Stray[] = [];
	const unmapped: string[] = [];
	const earliest = (m: Map<string, Closure>, label: string, c: Closure) => {
		const was = m.get(label);
		if (!was || c.seq < was.seq) m.set(label, c);
	};
	for (const it of items) {
		const closures: Array<[Stamp, string[]]> = it.checkpoints.map((c) => [c, c.closes]);
		if (it.integrated) closures.push([it.integrated, it.integrated.closes]);
		for (const [at, labels] of closures) {
			for (const label of labels) {
				if (!rows.byLabel.has(label)) {
					strays.push({ seq: at.seq, item: it.id, field: "closes", label });
					continue;
				}
				earliest(reported, label, { seq: at.seq, ts: at.ts, item: it.id });
				if (it.status === "integrated" && it.integrated) {
					earliest(landed, label, { seq: it.integrated.seq, ts: it.integrated.ts, item: it.id });
				}
			}
		}
		let mapped = false;
		for (const label of it.rows) {
			if (!rows.byLabel.has(label)) {
				strays.push({ seq: rowsAt.get(it.id) ?? it.firstSeq, item: it.id, field: "rows", label });
				continue;
			}
			mapped = true;
			const list = advancing.get(label) ?? [];
			if (!list.includes(it.id)) list.push(it.id);
			advancing.set(label, list);
		}
		if (!mapped && it.queued && it.status !== "integrated") unmapped.push(it.id);
	}
	const out: RowState[] = rows.rows.map((r) => {
		const st: RowState = { label: r.label, status: r.status, open: r.open, state: "closed-before", items: advancing.get(r.label) ?? [] };
		if (r.family !== undefined) st.family = r.family;
		const rep = reported.get(r.label);
		const land = landed.get(r.label);
		if (rep) st.reported = rep;
		if (land) st.landed = land;
		if (r.open) st.state = land ? "landed" : rep ? "reported" : "open";
		return st;
	});
	const baseline = out.filter((r) => r.open);
	strays.sort((a, b) => a.seq - b.seq);
	return {
		path: rows.path,
		total: out.length,
		baseline: baseline.length,
		open: baseline.filter((r) => r.state === "open").length,
		unlanded: baseline.filter((r) => r.state !== "landed").length,
		unmapped,
		rows: out,
		strays,
	};
}

// ---------------------------------------------------------------------------
// Pace: rows closed per hour, and the stall alarm
// ---------------------------------------------------------------------------

/** Minutes without a row closing (while rows are open) before a ledger counts as stalled. */
export const DEFAULT_ROW_STALL_MINUTES = 120;

export interface Pace {
	/** When the latest baseline-open row was first closed (its `reported` stamp); undefined if none has been. */
	lastClose?: Date;
	closed1h: number;
	closed6h: number;
	/** Minutes since the last row closed (or since the ledger's first event, if none has), when that is past the threshold and rows are still open. */
	stalled?: number;
}

const tsOf = (ts: string | undefined): number => (ts ? Date.parse(ts) : Number.NaN);

/**
 * How fast rows are closing. A row's closure time is its first closing line
 * (`reported`, the same rule as `rows_open`); stamps that do not parse are
 * left out. Activity does not count: a ledger full of checkpoints and
 * discoveries that closes no row is stalled.
 */
export function pace(a: Acceptance, events: LedgerEvent[], now: Date, stallMinutes = DEFAULT_ROW_STALL_MINUTES): Pace {
	const t = now.getTime();
	const closes = a.rows.filter((r) => r.open && r.reported).map((r) => tsOf(r.reported?.ts)).filter((x) => !Number.isNaN(x));
	const last = closes.length ? Math.max(...closes) : undefined;
	const within = (ms: number) => closes.filter((x) => x <= t && t - x <= ms).length;
	const out: Pace = { closed1h: within(3_600_000), closed6h: within(6 * 3_600_000) };
	if (last !== undefined) out.lastClose = new Date(last);
	const since = last ?? events.map((e) => tsOf(e.ts)).find((x) => !Number.isNaN(x));
	if (a.open > 0 && since !== undefined) {
		const minutes = Math.floor((t - since) / 60_000);
		if (minutes >= stallMinutes) out.stalled = minutes;
	}
	return out;
}

/** `95m`, `4h08m`, `3d04h`. */
export function shortAgo(ms: number): string {
	const m = Math.max(0, Math.floor(ms / 60_000));
	if (m < 100) return `${m}m`;
	const h = Math.floor(m / 60);
	if (h < 48) return `${h}h${String(m % 60).padStart(2, "0")}m`;
	return `${Math.floor(h / 24)}d${String(h % 24).padStart(2, "0")}h`;
}

/**
 * `rows_open=58/59 unlanded=59 unmapped=12` for the read view's header; given
 * a pace, then `last_row_close=4h08m rows_closed_1h=0` and, when stalled,
 * `ROW-STALL 248m`.
 */
export function formatAcceptance(a: Acceptance, p?: { pace: Pace; now: Date }): string {
	const parts = [`rows_open=${a.open}/${a.baseline}`];
	if (a.unlanded !== a.open) parts.push(`unlanded=${a.unlanded}`);
	if (a.unmapped.length) parts.push(`unmapped=${a.unmapped.length}`);
	if (a.strays.length) parts.push(`strays=${a.strays.length}`);
	if (p) {
		const last = p.pace.lastClose ? shortAgo(p.now.getTime() - p.pace.lastClose.getTime()) : "never";
		parts.push(`last_row_close=${last}`, `rows_closed_1h=${p.pace.closed1h}`);
		if (p.pace.stalled !== undefined) parts.push(`ROW-STALL ${p.pace.stalled}m`);
	}
	return parts.join(" ");
}

/** Marks a list Firestorm writes from a job's tracked debt ledgers; it is rewritten as they move. */
export const SYNCED_SOURCE = "firestorm: tracked debt ledgers";

/**
 * Make or change a hand-made burndown list: `set` replaces it, `add` lists new rows open, `close`
 * closes listed ones. Refuses a list Firestorm keeps, and anything rows.v1 would refuse.
 */
export function editRows(path: string, op: "set" | "add" | "close", labels: string[], family?: string): Rows {
	let doc: Record<string, unknown> & { rows: Record<string, unknown>[] } = { rows: [] };
	let text: string | undefined;
	try {
		text = readFileSync(path, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
	}
	if (text !== undefined) {
		parseRows(text, path);
		doc = JSON.parse(text);
		if (doc.source === SYNCED_SOURCE) {
			throw new Error(`Firestorm writes this list from your tracked debt ledgers (${path}); it changes as they do. Map items onto its rows instead.`);
		}
	}
	const list = [...new Set(labels.map((l) => l.trim()))];
	if (!list.length) throw new Error("name the rows: labels=[...]");
	const bad = list.filter((l) => !LABEL.test(l));
	if (bad.length) throw new Error(`bad label ${bad.map((l) => JSON.stringify(l)).join(", ")}: one token, no whitespace, quotes or commas`);
	const fresh = (label: string) => ({ label, status: "OPEN", ...(family ? { family } : {}) });
	const listed = new Set(doc.rows.map((r) => r.label));
	if (op === "set") doc.rows = list.map(fresh);
	else if (op === "add") {
		const dup = list.filter((l) => listed.has(l));
		if (dup.length) throw new Error(`already listed: ${dup.join(", ")}`);
		doc.rows.push(...list.map(fresh));
	} else {
		const missing = list.filter((l) => !listed.has(l));
		if (missing.length) throw new Error(`not listed: ${missing.join(", ")}`);
		for (const r of doc.rows) if (list.includes(String(r.label))) r.status = "CLOSED";
	}
	const out = `${JSON.stringify(doc, null, 1)}\n`;
	const rows = parseRows(out, path);
	const staged = `${path}.${process.pid}.tmp`;
	writeFileSync(staged, out);
	renameSync(staged, path);
	return rows;
}

/** One line per row: `label state [#seq@item] [items=id:status,…]`; open and unlanded only, unless `all`. */
export function rowLines(a: Acceptance, states: Map<string, ItemState>, all = false): string[] {
	const out: string[] = [];
	for (const r of a.rows) {
		if (!all && (!r.open || r.state === "landed")) continue;
		const at = r.landed ?? r.reported;
		const items = r.items.map((i) => `${i}:${states.get(i)?.status ?? "?"}`);
		out.push([r.label, r.state, at ? `#${at.seq}@${at.item}` : "", items.length ? `items=${items.join(",")}` : ""].filter(Boolean).join(" "));
	}
	for (const st of a.strays) out.push(`! #${st.seq} ${st.item} ${st.field} ${JSON.stringify(st.label)} is not a row`);
	if (a.unmapped.length) out.push(`! unmapped: ${a.unmapped.join(",")}`);
	return out;
}
