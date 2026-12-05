import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFileSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { appendEvent, burndownFor, derive, findOverlaps, formatEvent, formatItem, hygieneNudge, Ledger, MAX_LINE, normalize, oneLine, readView } from "../src/ledger.ts";
import { parseRows } from "../src/rows.ts";
import { scratch } from "./helpers.ts";

const run = promisify(execFile);

let seq = 0;
const ev = (event: string, item: string, extra: Record<string, unknown> = {}) =>
	normalize(++seq, { v: 1, ts: "2026-11-08T08:00:00Z", by: "w1", event, item, ...extra });

test("normalize reads the ad-hoc shapes earlier ledgers used", () => {
	const e = normalize(3, {
		ts: "2026-11-08T08:08:53.069Z",
		by: "director",
		event: "queued",
		id: "a",
		"depends-on": ["b"],
		"done-criteria": "do it",
		rows_closed: [],
	});
	assert.equal(e.item, "a");
	assert.deepEqual(e.depends, ["b"]);
	assert.equal(e.done, "do it");
	assert.equal(e.closes, undefined, "empty closes is dropped");
	assert.equal(e.v, 0, "lines without v are pre-tattle");
	assert.deepEqual(normalize(4, { event: "queued", item: "x", depends: [] }).depends, [], "empty depends is kept");
});

test("derive: the item state machine", () => {
	const s = (events: ReturnType<typeof ev>[], id: string) => derive(events).get(id);
	const base = [ev("queued", "dep", { done: "d" }), ev("queued", "a", { done: "d", depends: ["dep"], lane: "L" })];
	assert.equal(s(base, "a")?.status, "waiting");
	assert.deepEqual(s(base, "a")?.unmet, ["dep"]);
	assert.equal(s(base, "dep")?.status, "ready");

	const integrated = [...base, ev("integrated", "dep", { sha: "abcdef1" })];
	assert.equal(s(integrated, "a")?.status, "ready");
	assert.deepEqual(s(integrated, "a")?.unmet, []);

	const claimed = [...integrated, ev("claimed", "a")];
	assert.equal(s(claimed, "a")?.status, "claimed");
	assert.equal(s(claimed, "a")?.holder, "w1");

	const ckpt = [...claimed, ev("checkpoint", "a", { sha: "1234567" })];
	assert.equal(s(ckpt, "a")?.status, "claimed");
	assert.equal(s(ckpt, "a")?.pending, 1);

	const review = [...ckpt, ev("discovered", "a", { note: "more" }), ev("released", "a")];
	assert.equal(s(review, "a")?.status, "review");
	assert.equal(s(review, "a")?.holder, undefined);
	assert.deepEqual(
		s(review, "a")?.discovered.map((d) => d.note),
		["more"],
	);

	const done = [...review, ev("integrated", "a", { sha: "7654321" })];
	assert.equal(s(done, "a")?.status, "integrated");
	assert.equal(s(done, "a")?.sha, "7654321");
	assert.equal(s(done, "a")?.pending, 0);

	const requeued = [...done, ev("queued", "a", { done: "again" })];
	assert.equal(s(requeued, "a")?.status, "ready");
	assert.equal(s(requeued, "a")?.lane, "L", "a re-queue without lane keeps the lane");

	// the record a burn-down view needs: every checkpoint, the integration, closures
	const full = s([...review, ev("checkpoint", "a", { sha: "89abcde", closes: ["row-2"] }), ev("integrated", "a", { sha: "fedcba9", rows_closed: ["row-1", "row-2"] })], "a")!;
	assert.deepEqual(
		full.checkpoints.map((c) => [c.sha, c.by, c.closes]),
		[
			["1234567", "w1", []],
			["89abcde", "w1", ["row-2"]],
		],
	);
	assert.equal(full.integrated?.sha, "fedcba9");
	assert.deepEqual(full.closes, ["row-2", "row-1"]);
	assert.equal(full.updated, "2026-11-08T08:00:00Z");

	// released without a checkpoint goes back to the pool
	const gaveUp = [...claimed, ev("released", "a")];
	assert.equal(s(gaveUp, "a")?.status, "ready");

	// blocked survives the release, clears on the next claim
	const blocked = [...claimed, ev("blocked", "a", { blocker: "need API" }), ev("released", "a")];
	assert.equal(s(blocked, "a")?.status, "blocked");
	assert.equal(s(blocked, "a")?.block?.blocker, "need API");
	assert.equal(s(blocked, "a")?.block?.awaits, "orchestrator", "awaits defaults to the orchestrator");
	assert.equal(s([...claimed, ev("blocked", "a", { blocker: "x", awaits: "owner" })], "a")?.block?.awaits, "owner");
	const reclaimed = [...blocked, ev("claimed", "a")];
	assert.equal(s(reclaimed, "a")?.status, "claimed");
	assert.equal(s(reclaimed, "a")?.block, undefined);
	// a re-queue (e.g. with new done-criteria) also unblocks an unheld item
	assert.equal(s([...blocked, ev("queued", "a", { done: "narrower" })], "a")?.status, "ready");

	// unqueued work shows up, discoveries on unknown items do not invent items
	const adhoc = derive([ev("claimed", "integrate:x"), ev("discovered", "nope", { note: "n" })]);
	assert.equal(adhoc.get("integrate:x")?.queued, false);
	assert.equal(adhoc.has("nope"), false);

	// non-protocol events never move state
	assert.equal(s([...claimed, ev("coordination", "a", { note: "x" })], "a")?.status, "claimed");
});

