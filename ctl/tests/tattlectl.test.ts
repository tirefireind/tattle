import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Ledger, readView } from "../../pi/src/ledger.ts";
import { stateViolations } from "../../pi/src/schema.ts";
import { run } from "../tattlectl.ts";

const NOW = new Date("2026-11-08T09:00:00Z");

// A pre-tattle line, v1 lines (one of them broken), a non-JSON line, a stamp
// ahead of the clock, and a line still being written.
const LINES = [
	`{"ts":"2026-11-08T08:00:00Z","by":"director","event":"queued","id":"a","lane":"source","depends-on":[],"done-criteria":"do a"}`,
	`{"v":1,"ts":"2026-11-08T08:01:00Z","by":"director","event":"queued","item":"b","done":"do b","depends":["a"],"lane":"source"}`,
	`{"v":1,"ts":"2026-11-08T08:02:00Z","by":"w1","event":"claimed","item":"a"}`,
	"not json",
	`{"v":1,"ts":"2026-11-08T08:03:00Z","by":"w1","event":"blocked","item":"a","blocker":"license question","awaits":"owner"}`,
	`{"v":1,"ts":"2026-11-08T08:04:00Z","by":"w2","event":"checkpoint","item":"b"}`,
	`{"ts":"2026-11-08T09:05:00Z","by":"w3","event":"claimed","item":"c"}`,
];

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "tattlectl-"));
	const dir = join(root, "ledgers");
	mkdirSync(dir);
	const ledger = join(dir, "pr1.jsonl");
	writeFileSync(ledger, `${LINES.join("\n")}\n{"ts":"partial`);
	writeFileSync(join(dir, "pr2.jsonl"), "");
	writeFileSync(join(dir, "notes.txt"), "not a ledger");
	const agent = join(root, "agent");
	mkdirSync(agent);
	writeFileSync(join(agent, "tattle.json"), JSON.stringify({ dir, default: "pr1" }));
	const env = { vars: { PI_CODING_AGENT_DIR: agent }, now: () => NOW };
	return { root, dir, ledger, env };
}

test("items, log and show print exactly what ledger_read gives an agent", () => {
	const { ledger, env } = fixture();
	const same = (argv: string[], params: Parameters<typeof readView>[2]) => {
		const got = run(argv, env);
		assert.equal(got.code, 0, got.out);
		assert.equal(got.out, readView("pr1", new Ledger(ledger).refresh(), params).text);
	};
	same(["items"], { view: "items" });
	same(["items", "pr1", "--lane", "source"], { view: "items", lane: "source" });
	same(["log", "--since", "2", "--limit", "2"], { view: "events", since: 2, limit: 2 });
	same(["log", "--by", "w1"], { view: "events", by: "w1" });
	same(["show", "a"], { view: "events", item: "a", limit: 1000 });
	assert.match(run(["show", "a"], env).out, /a blocked @w1 lane=source blk="license question" awaits=owner/);
});

test("a ledger is a bare name through tattle.json, or a path", () => {
	const { ledger, dir, env } = fixture();
	const byName = run(["items", "pr1"], env).out;
	assert.equal(run(["items", ledger], env).out, byName);
	assert.equal(run(["items"], env).out, byName, "default ledger from tattle.json");
	assert.equal(run(["items", "pr1"], { ...env, vars: {} }).code, 2, "no tattle.json, no --dir");
	assert.equal(run(["--dir", dir, "items", "pr1"], { ...env, vars: { HOME: "/nonexistent" } }).out, byName);
	const typo = run(["items", "../pr1.jsonl"], env);
	assert.deepEqual([typo.code, typo.out.startsWith("tattlectl: no ledger at ../pr1.jsonl")], [1, true], "a path is a path");
	assert.equal(JSON.parse(run(["state", "../pr1.jsonl"], env).out).cursor, 0, "but a reader sees a missing ledger as empty");
	assert.match(run(["items", "bad name"], env).out, /bad ledger name/);
});

test("ls lists every ledger with its counts", () => {
	const { env } = fixture();
	const { code, out } = run(["ls"], env);
	assert.equal(code, 0);
	assert.deepEqual(out.split("\n"), [
		"pr1 cursor=7 blocked=1 claimed=2 bad_lines=1",
		"pr2 cursor=0 no items",
	]);
});

test("check finds what a person should fix, and exits 1", () => {
	const { env } = fixture();
	const { code, out } = run(["check"], env);
	assert.equal(code, 1);
	assert.deepEqual(out.split("\n"), [
		"#4 not a JSON object",
		"#6 event.v1: missing sha",
		"#6 event.v1: missing evidence",
		"#6 event.v1: missing receipt",
		"#7 ts 2026-11-08T09:05:00Z is 300s ahead of the clock",
		"7 lines: 4 v1, 2 pre-tattle, 5 problem(s) (+1 line still being written)",
	]);
	const clean = join(fixture().dir, "clean.jsonl");
	writeFileSync(clean, `${LINES[1]}\n`);
	assert.deepEqual(run(["check", clean], env), { code: 0, out: "1 lines: 1 v1, 0 pre-tattle, 0 problem(s)" });
});

test("the JSON commands print state.v1 documents", () => {
	const { ledger, env } = fixture();
	for (const kind of ["state", "events", "snapshot"]) {
		const { code, out } = run([kind, ledger], env);
		assert.equal(code, 0);
		const doc = JSON.parse(out);
		assert.equal(doc.kind, kind);
		assert.deepEqual(stateViolations(doc), []);
	}
	assert.equal(JSON.parse(run(["events", ledger, "--since", "5"], env).out).events.length, 2);
});

test("usage errors exit 2 and say what was wrong", () => {
	const { env } = fixture();
	for (const argv of [[], ["bogus"], ["show"], ["state"], ["items", "--status", "done"], ["log", "--since", "x"], ["--nope"]]) {
		const got = run(argv, env);
		assert.equal(got.code, 2, argv.join(" "));
		assert.match(got.out, /usage: tattlectl/);
	}
	assert.equal(run(["--help"], env).code, 0);
});
