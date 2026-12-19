# tattle

A ledger protocol for agents that coordinate through append-only files, and the
human who has to watch them do it. An orchestrator queues items, workers claim,
checkpoint, block and release them, and the orchestrator integrates; everyone
appends one JSON line per event to `<repo>/.tmp/ledgers/<name>.jsonl`.

Three parts, on either side of one boundary:

| Part | What | Who uses it |
|---|---|---|
| [`pi/`](pi/README.md) | The pi package: one `ledger_*` tool per verb, broker wake, and the only implementation of the state machine (`src/ledger.ts`). TypeScript. | The agents |
| [`ctl/`](ctl/README.md) | `tattlectl`: that state machine for people and scripts. `items`, `log`, `show` print what `ledger_read` gives an agent; `check` lints hand-written lines; `rows` prints the acceptance burn-down; `state`, `events`, `snapshot` print the JSON documents `state.v1` specifies. Read-only. | The owner, scripts, arson |
| [`arson/`](arson/README.md) | The state viewer: a read-only web page per ledger showing what needs the owner, who holds what, and the acceptance burn-down. Python. Monorepo only: the exported repo leaves it out. | The human owner |
| [`schema/`](schema) | The boundary: `event.v1` (a ledger line), `rows.v1` (a ledger's acceptance rows) and `state.v1` (what `tattlectl` prints). | All |

arson never reads a ledger line or derives a state itself. It runs `tattlectl
snapshot` and validates every document against `schema/state.v1.schema.json`
before using it, so the two cannot drift apart:

- tattle's tests check that every line its tools write fits `event.v1`, and
  every `tattlectl` document declares exactly what `state.v1` declares;
- arson's tests run the real `tattlectl` under the same pinned Node and validate its
  output with a complete JSON Schema validator; they also check that arson's
  models declare exactly the schema's fields, and that the schema rejects
  inconsistent states (blocked with no blocker, waiting with nothing unmet, …);
- at runtime arson refuses any document that does not validate, and says so on
  the page.

## The contract

### Schema v1

- **Lines** are specified by [`schema/event.v1.schema.json`](schema/event.v1.schema.json).
  Every line tattle writes carries `"v": 1` and validates against it (tested).
- **Read-side documents** (what `tattlectl` prints: derived state, normalised
  events, or both) are specified by
  [`schema/state.v1.schema.json`](schema/state.v1.schema.json). It declares every
  field, and nothing else may appear (`additionalProperties: false`): a new
  field lands in the schema in the same change that emits it.
- **Stability:** within v1, changes are additive only: new optional keys, new
  event names, new derived fields. Renaming or removing a key, or changing what
  one means, bumps `v` and the schema file. Readers must ignore unknown keys and
  unknown events. Lines without `v` are the pre-tattle ad-hoc format, read
  through the aliases below.
- **Don't re-derive.** Read the state with `derive()` from `pi/src/ledger.ts`
  (pure Node, no dependencies), or from any language through `tattlectl`:

  ```bash
  tattlectl state    <ledger>             # {schema, kind, ledger, cursor, bad_lines, counts, items}
  tattlectl events   <ledger> [--since N] # {schema, kind, ledger, cursor, bad_lines, events}
  tattlectl snapshot <ledger>             # all of it, from one read of the file
  ```

  This needs Node ≥ 24.2. `cursor` works the same as in `ledger_read`, so a view
  can poll `events --since <cursor>`.

### The ledger

Append-only JSONL, one event per line. Lines written by tattle:

| Field       | Events                          | Meaning                                         |
|-------------|---------------------------------|-------------------------------------------------|
| `v`         | all                             | line format version: `1`                        |
| `ts`        | all                             | UTC ISO-8601, stamped by the tool               |
| `by`        | all                             | author's session name, stamped by the tool      |
| `event`     | all                             | one of the seven verbs                          |
| `item`      | all                             | item id                                         |
| `lane`      | queued                          | workstream                                      |
| `depends`   | queued                          | item ids that must be integrated first          |
| `done`      | queued                          | done-criteria                                   |
| `worktree`  | queued                          | where the item is worked                        |
| `rows`      | queued                          | acceptance rows the item advances (declared rows only) |
| `branch`    | claimed, checkpoint             | branch the work is on                           |
| `base`      | claimed                         | full commit the worker starts from (its worktree's HEAD, recorded by the tool) |
| `sha`       | checkpoint, integrated          | commit                                          |
| `evidence`  | checkpoint, integrated          | one line: fail→pass test, scoped result         |
| `receipt`   | checkpoint                      | path of the full receipt/log                    |
| `closes`    | checkpoint, integrated          | acceptance rows closed (declared rows only)     |
| `blocker`   | blocked                         | what blocks                                     |
| `next`      | blocked                         | first step once unblocked                       |
| `awaits`    | blocked                         | who can unblock it: `orchestrator` or `owner` (the human) |
| `suggest`   | discovered                      | suggested id for the follow-up item             |
| `note`      | queued, claimed, discovered, released | one line                                  |

Readers also accept the ad-hoc keys earlier ledgers used (`id` for `item`,
`depends-on`, `done-criteria`, `rows_closed` for `closes`, and `label` on a
queued line for its one row), so an existing
ledger reads the same. A pre-tattle `blocked` line has no `awaits` and counts as
awaiting the orchestrator. Lines with other `event`s (e.g. an operator's `coordination` notes) are
shown but never change an item's state. Lines that are not JSON are counted
(`bad_lines=N`) and keep their line number.

#### Derived item states

| State        | Meaning                                                         |
|--------------|-----------------------------------------------------------------|
| `waiting`    | queued; some `depends` not integrated yet (listed as `unmet=`)  |
| `ready`      | queued; every dependency integrated; nobody holds it            |
| `claimed`    | a worker holds it (`@holder`), possibly with checkpoints        |
| `blocked`    | a worker stopped on a blocker                                   |
| `review`     | released with checkpoints: the orchestrator's turn to integrate |
| `integrated` | done                                                            |

Each item's derived state (`ItemState`, the `item` definition in the state schema; absent fields are omitted):

| Field          | Meaning                                                                        |
|----------------|--------------------------------------------------------------------------------|
| `id`, `status` | item id; one of the states above                                               |
| `queued`       | false if the item only appeared through worker events                          |
| `lane`, `depends`, `done`, `worktree` | from the latest `queued`                                |
| `rows`         | acceptance rows it advances, from the latest `queued` naming any, as written   |
| `unmet`        | dependencies not yet integrated (empty unless `waiting`)                       |
| `holder`       | worker holding it (claimed, or blocked without releasing)                      |
| `branch`, `sha`| latest branch; latest checkpoint or integration sha                            |
| `base`         | the commit the latest claim started from (absent for pre-tattle claims)        |
| `pending`      | checkpoints since last queued/integrated                                       |
| `checkpoints`  | every checkpoint, oldest first: `{seq, ts, by, sha, evidence, receipt, branch, closes}` |
| `integrated`   | latest integration: `{seq, ts, by, sha, evidence, closes}`                     |
| `block`        | present exactly when `blocked`: `{seq, ts, by, blocker, next, awaits}`         |
| `closes`       | every label closed by its checkpoints and integrations, first-seen order, as written |
| `discovered`   | follow-ups found under it: `{seq, ts, by, note, suggest}`                      |
| `firstSeq`, `lastSeq`, `updated` | first/last line touching the item; ts of the last         |

Blockers waiting on the human are the items with `status: "blocked"` and
`block.awaits: "owner"`.

Transitions:

- `queued` → `ready`/`waiting`. Re-queuing a live item only updates its metadata;
  re-queuing an integrated item reopens it; re-queuing an unheld blocked item
  unblocks it.
- `claimed` → `claimed` (clears any blocker).
- `checkpoint` → `claimed`, one more pending checkpoint.
- `blocked` → `blocked` until the next `claimed`, `checkpoint`, `queued` or `integrated`.
- `released` → `review` if checkpoints are pending; `blocked` stays `blocked`;
  otherwise back to `ready`/`waiting`.
- `integrated` → `integrated`; pending checkpoints reset.
- `discovered` changes nothing; it is counted on the item (`found=N`) and wakes
  the broker so it can queue the follow-up.

### Acceptance rows

A burn-down counts down a fixed set of acceptance rows (for contact-light PR1089,
the 90 original test labels, 59 open at baseline). A ledger declares them in
`<dir>/<name>.rows.json` beside `<name>.jsonl`
([`schema/rows.v1.schema.json`](schema/rows.v1.schema.json)):

```json
{"rows": [{"label": "//packages/game:test_x", "status": "OPEN", "family": "renderer"}, …]}
```

That is the shape of contact-light's `consumer-acceptance-ledger.json`, so the
file can be copied in as is; other keys are ignored. A row whose `status` is
`OPEN` is open at baseline; any other status was closed before the ledger started.

Once a ledger declares rows:

- `closes` and `rows` name declared rows and nothing else. The tools refuse
  anything else (`closes: "flight-closed-declared-manifest" is not an acceptance
  row of pr1089`); a prerequisite item checkpoints without `closes`.
  `tattlectl check` flags such entries in lines already written.
- Readers count only declared rows. `state` and `snapshot` documents carry an
  `acceptance` section (`Acceptance` in `pi/src/rows.ts`): per row, whether it is
  `open`, `reported` (a checkpoint or integration closes it), `landed` (an item
  closing it is integrated now) or `closed-before`, and which items advance it;
  the headline counts; `strays`, the entries naming no declared row (they count
  for nothing); and `unmapped`, the live items advancing no row.
- `ledger_read` and `tattlectl items` put the headline in their header:
  `rows_open=58/59` (baseline-open rows nothing closes yet, of those open at
  baseline), then `unlanded=`, `unmapped=` and `strays=` when nonzero.

Without a declaration, `closes` takes any single-token label and `rows` is refused.

## Development

In the monorepo:

```bash
bazel test //projects/tattle/...
```

tattle is exported to [github.com/tirefireind/tattle](https://github.com/tirefireind/tattle)
without arson. From a clone, with Node >= 24.2:

```bash
node --test pi/tests/*.test.ts ctl/tests/*.test.ts
```