test("Ledger reads incrementally, only complete lines, and survives replacement", () => {
	const p = join(scratch(), "l.jsonl");
	const l = new Ledger(p);
	assert.equal(l.refresh().lines, 0, "missing file is an empty ledger");
	writeFileSync(p, '{"event":"queued","item":"a"}\nnot json\n{"event":"claimed","item":"a"');
	l.refresh();
	assert.equal(l.lines, 2);
	assert.equal(l.bad, 1);
	assert.deepEqual(
		l.events.map((e) => [e.seq, e.event]),
		[[1, "queued"]],
	);
	appendFileSync(p, ',"by":"w"}\n\n');
	l.refresh();
	assert.equal(l.lines, 4, "blank lines take a sequence number too");
	assert.deepEqual(
		l.events.map((e) => [e.seq, e.event, e.by]),
		[
			[1, "queued", "?"],
			[3, "claimed", "w"],
		],
	);
	assert.deepEqual(
		l.since(1).map((e) => e.seq),
		[3],
	);
	writeFileSync(p, '{"event":"queued","item":"b"}\n');
	l.refresh();
	assert.equal(l.lines, 1, "a replaced file is re-read from the top");
	assert.equal(l.events[0].item, "b");
});

test("appendEvent: one line per event, confined; glued-on events are recovered", () => {
	const dir = scratch();
	const p = join(dir, "l.jsonl");
	assert.throws(() => appendEvent(p, { event: "claimed" }, { create: false }), /no ledger/);
	appendEvent(p, { event: "queued", note: "multi\nline is JSON-escaped" }, { create: true });
	appendFileSync(p, '{"event":"torn"'); // a foreign writer died mid-line
	appendEvent(p, { event: "claimed" }, { create: false });
	const lines = readFileSync(p, "utf8").split("\n");
	assert.equal(lines.length, 3);
	assert.equal(JSON.parse(lines[0]).note, "multi\nline is JSON-escaped");
	assert.equal(lines[1], '{"event":"torn"{"event":"claimed"}');
	assert.equal(lines[2], "");
	const l = new Ledger(p).refresh();
	assert.deepEqual(
		l.events.map((e) => [e.seq, e.event]),
		[
			[1, "queued"],
			[2, "claimed"],
		],
		"the event glued onto a torn line is still read",
	);
	assert.equal(l.bad, 0);

	const link = join(dir, "link.jsonl");
	symlinkSync(p, link);
	assert.throws(() => appendEvent(link, { event: "claimed" }, { create: true }), /symlink/);
	assert.throws(() => appendEvent(p, { event: "x", note: "y".repeat(MAX_LINE) }, { create: false }), /too large/);
});

