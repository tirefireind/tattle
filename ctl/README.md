# tattle/ctl

`tattlectl`: [tattle](../README.md) ledgers for people and scripts. Read-only:
agents write through the pi tools, and nobody should be hand-appending lines.

```text
tattlectl [--config FILE] [--dir DIR] [--rows FILE] COMMAND
  ls                                    every ledger in the dir
  items [LEDGER] [--lane L] [--status S] [--limit N]
  show ITEM [LEDGER]                    one item in full, and its events
  log [LEDGER] [--since N] [--item I] [--by W] [--limit N] [-f]
  check [LEDGER]                        lint the lines; exit 1 on problems
  rows [LEDGER] [--all]                 acceptance rows not landed (--all: every row)
  state|events|snapshot LEDGER [--since N]   JSON (schema/state.v1)
```

- **`items`, `log`, `show`** print exactly what an agent's `ledger_read` returns
  (the same `readView` in `pi/src/ledger.ts`), so what you see is what the
  director saw. `log -f` keeps printing new events until interrupted.
- **`check`** is for ledgers people or scripts still write by hand. It flags
  lines that are not JSON, `v: 1` lines that break `schema/event.v1`, and stamps
  that are unreadable or ahead of the clock. When the ledger declares
  acceptance rows, it also flags every `closes` (checkpoint, integrated) or
  `rows` (queued) entry naming no declared row:
  `#384 checkpoint retirement-declared-source-baseline closes: "retirement-declared-source-baseline" is not an acceptance row`.
- **`rows`** is the burn-down: `rows_open=N/M` and friends, then each
  baseline-open row not yet landed with what closed it and the items advancing
  it, then the strays and the live items on no row.
- **`state`, `events`, `snapshot`** print the documents
  `schema/state.v1.schema.json` specifies. This is how anything that is not pi
  reads a ledger. arson uses `snapshot`.

A `LEDGER` is a bare name resolved the way the tools resolve it (`dir` and
`default` from `<agent dir>/tattle.json`, i.e. `$PI_CODING_AGENT_DIR` or
`~/.pi/agent`, with `--dir` overriding `dir`), or a path to a `.jsonl` file. The
commands people type refuse a ledger that does not exist; the JSON commands
read it as empty, like every tattle reader. The ledger's acceptance rows are
`<ledger>.rows.json` beside it; `--rows FILE` reads them from FILE instead, e.g.
to lint a ledger against a declaration before installing it.

## Running it

Node ≥ 24.2 runs it straight from a checkout. From the root of a tattle clone
([github.com/tirefireind/tattle](https://github.com/tirefireind/tattle)), or from
`projects/tattle` in the monorepo:

```bash
alias tattlectl="node $PWD/ctl/tattlectl.ts"
tattlectl items pr1089 --status blocked
node --test ctl/tests/*.test.ts
```

In the monorepo, Bazel runs it with the pinned Node:

```bash
bazel run //projects/tattle/ctl:tattlectl -- log pr1089 -f
```

```bash
bazel test //projects/tattle/ctl:test
```
