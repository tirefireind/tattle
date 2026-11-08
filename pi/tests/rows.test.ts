// Acceptance rows: the declaration, the tools refusing labels outside it, and the
// burn-down derived from it.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { run } from "../../ctl/tattlectl.ts";
import { tattle } from "../src/extension.ts";
import { derive, Ledger, normalize, readView } from "../src/ledger.ts";
import { deriveAcceptance, formatAcceptance, loadRows, parseRows, rowsPathFor } from "../src/rows.ts";
import { lineViolations, stateViolations } from "../src/schema.ts";
import { fakePi, setup } from "./helpers.ts";

/** The shape of contact-light's consumer-acceptance-ledger.json, extra keys and all. */
const DECL = {
	source: "6c89e318",
	frozen_original_count: 4,
	rows: [
		{ family: "renderer", label: "//game:test_a", status: "OPEN", source_path: "a.gd" },
		{ family: "renderer", label: "//game:test_b", status: "OPEN" },
		{ family: "gather", label: "//game:test_c", status: "open" },
		{ family: "gather", label: "//game:test_old", status: "recorded integrated scope; final unified qualification pending" },
	],
};

function declared() {
	const env = setup();
	writeFileSync(rowsPathFor(env.ledger), JSON.stringify(DECL));
	return env;
}

async function session(configPath: string, name: string) {
	const f = fakePi(name);
	let t = 0;
	tattle(f.pi, {
		configPath,
		env: {},
		now: () => new Date(Date.UTC(2026, 10, 8, 8, 0, t++)),
		head: () => "0123456789abcdef0123456789abcdef01234567",
	});
	await f.fire("session_start", {});
	return f;
}