test("appendEvent is atomic under concurrent writers", async () => {
	const p = join(scratch(), "race.jsonl");
	appendEvent(p, { event: "queued" }, { create: true });
	const mod = fileURLToPath(new URL("../src/ledger.ts", import.meta.url));
	const writers = 8;
	const each = 150;
	const script = `
		const { appendEvent } = await import(${JSON.stringify(mod)});
		const pad = "x".repeat(1500); // big enough that interleaving would show
		for (let i = 0; i < ${each}; i++) appendEvent(process.argv[1], { event: "checkpoint", by: process.argv[2], i, pad }, { create: false });
	`;
	await Promise.all(
		Array.from({ length: writers }, (_, w) => run(process.execPath, ["--input-type=module", "-e", script, p, `w${w}`])),
	);
	const lines = readFileSync(p, "utf8").trimEnd().split("\n");
	assert.equal(lines.length, 1 + writers * each);
	const seen = new Map<string, number>();
	for (const l of lines.slice(1)) {
		const o = JSON.parse(l); // throws if two writes interleaved
		seen.set(o.by, (seen.get(o.by) ?? 0) + 1);
	}
	assert.equal(seen.size, writers);
	for (const n of seen.values()) assert.equal(n, each);
});

test("rendering is one terse line", () => {
	const e = normalize(130, {
		ts: "2026-11-08T08:24:00.123Z",
		by: "integrate-door",
		event: "checkpoint",
		item: "integrate:ba9e2ee8",
		sha: "31798fb37aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
		evidence: "fail→pass  ok\n 3 tests",
		receipt: "/w/.tmp/r.log",
	});
	assert.equal(
		formatEvent(e),
		'#130 11-08 08:24 integrate-door checkpoint integrate:ba9e2ee8 sha=31798fb37a ev="fail→pass ok 3 tests" rcpt=/w/.tmp/r.log',
	);
	const items = derive([
		normalize(1, { event: "queued", item: "b", lane: "src", depends: ["a"], done: "x" }),
		normalize(2, { event: "queued", item: "a", done: "y" }),
	]);
	assert.equal(formatItem(items.get("b")!), "b waiting lane=src unmet=a");
	assert.equal(formatItem(items.get("b")!, true), "b waiting lane=src unmet=a deps=a done=x");
	assert.equal(oneLine("a\n\tb   c", 4), "a b…");
});

test("an item's base is the commit its latest claim started from", () => {
	const s = (events: ReturnType<typeof ev>[], id: string) => derive(events).get(id);
	const b1 = "1".repeat(40);
	const b2 = "2".repeat(40);
	const one = [ev("queued", "a", { done: "d" }), ev("claimed", "a", { base: b1 })];
	assert.equal(s(one, "a")?.base, b1);
	const two = [...one, ev("released", "a"), ev("claimed", "a", { base: b2 })];
	assert.equal(s(two, "a")?.base, b2);
	assert.equal(s([...two, ev("claimed", "a")], "a")?.base, undefined, "a pre-tattle claim records none");
	assert.equal(normalize(1, { event: "claimed", item: "a", base: b1 }).base, b1);
});

// A ledger as a list of [by, line] pairs, written to a scratch file and read back.
function ledgerOf(lines: [string, Record<string, unknown>][]): Ledger {
	const p = join(scratch(), "plan.jsonl");
	writeFileSync(p, lines.map(([by, line], n) => `${JSON.stringify({ v: 1, ts: `2026-11-29T12:${String(n % 60).padStart(2, "0")}:00Z`, by, ...line })}\n`).join(""));
	return new Ledger(p).refresh();
}

