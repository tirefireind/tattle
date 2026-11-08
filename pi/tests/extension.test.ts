import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CURSOR_ENTRY, gitHead, TOOLS, tattle } from "../src/extension.ts";
import { fakePi, scratch, setup } from "./helpers.ts";

const run = promisify(execFile);
const BROKER = Symbol.for("tattle/broker");
const g = globalThis as Record<symbol, any>;

const timers = (): Map<string, any> => g[BROKER] ?? new Map();
afterEach(() => {
	for (const t of timers().values()) clearInterval(t);
	timers().clear();
});

const lines = (p: string) =>
	readFileSync(p, "utf8")
		.trimEnd()
		.split("\n")
		.map((l) => JSON.parse(l));

/** The worktree HEAD sessions report unless a test says otherwise. */
const HEAD = "0123456789abcdef0123456789abcdef01234567";

/** A session that has loaded tattle and seen session_start. */
async function session(
	configPath: string,
	name?: string,
	opts: { env?: Record<string, string>; entries?: any[]; id?: string; head?: () => string | undefined } = {},
) {
	const f = fakePi(name, opts.entries, opts.id);
	let t = 0;
	const api = tattle(f.pi, {
		configPath,
		env: opts.env ?? {},
		now: () => new Date(Date.UTC(2026, 10, 8, 8, 0, t++)),
		head: opts.head ?? (() => HEAD),
	});
	await f.fire("session_start", { reason: "startup" });
	return { ...f, api };
}

test("registers the verbs; without a config they are kept out of the prompt", async () => {
	const s = await session("/nonexistent/tattle.json", "w");
	assert.deepEqual([...s.tools.keys()], [...TOOLS]);
	assert.deepEqual(s.active, ["read", "bash"]);
	assert.deepEqual(s.notes, [], "a missing config is not an error");
	await assert.rejects(s.call("ledger_read", {}), /not configured/);
});

test("a broken config is reported", async () => {
	const { configPath } = setup({ wake: ["nope"] });
	const s = await session(configPath, "w");
	assert.match(s.notes.join("\n"), /tattle: .*wake/);
});

test("the full orchestrator/worker round trip, tersely", async () => {
	const { configPath, ledger } = setup();
	const d = await session(configPath, "director");
	const w = await session(configPath, undefined, { env: { PI_SUBAGENT_NAME: "worker-1" } });

	assert.equal(await d.call("ledger_queue", { item: "base", done: "base works", lane: "core" }), "work#1 queued base ready lane=core");
	assert.equal(
		await d.call("ledger_queue", { item: "feat", done: "feat works", lane: "core", depends: ["base"] }),
		"work#2 queued feat waiting lane=core unmet=base",
	);
	assert.equal(
		await w.call("ledger_claim", { item: "feat", branch: "arrdem/feat" }),
		"work#3 claimed feat claimed @worker-1 lane=core\n! unmet deps: base",
	);
	assert.equal(
		await w.call("ledger_checkpoint", {
			item: "feat",
			sha: "ABCDEF0123456789",
			evidence: "test_feat fail→pass;\n scoped //feat/... green",
			receipt: "@/wt/.tmp/feat.log",
		}),
		"work#4 checkpoint feat claimed @worker-1 lane=core sha=abcdef0123 ckpts=1",
	);
	assert.equal(await w.call("ledger_discover", { item: "feat", note: "docs stale", suggest: "feat-docs" }), "work#5 discovered feat claimed @worker-1 lane=core sha=abcdef0123 ckpts=1 found=1");
	assert.equal(await w.call("ledger_release", { item: "feat" }), "work#6 released feat review lane=core sha=abcdef0123 ckpts=1 found=1");
	assert.equal(await d.call("ledger_integrate", { item: "feat", sha: "abcdef0123456789" }), "work#7 integrated feat integrated lane=core sha=abcdef0123 found=1");

	const recs = lines(ledger);
	assert.deepEqual(recs[3], {
		v: 1,
		ts: "2026-11-08T08:00:01.000Z",
		by: "worker-1",
		event: "checkpoint",
		item: "feat",
		sha: "abcdef0123456789",
		evidence: "test_feat fail→pass; scoped //feat/... green",
		receipt: "/wt/.tmp/feat.log",
	});
	assert.deepEqual(recs[1].depends, ["base"]);
	assert.equal(recs[4].suggest, "feat-docs");
	assert.ok(recs.every((r) => typeof r.ts === "string" && typeof r.by === "string"), "the tool, not the model, stamps ts/by");
});

