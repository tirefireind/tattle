// tattle's read side as JSON, for things that are not pi (dashboards, scripts):
//
//   node src/cli.ts state  <ledger.jsonl>             derived item states
//   node src/cli.ts events <ledger.jsonl> [--since N]  normalised events after cursor N
//
// Both print one JSON document whose shape is versioned by `schema` (see README,
// "Schema v1"). Node >= 24.2 runs this TypeScript directly; it needs nothing but
// the files in src/.
import { derive, Ledger, SCHEMA_VERSION, STATUSES } from "./ledger.ts";

export function run(argv: string[]): { code: number; out: string } {
	const [cmd, path, ...rest] = argv;
	const usage = "usage: tattle state <ledger.jsonl> | tattle events <ledger.jsonl> [--since N]";
	if (!path || (cmd !== "state" && cmd !== "events")) return { code: 2, out: usage };
	let since = 0;
	for (let i = 0; i < rest.length; i++) {
		if (rest[i] === "--since" && /^\d+$/.test(rest[i + 1] ?? "")) since = Number(rest[++i]);
		else return { code: 2, out: usage };
	}
	const ledger = new Ledger(path).refresh();
	const head = { schema: SCHEMA_VERSION, ledger: path, cursor: ledger.lines, bad_lines: ledger.bad };
	if (cmd === "events") return { code: 0, out: JSON.stringify({ ...head, events: ledger.since(since) }) };
	const items = [...derive(ledger.events).values()];
	const counts = Object.fromEntries(STATUSES.map((st) => [st, items.filter((it) => it.status === st).length]));
	return { code: 0, out: JSON.stringify({ ...head, counts, items }) };
}

if (import.meta.main) {
	const { code, out } = run(process.argv.slice(2));
	(code ? process.stderr : process.stdout).write(`${out}\n`);
	process.exitCode = code;
}