test("an item that has made progress is resumable, and a bare claim and release is not", () => {
	const states = derive(
		ledgerOf([
			["head", { event: "queued", item: "bare", done: "d" }],
			["w1", { event: "claimed", item: "bare" }],
			["w1", { event: "released", item: "bare" }],
			["head", { event: "queued", item: "started", done: "d" }],
			["w1", { event: "claimed", item: "started" }],
			["w1", { event: "checkpoint", item: "started", sha: "a".repeat(40) }],
			["w1", { event: "released", item: "started" }],
			// a re-queue updates what it is for; the work on its branch is still there
			["head", { event: "queued", item: "started", done: "d again" }],
			["head", { event: "queued", item: "held", done: "d" }],
			["w2", { event: "claimed", item: "held" }],
			["w2", { event: "checkpoint", item: "held", sha: "b".repeat(40) }],
		]).events,
	);
	const bare = states.get("bare")!;
	assert.equal(bare.status, "ready");
	assert.equal(bare.hasProgress, false);
	assert.equal(bare.resumable, false);
	const started = states.get("started")!;
	assert.equal(started.status, "review");
	assert.equal(started.hasProgress, true);
	assert.equal(started.resumable, true);
	assert.equal(formatItem(started), `started review resumable sha=${"a".repeat(10)} ckpts=1`);
	// held work is being finished by its holder; it is not up for resumption
	assert.equal(states.get("held")!.hasProgress, true);
	assert.equal(states.get("held")!.resumable, false);
	assert.ok(started.score > bare.score + 20, "the resumption boost lifts started work over greenfield");
});

test("items rank by actionability: started, slipped and newly unblocked work lead; stale churn sinks", () => {
	const lines: [string, Record<string, unknown>][] = [
		// an old item that churned without landing, long ago
		["head", { event: "queued", item: "churned", done: "d" }],
		...Array.from({ length: 8 }, (_, n): [string, Record<string, unknown>] => [`w${n}`, { event: n % 2 ? "released" : "claimed", item: "churned" }]),
		["head", { event: "queued", item: "dep", done: "d" }],
		["head", { event: "queued", item: "unblocked", depends: ["dep"], done: "d" }],
		["head", { event: "queued", item: "plain-old", done: "d" }],
		// a long stretch of other work, so the early items age
		...Array.from({ length: 150 }, (_, n): [string, Record<string, unknown>] => ["head", { event: "note", note: `filler ${n}` }]),
		["head", { event: "queued", item: "plain-new", done: "d" }],
		["director", { event: "queued", item: "slipped", depends: ["far-off"], done: "the director wants this" }],
		["head", { event: "queued", item: "far-off", done: "d" }],
		["w9", { event: "claimed", item: "dep" }],
		["w9", { event: "checkpoint", item: "dep", sha: "c".repeat(40) }],
		["head", { event: "integrated", item: "dep", sha: "c".repeat(40) }],
		["head", { event: "queued", item: "resumed", done: "d" }],
		["w8", { event: "claimed", item: "resumed" }],
		["w8", { event: "checkpoint", item: "resumed", sha: "d".repeat(40) }],
		["w8", { event: "released", item: "resumed" }],
		["head", { event: "queued", item: "resumed", done: "requeued" }],
	];
	const ledger = ledgerOf(lines);
	const states = derive(ledger.events);
	const order = [...states.values()].filter((st) => st.status !== "integrated").sort((a, b) => b.score - a.score).map((st) => st.id);
	// started work first; then the item a fresh integration just unblocked; the director's slip surfaces
	// though its dependency is unmet; the old churned item is last
	assert.deepEqual(order.slice(0, 2), ["resumed", "unblocked"]);
	assert.ok(order.indexOf("slipped") < order.indexOf("plain-new"), order.join(" "));
	assert.ok(order.indexOf("far-off") < order.indexOf("plain-new"), "what an item waits on rises with it");
	assert.equal(order.at(-1), "churned");
	assert.ok(order.indexOf("plain-new") < order.indexOf("plain-old"));
	assert.equal(states.get("dep")!.score, 0, "integrated work is not ranked");

	// The items view is in that order, hides what landed, and says how much it hid.
	const view = readView("plan", ledger, { view: "items" }).text.split("\n");
	assert.match(view[0], / integrated=1 omitted$/);
	assert.deepEqual(view.slice(1).map((line) => line.split(" ")[0]), order);
	assert.equal(view[1], `resumed review resumable sha=${"d".repeat(10)} ckpts=1`);
	assert.ok(!view.some((line) => line.startsWith("dep ")));
	// asked for, landed work is listed
	assert.match(readView("plan", ledger, { view: "items", status: "integrated" }).text, /\ndep integrated /);

	// The events tail leaves out the history of landed work, unless that item is asked for.
	const tail = readView("plan", ledger, { limit: 100 }).text;
	assert.doesNotMatch(tail, / dep /);
	assert.match(tail.split("\n")[0], / integrated=1 omitted$/);
	assert.match(readView("plan", ledger, { item: "dep" }).text, / integrated dep /);
	// a reader following with a cursor still hears that it landed, not the work before
	const since = readView("plan", ledger, { since: lines.length - 8 }).text;
	assert.match(since, /integrated dep /);
	assert.doesNotMatch(since, /checkpoint dep /);
});