test("claims are exclusive unless stolen; integrated items need a re-queue", async () => {
	const { configPath } = setup();
	const d = await session(configPath, "director");
	const a = await session(configPath, "a");
	const b = await session(configPath, "b");
	await d.call("ledger_queue", { item: "x", done: "d" });
	await a.call("ledger_claim", { item: "x" });
	await assert.rejects(b.call("ledger_claim", { item: "x" }), /held by a \(claimed, #2\)/);
	assert.match(await b.call("ledger_claim", { item: "x", steal: true }), /claimed @b\n! stole from a/);
	assert.match(await a.call("ledger_release", { item: "x" }), /! held by b, not you/);
	await d.call("ledger_integrate", { item: "x", sha: "1234567" });
	await assert.rejects(a.call("ledger_claim", { item: "x" }), /already integrated/);
});

test("writes stay inside the configured dir", async () => {
	const { configPath, root } = setup();
	const s = await session(configPath, "w");
	await assert.rejects(s.call("ledger_queue", { ledger: "../escape", item: "x", done: "d" }), /bad ledger name/);
	await assert.rejects(s.call("ledger_queue", { ledger: "/tmp/x", item: "x", done: "d" }), /bad ledger name/);
	assert.equal(existsSync(join(root, "escape.jsonl")), false);
	// only queued may create a ledger: a worker typo must not fork the protocol
	await assert.rejects(s.call("ledger_claim", { ledger: "wrok", item: "x" }), /no ledger/);
	await assert.rejects(s.call("ledger_queue", { item: "has space", done: "d" }), /bad item id/);
	await assert.rejects(s.call("ledger_checkpoint", { item: "x", sha: "zzz", evidence: "e", receipt: "r" }), /bad sha/);
	await assert.rejects(s.call("ledger_block", { item: "x", blocker: "  \n " }), /blocker is required/);
});

test("a ledger dir missing from the sandbox is called out, not created", async () => {
	const { configPath, dir } = setup();
	rmSync(dir, { recursive: true });
	const s = await session(configPath, "w");
	await assert.rejects(s.call("ledger_queue", { item: "x", done: "d" }), /missing \(not bound into this sandbox\?\)/);
	assert.equal(existsSync(dir), false);
});

test("ledger_read: cursors, filters, items view", async () => {
	const { configPath, ledger } = setup();
	const d = await session(configPath, "director");
	await d.call("ledger_queue", { item: "a", done: "a done", lane: "l1" });
	await d.call("ledger_queue", { item: "b", done: "b done", lane: "l2", depends: ["a"] });
	appendFileSync(ledger, "garbage\n");
	await d.call("ledger_claim", { item: "a" });

	assert.equal(
		await d.call("ledger_read", { since: 2 }),
		[
			"work cursor=4 claimed=1 waiting=1 bad_lines=1",
			"#4 11-08 08:00 director claimed a base=0123456789",
		].join("\n"),
	);
	assert.equal(await d.call("ledger_read", { since: 4 }), "work cursor=4 claimed=1 waiting=1 bad_lines=1\n(no events)");
	// paging with a cursor never skips: the cursor stops at the last line shown
	assert.equal(
		await d.call("ledger_read", { since: 0, limit: 1 }),
		[
			"work cursor=1 claimed=1 waiting=1 bad_lines=1",
			'#1 11-08 08:00 director queued a lane=l1 deps=- done="a done"',
			"… 2 more; read again with since=1",
		].join("\n"),
	);
	assert.match(await d.call("ledger_read", { lane: "l2" }), /\n#2 [^\n]* queued b lane=l2 deps=a done="b done"$/);
	assert.equal(
		await d.call("ledger_read", { view: "items" }),
		["work cursor=4 claimed=1 waiting=1 bad_lines=1", "a claimed @director lane=l1", "b waiting lane=l2 unmet=a"].join("\n"),
	);
	assert.equal(
		await d.call("ledger_read", { view: "items", status: "waiting" }),
		["work cursor=4 claimed=1 waiting=1 bad_lines=1", "b waiting lane=l2 unmet=a"].join("\n"),
	);
	assert.match(
		await d.call("ledger_read", { item: "b" }),
		/^work cursor=4 [^\n]*\nb waiting lane=l2 unmet=a deps=a done="b done"\n#2 /,
	);
});

test("broker: worker events wake the director as one terse user message", async () => {
	const { configPath } = setup({ brokers: { director: ["work"] }, pollMs: 60_000 });
	const d = await session(configPath, "director");
	const w = await session(configPath, "w");
	await d.call("ledger_queue", { item: "a", done: "d" });
	await w.call("ledger_claim", { item: "a" }); // not wake-worthy
	d.api.tick();
	assert.equal(d.sent.length, 0);

	await w.call("ledger_checkpoint", { item: "a", sha: "1234567", evidence: "ok", receipt: "r.log" });
	await d.call("ledger_queue", { item: "b", done: "d" }); // the broker's own writes never wake it
	d.api.tick();
	assert.equal(d.sent.length, 1);
	assert.equal(d.sent[0].opts, undefined, "idle: a plain new turn");
	assert.equal(
		d.sent[0].text,
		["tattle: work +1 cursor=4", "#3 11-08 08:00 w checkpoint a sha=1234567 ev=ok rcpt=r.log", "= a claimed @w sha=1234567 ckpts=1"].join("\n"),
	);
	assert.deepEqual(d.entries.at(-1), { type: "custom", customType: CURSOR_ENTRY, data: { path: join(configPath, "../ledgers/work.jsonl"), seq: 4 } });

	d.api.tick();
	assert.equal(d.sent.length, 1, "nothing new, no message");

	d.state.idle = false;
	await w.call("ledger_block", { item: "a", blocker: "need API" });
	d.api.tick();
	assert.deepEqual(d.sent[1].opts, { deliverAs: "followUp" }, "streaming: queued as a follow-up");
});

test("broker: one unref'd timer per session, survives reload and resumes from its cursor", async () => {
	const { configPath } = setup({ brokers: { director: "work" }, pollMs: 60_000 });
	const entries: any[] = [];
	const d1 = await session(configPath, "director", { entries, id: "s-dir" });
	const first = timers().get("s-dir");
	assert.ok(first, "a broker session starts polling");
	assert.equal(first.hasRef(), false, "the timer never keeps the process alive");

	const w = await session(configPath, "w", { id: "s-w" });
	assert.equal(timers().get("s-dir"), first, "other sessions leave it alone");
	assert.equal(timers().size, 1);
	await d1.call("ledger_queue", { item: "a", done: "d" });
	await w.call("ledger_claim", { item: "a" });
	await w.call("ledger_block", { item: "a", blocker: "b1" });
	d1.api.tick();
	assert.equal(d1.sent.length, 1);

	// /reload: the old instance shuts down, a fresh one starts on the same session
	await d1.fire("session_shutdown", { reason: "reload" });
	assert.equal(timers().has("s-dir"), false);
	await w.call("ledger_release", { item: "a" }); // lands while reloading
	const d2 = await session(configPath, "director", { entries, id: "s-dir" });
	assert.equal(first._destroyed, true, "the old timer is gone");
	assert.notEqual(timers().get("s-dir"), first);
	d2.api.tick();
	assert.equal(d2.sent.length, 1, "the event appended during the reload still wakes");
	assert.match(d2.sent[0].text, /^tattle: work \+1 cursor=4\n#4 [^\n]* w released a\n= a blocked blk=b1$/);

	// a factory re-run without a shutdown (crash path) still never doubles the timer
	const before = timers().get("s-dir");
	await session(configPath, "director", { entries, id: "s-dir" });
	assert.equal(before._destroyed, true);
	assert.equal(timers().size, 1);
});

test("broker role follows the session name", async () => {
	const { configPath } = setup({ brokers: { director: ["work"] }, pollMs: 60_000 });
	const s = await session(configPath, undefined, { id: "s1" });
	assert.equal(timers().has("s1"), false);
	s.state.name = "director";
	await s.fire("session_info_changed", { name: "director" });
	assert.ok(timers().get("s1"));
	s.state.name = "someone-else";
	await s.fire("session_info_changed", { name: "someone-else" });
	assert.equal(timers().has("s1"), false);
});

test("a broker in `pi -p` still exits", async () => {
	const { configPath } = setup({ brokers: { director: ["work"] }, pollMs: 250 });
	const ext = fileURLToPath(new URL("../src/extension.ts", import.meta.url));
	const helpers = fileURLToPath(new URL("./helpers.ts", import.meta.url));
	const script = `
		const { tattle } = await import(${JSON.stringify(ext)});
		const { fakePi } = await import(${JSON.stringify(helpers)});
		const f = fakePi("director");
		tattle(f.pi, { configPath: ${JSON.stringify(configPath)} });
		await f.fire("session_start", {});
		if (!globalThis[Symbol.for("tattle/broker")]?.size) throw new Error("broker did not start");
	`;
	const started = Date.now();
	await run(process.execPath, ["--input-type=module", "-e", script], { timeout: 10_000 });
	assert.ok(Date.now() - started < 10_000);
});

test("a claim records the commit the worker starts from", async () => {
	const { configPath, ledger } = setup();
	const d = await session(configPath, "director");
	await d.call("ledger_queue", { item: "a", done: "d" });
	await d.call("ledger_queue", { item: "b", done: "d" });
	await d.call("ledger_queue", { item: "c", done: "d" });

	const auto = await session(configPath, "w1");
	await auto.call("ledger_claim", { item: "a" });
	const given = await session(configPath, "w2", { head: () => undefined });
	const other = "fedcba9876543210fedcba9876543210fedcba98";
	await given.call("ledger_claim", { item: "b", base: other.toUpperCase() });
	await assert.rejects(given.call("ledger_claim", { item: "c" }), /cannot read this worktree's HEAD; pass base/);
	await assert.rejects(given.call("ledger_claim", { item: "c", base: "abc1234" }), /base must be a full commit sha/);

	const claims = lines(ledger).filter((l) => l.event === "claimed");
	assert.deepEqual(
		claims.map((l) => [l.item, l.base]),
		[
			["a", HEAD],
			["b", other],
		],
	);
	assert.match(await d.call("ledger_read", { item: "a" }), new RegExp(`base=${HEAD}`), "the full item view shows it");
	assert.match(await d.call("ledger_read", {}), /claimed a base=0123456789$/m, "events show it short");
});

test("gitHead reads a real checkout and is undefined outside one", () => {
	const repo = scratch();
	assert.equal(gitHead(repo), undefined);
	execFileSync("git", ["init", "-q", repo]);
	execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "x"]);
	const sha = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
	assert.equal(gitHead(repo), sha);
});
