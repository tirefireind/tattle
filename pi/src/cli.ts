// tattle's read side as JSON, for things that are not pi (arson, scripts):
//
//   node src/cli.ts state    <ledger.jsonl>             derived item states
//   node src/cli.ts events   <ledger.jsonl> [--since N]  normalised events after cursor N
//   node src/cli.ts snapshot <ledger.jsonl>             both, from one read of the file
//
// Each prints one JSON document specified by ../schema/state.v1.schema.json, the
// boundary every reader builds on. Node >= 24.2 runs this TypeScript directly; it
// needs nothing but the files in src/.
import { derive, Ledger, SCHEMA_VERSION, STATUSES } from "./ledger.ts";

export function run(argv: string[]): { code: number; out: string } {
	const [cmd, path, ...rest] = argv;
	const usage = "usage: tattle state <ledger.jsonl> | tattle events <ledger.jsonl> [--since N] | tattle snapshot <ledger.jsonl>";
	if (!path || (cmd !== "state" && cmd !== "events" && cmd !== "snapshot")) return { code: 2, out: usage };
	let since = 0;
	for (let i = 0; i < rest.length; i++) {
		if (cmd === "events" && rest[i] === "--since" && /^\d+$/.test(rest[i + 1] ?? "")) since = Number(rest[++i]);
		else return { code: 2, out: usage };
	}
	const ledger = new Ledger(path).refresh();
	const head = { schema: SCHEMA_VERSION, kind: cmd, ledger: path, cursor: ledger.lines, bad_lines: ledger.bad };
	if (cmd === "events") return { code: 0, out: JSON.stringify({ ...head, events: ledger.since(since) }) };
	const items = [...derive(ledger.events).values()];
	const counts = Object.fromEntries(STATUSES.map((st) => [st, items.filter((it) => it.status === st).length]));
	if (cmd === "state") return { code: 0, out: JSON.stringify({ ...head, counts, items }) };
	return { code: 0, out: JSON.stringify({ ...head, counts, items, events: ledger.events }) };
}

if (import.meta.main) {
	const { code, out } = run(process.argv.slice(2));
	(code ? process.stderr : process.stdout).write(`${out}\n`);
	process.exitCode = code;
}