test("the default items view is the top twenty, and says how many it left out", () => {
	const ledger = ledgerOf(Array.from({ length: 25 }, (_, n): [string, Record<string, unknown>] => ["head", { event: "queued", item: `i${n}`, done: "d" }]));
	const view = readView("plan", ledger, { view: "items" }).text.split("\n");
	assert.equal(view.length, 1 + 20 + 1);
	assert.equal(view.at(-1), "… 5 more lower-ranked open items (pass limit or lane/status to inspect)");
	assert.equal(readView("plan", ledger, { view: "items", limit: 30 }).text.split("\n").length, 26);
});

test("a discarded item is terminal, and what depended on it is healed, not stranded", () => {
	const ledger = ledgerOf([
		["head", { event: "queued", item: "obsolete", done: "the old way" }],
		["head", { event: "queued", item: "after-obsolete", depends: ["obsolete"], done: "d" }],
		["head", { event: "queued", item: "old-shape", done: "the old shape" }],
		["head", { event: "queued", item: "new-shape", done: "the new shape" }],
		["head", { event: "queued", item: "after-shape", depends: ["old-shape"], done: "d" }],
		["w1", { event: "claimed", item: "obsolete" }],
		["head", { event: "discarded", item: "obsolete", note: "the design moved on" }],
		["head", { event: "discarded", item: "old-shape", note: "folded", superseded_by: "new-shape" }],
	]);
	let states = derive(ledger.events);
	const obsolete = states.get("obsolete")!;
	assert.equal(obsolete.status, "discarded");
	assert.equal(obsolete.holder, undefined);
	assert.deepEqual(
		{ reason: obsolete.discarded?.reason, by: obsolete.discarded?.by, superseded_by: obsolete.discarded?.superseded_by },
		{ reason: "the design moved on", by: "head", superseded_by: undefined },
	);
	assert.equal(obsolete.score, 0);
	assert.equal(obsolete.resumable, false);
	// a discarded prerequisite with no successor is resolved
	assert.equal(states.get("after-obsolete")!.status, "ready");
	// one with a successor hands the dependency on to it
	assert.equal(states.get("after-shape")!.status, "waiting");
	assert.deepEqual(states.get("after-shape")!.unmet, ["new-shape"]);
	assert.deepEqual(states.get("after-shape")!.depends, ["old-shape"], "what was written stays as written");
	assert.equal(formatItem(states.get("old-shape")!), "old-shape discarded superseded_by=new-shape");

	// a re-queue brings it back
	states = derive([...ledger.events, normalize(99, { v: 1, ts: "", by: "head", event: "queued", item: "obsolete", done: "again" })]);
	assert.equal(states.get("obsolete")!.status, "ready");
	assert.equal(states.get("obsolete")!.discarded, undefined);

	// hidden like landed work, counted in the header, listed only when asked for
	const view = readView("plan", ledger, { view: "items" }).text.split("\n");
	assert.match(view[0], / discarded=2 omitted$/);
	assert.ok(!view.some((l) => / discarded/.test(l) && !l.startsWith("plan ")));
	assert.match(readView("plan", ledger, { view: "items", status: "discarded" }).text, /\nobsolete discarded\n/);
	assert.doesNotMatch(readView("plan", ledger, {}).text, /queued obsolete/);
	assert.match(readView("plan", ledger, { item: "obsolete" }).text, /discarded obsolete note="the design moved on"/);
});

