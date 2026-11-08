import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { appendFileSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { appendEvent, derive, formatEvent, formatItem, Ledger, MAX_LINE, normalize, oneLine } from "../src/ledger.ts";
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
