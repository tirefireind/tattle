import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_POLL_MS, DEFAULT_WAKE, ledgerPath, loadConfig, parseConfig } from "../src/config.ts";

const ok = (text: string) => {
	const r = parseConfig(text);
	if (!r.ok) throw new Error(r.error);
	return r.config;
};
const err = (text: string) => {
	const r = parseConfig(text);
	assert.equal(r.ok, false);
	return r.ok ? "" : r.error;
};

test("parseConfig: defaults and shapes", () => {
	const c = ok('{"dir": "/srv/ledgers/", "brokers": {"director": "pr1", "both": ["a", "b"]}}');
	assert.equal(c.dir, "/srv/ledgers");
	assert.equal(c.default, undefined);
	assert.deepEqual(c.brokers, { director: ["pr1"], both: ["a", "b"] });
	assert.deepEqual(c.wake, DEFAULT_WAKE);
	assert.equal(c.pollMs, DEFAULT_POLL_MS);
	assert.deepEqual(ok('{"dir": "/x", "wake": ["blocked"], "pollMs": 1000.7}').wake, ["blocked"]);
});

test("parseConfig: rejects what it does not understand", () => {
	assert.match(err("nope"), /not JSON/);
	assert.match(err('{"dir": "rel/path"}'), /absolute/);
	assert.match(err('{"dir": "/x", "dirs": []}'), /unknown key/);
	assert.match(err('{"dir": "/x", "default": "../up"}'), /default/);
	assert.match(err('{"dir": "/x", "brokers": {"d": ["a/b"]}}'), /brokers\.d/);
	assert.match(err('{"dir": "/x", "wake": ["exploded"]}'), /wake/);
	assert.match(err('{"dir": "/x", "pollMs": 10}'), /pollMs/);
});

test("loadConfig distinguishes missing from broken", () => {
	const r = loadConfig("/nonexistent/tattle.json");
	assert.equal(r.ok, false);
	assert.equal(!r.ok && r.missing, true);
});

test("ledgerPath confines every name to <dir>/<name>.jsonl", () => {
	const c = ok('{"dir": "/srv/ledgers", "default": "pr1089"}');
	assert.deepEqual(ledgerPath(c, undefined), { name: "pr1089", path: "/srv/ledgers/pr1089.jsonl" });
	assert.deepEqual(ledgerPath(c, "other.jsonl"), { name: "other", path: "/srv/ledgers/other.jsonl" });
	assert.deepEqual(ledgerPath(c, "v1.2"), { name: "v1.2", path: "/srv/ledgers/v1.2.jsonl" });
	for (const bad of ["../x", "a/b", "/etc/passwd", ".hidden", "a..b", "a\nb", "~/x"]) {
		assert.throws(() => ledgerPath(c, bad), /bad ledger name/, bad);
	}
	assert.throws(() => ledgerPath(ok('{"dir": "/x"}'), undefined), /no ledger named/);
});