test("overlap: a near-copy of an open item, or one naming its pull request, is a duplicate", () => {
	const states = derive(
		ledgerOf([
			["head", { event: "queued", item: "rehome-native-owner-tests", done: "Rehome the native owner tests out of the Godot suite into Rust unit tests" }],
			["head", { event: "queued", item: "land-1643", done: "Land #1643 once its cached-test comparisons are green" }],
			["head", { event: "queued", item: "walker-gait", done: "Walker gait reads the native owner" }],
			["head", { event: "queued", item: "landed-thing", done: "Rehome the native owner tests out of the Godot suite" }],
			["head", { event: "integrated", item: "landed-thing", sha: "a".repeat(40) }],
		]).events,
	);
	const strong = findOverlaps(states, { item: "native-owner-test-rehoming", done: "Rehome native owner tests from the Godot suite into Rust unit tests" });
	assert.deepEqual(strong.duplicates.map((m) => m.id), ["rehome-native-owner-tests"], "landed work is never a duplicate");
	const pr = findOverlaps(states, { item: "fix-red-pr", done: "Repair the red cached-test comparisons on pull request #1643" });
	assert.deepEqual(pr.duplicates.map((m) => [m.id, m.why]), [["land-1643", "#1643"]]);
	const fresh = findOverlaps(states, { item: "station-docking", done: "Docking clamps hold a ship at a station" });
	assert.deepEqual([fresh.duplicates, fresh.similar], [[], []]);
	// an edit of the item itself is not compared with itself, and needs a closer match to refuse
	assert.deepEqual(findOverlaps(states, { item: "walker-gait", done: "Walker gait reads the native owner" }).duplicates, []);
	const moderate = findOverlaps(states, { item: "walker-gait-tests", done: "Walker gait tests cover the native owner reader paths and stairs" });
	assert.deepEqual(moderate.duplicates, []);
	assert.deepEqual(moderate.similar.map((m) => m.id), ["walker-gait"]);
});

test("three or more stale items at the bottom of the stack earn a one-line nudge to prune them", () => {
	const lines: [string, Record<string, unknown>][] = [
		...["stale-a", "stale-b", "stale-c"].map((id): [string, Record<string, unknown>] => ["head", { event: "queued", item: id, done: `old ${id}` }]),
		// old, but fresh work waits on it: not at the bottom of the stack
		["head", { event: "queued", item: "holds-up", done: "old but needed" }],
		...Array.from({ length: 130 }, (_, n): [string, Record<string, unknown>] => ["head", { event: "note", note: `filler ${n}` }]),
		["head", { event: "queued", item: "fresh", depends: ["holds-up"], done: "new" }],
	];
	const ledger = ledgerOf(lines);
	const nudge = hygieneNudge(derive(ledger.events));
	assert.equal(
		nudge,
		"! Tree hygiene: 3 stale open items sit at the bottom of the stack (stale-a, stale-b, stale-c). Call ledger_discard({items: [...], reason, superseded_by?}) to prune obsolete or subsumed work.",
	);
	assert.equal(readView("plan", ledger, { view: "items" }).text.split("\n").at(-1), nudge);
	assert.equal(hygieneNudge(derive(ledgerOf(lines.slice(1)).events)), undefined, "two is not yet a pattern");
});

