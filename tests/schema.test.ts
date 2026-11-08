// The published contract: every line the tools write validates against
// schema/event.v1.schema.json, and `cli.ts` exposes derived state as JSON.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { run } from "../src/cli.ts";
import { tattle } from "../src/extension.ts";
import { fakePi, setup } from "./helpers.ts";

const schema = JSON.parse(readFileSync(new URL("../schema/event.v1.schema.json", import.meta.url), "utf8"));

/** Just the JSON Schema the v1 file uses: required, const, enum, string/array types, pattern, if/then. */
function violations(line: Record<string, unknown>): string[] {
	const out: string[] = [];
	const check = (o: Record<string, unknown>, required: string[]) => {
		for (const k of required) if (!(k in o)) out.push(`missing ${k}`);
	};
	check(line, schema.required);
	for (const [k, v] of Object.entries(line)) {
		const p = schema.properties[k];
		if (!p) {
			out.push(`unknown key ${k}`);
			continue;
		}
		if ("const" in p && v !== p.const) out.push(`${k} != ${p.const}`);
		if (p.enum && !p.enum.includes(v)) out.push(`${k} not in enum`);
		if (p.type === "string" && typeof v !== "string") out.push(`${k} not a string`);
		if (p.type === "array" && !(Array.isArray(v) && v.every((x) => typeof x === "string"))) out.push(`${k} not a string[]`);
		if (p.pattern && !new RegExp(p.pattern).test(String(v))) out.push(`${k} fails ${p.pattern}`);
	}
	for (const rule of schema.allOf) {
		if (line.event === rule.if.properties.event.const) check(line, rule.then.required);
	}
	return out;
}

async function everyVerb() {
	const env = setup();
	const mk = async (name: string) => {
		const f = fakePi(name);
		tattle(f.pi, { configPath: env.configPath, env: {} });
		await f.fire("session_start", {});
		return f;
	};
	const d = await mk("director");
	const w = await mk("worker");
	await d.call("ledger_queue", { item: "a", done: "d", lane: "l", depends: [], worktree: "/wt", note: "n" });
	await w.call("ledger_claim", { item: "a", branch: "b", note: "n" });
	await w.call("ledger_checkpoint", { item: "a", sha: "1234567", evidence: "e", receipt: "r", branch: "b", closes: ["row-1"] });
	await w.call("ledger_discover", { item: "a", note: "n", suggest: "a-2" });
	await w.call("ledger_block", { item: "a", blocker: "needs a decision", next: "ask", awaits: "owner" });
	await w.call("ledger_release", { item: "a", note: "n" });
	await d.call("ledger_integrate", { item: "a", sha: "7654321", evidence: "e", closes: ["row-1"] });
	return env;
}

test("every line the tools write is a valid v1 line", async () => {
	const { ledger } = await everyVerb();
	const lines = readFileSync(ledger, "utf8").trimEnd().split("\n").map((l) => JSON.parse(l));
	assert.deepEqual(
		lines.map((l) => l.event),
		["queued", "claimed", "checkpoint", "discovered", "blocked", "released", "integrated"],
	);
	for (const l of lines) assert.deepEqual(violations(l), [], JSON.stringify(l));
	assert.deepEqual(violations({ v: 1, ts: "t", by: "b", event: "blocked", item: "a", blocker: "x" }), ["missing awaits"], "the checker checks");
});

test("cli: derived state and events as versioned JSON", async () => {
	const { ledger } = await everyVerb();
	const state = run(["state", ledger]);
	assert.equal(state.code, 0);
	const doc = JSON.parse(state.out);
	assert.equal(doc.schema, 1);
	assert.equal(doc.cursor, 7);
	assert.equal(doc.counts.integrated, 1);
	const [a] = doc.items;
	assert.equal(a.status, "integrated");
	assert.equal(a.lane, "l");
	assert.deepEqual(a.closes, ["row-1"]);
	assert.deepEqual(
		a.checkpoints.map((c: { sha: string; evidence: string; receipt: string; by: string }) => [c.sha, c.evidence, c.receipt, c.by]),
		[["1234567", "e", "r", "worker"]],
	);
	assert.equal(a.integrated.sha, "7654321");
	assert.equal(a.discovered[0].suggest, "a-2");

	const evs = JSON.parse(run(["events", ledger, "--since", "4"]).out);
	assert.equal(evs.schema, 1);
	assert.deepEqual(
		evs.events.map((e: { seq: number; event: string }) => [e.seq, e.event]),
		[
			[5, "blocked"],
			[6, "released"],
			[7, "integrated"],
		],
	);
	assert.equal(evs.events[0].awaits, "owner");
	assert.equal(run(["bogus"]).code, 2);
});

test("an owner-awaiting blocker is flagged in the derived state and the terse views", async () => {
	const env = setup();
	const f = fakePi("worker");
	tattle(f.pi, { configPath: env.configPath, env: {} });
	await f.fire("session_start", {});
	await f.call("ledger_queue", { item: "a", done: "d" });
	assert.equal(
		await f.call("ledger_block", { item: "a", blocker: "license question", awaits: "owner" }),
		'work#2 blocked a blocked @worker blk="license question" awaits=owner',
	);
	assert.match(await f.call("ledger_read", {}), /\n#2 [^\n]* blocked a blk="license question" awaits=owner$/);
	await assert.rejects(f.call("ledger_block", { item: "a", blocker: "x", awaits: "god" }), /awaits must be one of/);
});