test("a declaration is the rows file shape; OPEN in any case is open", () => {
	const r = parseRows(JSON.stringify(DECL), "x.rows.json");
	assert.deepEqual(
		r.rows.map((x) => [x.label, x.open, x.family]),
		[
			["//game:test_a", true, "renderer"],
			["//game:test_b", true, "renderer"],
			["//game:test_c", true, "gather"],
			["//game:test_old", false, "gather"],
		],
	);
	assert.equal(rowsPathFor("/l/pr1089.jsonl"), "/l/pr1089.rows.json");
	assert.equal(loadRows("/nonexistent/x.rows.json"), undefined, "no file, no declaration");
	assert.throws(() => parseRows("[]", "f"), /f: expected \{"rows"/);
	assert.throws(() => parseRows('{"rows":[{"label":"a b","status":"OPEN"}]}', "f"), /rows\[0\] needs a label/);
	assert.throws(() => parseRows('{"rows":[{"label":"a"}]}', "f"), /rows\[0\] \(a\) needs a status/);
	assert.throws(() => parseRows('{"rows":[{"label":"a","status":"OPEN"},{"label":"a","status":"x"}]}', "f"), /a declared twice/);
});

test("with rows declared, closes and rows name declared rows or are refused", async () => {
	const { configPath, ledger } = declared();
	const d = await session(configPath, "director");
	const w = await session(configPath, "worker");
	assert.equal(
		await d.call("ledger_queue", { item: "consumer-a", done: "a passes", rows: ["//game:test_a"] }),
		"work#1 queued consumer-a ready rows=1",
	);
	await d.call("ledger_queue", { item: "prereq", done: "p" });
	await assert.rejects(
		d.call("ledger_queue", { item: "x", done: "d", rows: ["prereq"] }),
		/^Error: rows: "prereq" is not an acceptance row of work$/,
	);
	await w.call("ledger_claim", { item: "prereq" });
	const ckpt = { item: "prereq", sha: "1234567", evidence: "e", receipt: "r" };
	await assert.rejects(
		w.call("ledger_checkpoint", { ...ckpt, closes: ["prereq"] }),
		/^Error: closes: "prereq" is not an acceptance row of work$/,
		"an item id is not a row",
	);
	await assert.rejects(
		w.call("ledger_checkpoint", { ...ckpt, closes: ["//game:test_a", "consumer://game:test_b"] }),
		/^Error: closes: "consumer:\/\/game:test_b" is not an acceptance row of work; did you mean "\/\/game:test_b"\?$/,
	);
	await assert.rejects(d.call("ledger_integrate", { item: "prereq", sha: "1234567", closes: ["nope"] }), /closes: "nope" is not/);
	assert.equal(lines(ledger).length, 3, "nothing refused was written");
	// prerequisite work checkpoints without closes; a real row closes by its label
	await w.call("ledger_checkpoint", ckpt);
	await w.call("ledger_claim", { item: "consumer-a" });
	await w.call("ledger_checkpoint", { item: "consumer-a", sha: "abcdef0", evidence: "e", receipt: "r", closes: ["//game:test_a"] });
	assert.deepEqual(lines(ledger).at(-1).closes, ["//game:test_a"]);
	for (const l of lines(ledger)) assert.deepEqual(lineViolations(l), [], JSON.stringify(l));
	assert.match(await d.call("ledger_read", { view: "items" }), /^work cursor=6 claimed=2 rows_open=2\/3 unlanded=3 unmapped=1\n/);
});

test("without a declaration closes takes any label, Bazel ones included, and rows are refused", async () => {
	const { configPath, ledger } = setup();
	const d = await session(configPath, "director");
	await d.call("ledger_queue", { item: "a", done: "d" });
	await d.call("ledger_integrate", { item: "a", sha: "1234567", closes: ["//packages/game:test_x", "some-row"] });
	assert.deepEqual(lines(ledger).at(-1).closes, ["//packages/game:test_x", "some-row"]);
	await assert.rejects(d.call("ledger_integrate", { item: "a", sha: "1234567", closes: ["two words"] }), /bad closes entry/);
	await assert.rejects(d.call("ledger_queue", { item: "b", done: "d", rows: ["//game:x"] }), /rows: work declares no acceptance rows/);
	assert.doesNotMatch(await d.call("ledger_read", {}), /rows_open/);
});

test("a malformed declaration refuses closes but leaves reading alone", async () => {
	const { configPath, ledger } = setup();
	writeFileSync(rowsPathFor(ledger), "{");
	const d = await session(configPath, "director");
	await d.call("ledger_queue", { item: "a", done: "d" });
	await assert.rejects(d.call("ledger_integrate", { item: "a", sha: "1234567", closes: ["x"] }), /work\.rows\.json: not JSON/);
	assert.match(await d.call("ledger_read", {}), /^! .*work\.rows\.json: not JSON.*\nwork cursor=1 ready=1\n/);
});

let seq = 0;
const ev = (event: string, item: string, extra: Record<string, unknown> = {}) =>
	normalize(++seq, { v: 1, ts: "2026-11-08T08:00:00Z", by: "w", event, item, ...extra });

test("the burn-down counts only declared rows: reported, landed, strays, unmapped", () => {
	seq = 0;
	const rows = parseRows(JSON.stringify(DECL), "/l/work.rows.json");
	const events = [
		ev("queued", "ca", { done: "d", rows: ["//game:test_a"] }), // 1
		ev("queued", "cb", { done: "d", rows: ["//game:test_b", "bogus-row"] }), // 2
		ev("queued", "prereq", { done: "d" }), // 3
		ev("checkpoint", "prereq", { sha: "1234567", closes: ["prereq"] }), // 4: the overnight mistake
		ev("checkpoint", "ca", { sha: "1234567", closes: ["//game:test_a"] }), // 5
		ev("checkpoint", "cb", { sha: "1234567", closes: ["//game:test_b", "//game:test_old"] }), // 6
		ev("integrated", "ca", { sha: "1234567" }), // 7
	];
	const acc = deriveAcceptance(rows, derive(events).values(), events);
	assert.deepEqual([acc.total, acc.baseline, acc.open, acc.unlanded], [4, 3, 1, 2]);
	const by = new Map(acc.rows.map((r) => [r.label, r]));
	assert.deepEqual(by.get("//game:test_a"), {
		label: "//game:test_a",
		status: "OPEN",
		family: "renderer",
		open: true,
		state: "landed",
		reported: { seq: 5, item: "ca" },
		landed: { seq: 7, item: "ca" },
		items: ["ca"],
	});
	assert.equal(by.get("//game:test_b")?.state, "reported");
	assert.equal(by.get("//game:test_c")?.state, "open");
	assert.equal(by.get("//game:test_old")?.state, "closed-before", "closing a row closed before changes nothing");
	assert.deepEqual(acc.strays, [
		{ seq: 2, item: "cb", field: "rows", label: "bogus-row" },
		{ seq: 4, item: "prereq", field: "closes", label: "prereq" },
	]);
	assert.deepEqual(acc.unmapped, ["prereq"]);
	assert.equal(formatAcceptance(acc), "rows_open=1/3 unlanded=2 unmapped=1 strays=2");
});

test("a pre-tattle queued line's `label` is the row it advances", () => {
	const e = normalize(1, { event: "queued", id: "consumer://game:test_a", label: "//game:test_a", "done-criteria": "d" });
	assert.deepEqual(e.rows, ["//game:test_a"]);
	assert.equal(normalize(2, { v: 1, event: "queued", item: "a", label: "x" }).rows, undefined, "only on pre-tattle lines");
	assert.equal(normalize(3, { event: "checkpoint", item: "a", label: "x" }).rows, undefined, "only on queued");
});

test("tattlectl: the burn-down in state documents, `rows`, and `check` flagging strays", async () => {
	const { configPath, ledger } = declared();
	const d = await session(configPath, "director");
	await d.call("ledger_queue", { item: "ca", done: "d", rows: ["//game:test_a"] });
	await d.call("ledger_queue", { item: "p", done: "d" });
	// what the overnight run wrote, by hand: an item id in closes
	const hand = (o: object) => writeFileSync(ledger, `${readFileSync(ledger, "utf8")}${JSON.stringify(o)}\n`);
	hand({ ts: "2026-11-08T08:00:10Z", by: "w", event: "checkpoint", item: "p", sha: "1234567", rows_closed: ["p"] });
	await d.call("ledger_integrate", { item: "ca", sha: "1234567", closes: ["//game:test_a"] });

	const doc = JSON.parse(run(["state", ledger]).out);
	assert.deepEqual(stateViolations(doc), []);
	assert.deepEqual(
		[doc.acceptance.open, doc.acceptance.unlanded, doc.acceptance.baseline, doc.acceptance.total],
		[2, 2, 3, 4],
	);
	assert.deepEqual(doc.acceptance.strays, [{ seq: 3, item: "p", field: "closes", label: "p" }]);
	assert.equal(JSON.parse(run(["events", ledger]).out).acceptance, undefined, "events documents carry none");
	assert.equal(JSON.parse(run(["state", setup().ledger]).out).acceptance, undefined, "nor does a ledger with no rows");

	assert.deepEqual(run(["rows", ledger]).out.split("\n"), [
		"work cursor=4 rows_open=2/3 unmapped=1 strays=1 total=4",
		"//game:test_b open",
		"//game:test_c open",
		'! #3 p closes "p" is not a row',
		"! unmapped: p",
	]);
	assert.match(run(["rows", ledger, "--all"]).out, /\n\/\/game:test_a landed #4@ca items=ca:integrated\n/);

	const later = { now: () => new Date("2026-11-09T00:00:00Z") };
	assert.deepEqual(run(["check", ledger], later), {
		code: 1,
		out: `#3 checkpoint p closes: "p" is not an acceptance row\n4 lines: 3 v1, 1 pre-tattle, 1 problem(s); rows from ${rowsPathFor(ledger)}`,
	});

	// --rows lints a ledger against a file that is not (yet) its declaration
	const bare = setup();
	writeFileSync(bare.ledger, readFileSync(ledger));
	assert.equal(run(["check", bare.ledger], later).code, 0, "no declaration, nothing to flag");
	assert.match(run(["check", bare.ledger, "--rows", rowsPathFor(ledger)], later).out, /^#3 checkpoint p closes: "p" is not an acceptance row$/m);
	assert.equal(run(["rows", bare.ledger]).code, 1);
	assert.match(run(["rows", bare.ledger, "--rows", "/nonexistent.json"]).out, /no rows at \/nonexistent\.json/);
});

function lines(p: string) {
	return readFileSync(p, "utf8")
		.trimEnd()
		.split("\n")
		.map((l) => JSON.parse(l));
}

// readView is shared by ledger_read and tattlectl; its header is where an agent sees the count.
test("the read view's header carries the count when given rows", () => {
	const { ledger } = declared();
	writeFileSync(ledger, `${JSON.stringify({ v: 1, ts: "2026-11-08T08:00:00Z", by: "d", event: "queued", item: "a", done: "d" })}\n`);
	const rows = loadRows(rowsPathFor(ledger));
	assert.equal(readView("work", new Ledger(ledger).refresh(), { view: "items" }, rows).text.split("\n")[0], "work cursor=1 ready=1 rows_open=3/3 unmapped=1");
	assert.equal(readView("work", new Ledger(ledger).refresh(), { view: "items" }).text.split("\n")[0], "work cursor=1 ready=1");
});