test("with a burndown list, work that retires rows leads, what enables it follows, and side quests sink", () => {
	const rows = parseRows(
		JSON.stringify({ rows: [{ label: "owners:belt.rs", status: "OPEN" }, { label: "owners:drone.rs", status: "OPEN" }, { label: "owners:old.rs", status: "CLOSED" }] }),
		"plan.rows.json",
	);
	const ledger = ledgerOf([
		["head", { event: "queued", item: "side-quest", done: "polish a log line" }],
		["head", { event: "queued", item: "enabler", done: "split the module first" }],
		["head", { event: "queued", item: "retire-belt", depends: ["enabler"], rows: ["owners:belt.rs", "owners:drone.rs"], done: "move belt state out" }],
		["head", { event: "queued", item: "retire-old", rows: ["owners:old.rs"], done: "already closed row" }],
	]);
	const plain = derive(ledger.events);
	assert.equal(plain.get("side-quest")!.burndown, undefined, "no list, no coupling");
	const states = derive(ledger.events, burndownFor(rows, ledger.events));
	const kind = (id: string) => states.get(id)!.burndown;
	assert.deepEqual(["retire-belt", "enabler", "side-quest", "retire-old"].map(kind), ["direct", "enabling", "unmapped", "unmapped"]);
	const lift = (by: Map<string, { score: number }>, id: string) => Math.round((by.get(id)!.score - plain.get(id)!.score) * 10) / 10;
	assert.equal(lift(states, "retire-belt"), 25 + 3 * 2);
	assert.equal(lift(states, "enabler"), 15);
	assert.equal(lift(states, "side-quest"), -15);
	// a stalled burndown doubles the pressure on side quests
	const stalled = derive(ledger.events, { ...burndownFor(rows, ledger.events), stalled: true });
	assert.equal(lift(stalled, "side-quest"), -30);
	assert.equal(formatItem(states.get("side-quest")!), "side-quest ready unmapped");
	// the items view ranks by it when the ledger declares rows: the prerequisite first, then what it unblocks
	const view = readView("plan", ledger, { view: "items" }, rows).text.split("\n").slice(1).map((l) => l.split(" ")[0]);
	assert.deepEqual(view.slice(0, 2), ["enabler", "retire-belt"]);
	assert.ok(view.indexOf("side-quest") > 1);
});


test("burndown priority favors closing small families and completing larger families", () => {
	const rows = parseRows(JSON.stringify({ rows: [
		...Array.from([6, 25, 75, 76, 80], (count) => Array.from({ length: count }, (_, n) => ({
			label: `row-${count}-${n}`, family: `family-${count}`, status: "OPEN",
		}))).flat(),
		{ label: "closed-at-baseline", family: "family-6", status: "CLOSED" },
		{ label: "no-family", status: "OPEN" },
	] }), "plan.rows.json");
	const ledger = ledgerOf([
		["head", { event: "queued", item: "landed", done: "one row landed" }],
		["head", { event: "integrated", item: "landed", sha: "a".repeat(40), closes: ["row-6-5"] }],
		...Array.from([6, 25, 75, 76], (count): [string, Record<string, unknown>] => [
			"head", { event: "queued", item: `partial-${count}`, done: "advance one row", rows: [`row-${count}-0`] },
		]),
		["head", { event: "queued", item: "finish-large", done: "close the family",
			rows: Array.from({ length: 80 }, (_, n) => `row-80-${n}`) }],
		["head", { event: "queued", item: "no-family", done: "advance the row", rows: ["no-family"] }],
	]);
	const burndown = burndownFor(rows, ledger.events);
	const plain = derive(ledger.events, { open: burndown.open, stalled: false });
	const ranked = derive(ledger.events, burndown);
	const ids = ["partial-6", "partial-25", "partial-75", "partial-76", "finish-large", "no-family"];
	assert.deepEqual(ids.map(id => Math.round(ranked.get(id)!.score - plain.get(id)!.score)), [25, 15, 8, 0, 25, 0]);
});
