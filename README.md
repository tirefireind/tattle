# tattle

A [pi](https://pi.dev) package that gives orchestrators and their worker agents a
small, terse protocol for talking through a shared ledger file, instead of
`printf '<json>' >> ledger.jsonl` and an orchestrator polling with `tail`.

- One tool per verb. The model supplies the fields; the tool stamps `ts` and `by`
  and picks the file. The model never supplies a path.
- Tool output is one line per event or item.
- A session configured as a **broker** is woken (a user message) when workers
  append events worth reacting to.

For a persona prompt, one line is enough:

> Report progress with the `ledger_*` tools (claim → checkpoint/discover/block → release); never edit the ledger with bash.

## Install

From a checkout of this repo, on the host that runs pi:

```bash
pi install /path/to/source/projects/tattle
```

That adds the local path to `~/.pi/agent/settings.json` `packages` (pi loads a local
package in place, so a `git pull` updates it; `/reload` picks the change up). Then
write `~/.pi/agent/tattle.json` (see below). tattle replaces the
`ledger-watch.ts` prototype: remove that file in the same change, or a broker gets
woken twice.

Sub-agent personas whose front matter restricts `tools:` need the ledger tools
listed there too, e.g. `tools: read, bash, edit, write, ledger_claim,
ledger_checkpoint, ledger_discover, ledger_block, ledger_release, ledger_read`.

## Configuration: `~/.pi/agent/tattle.json`

```json
{
  "dir": "/home/me/src/project/.tmp/ledgers",
  "default": "pr1089",
  "brokers": { "pr1089-director": ["pr1089"] },
  "wake": ["checkpoint", "blocked", "discovered", "released"],
  "pollMs": 5000
}
```

| Key       | Meaning                                                                                             |
|-----------|-----------------------------------------------------------------------------------------------------|
| `dir`     | Absolute path of the ledger directory. Every ledger is `<dir>/<name>.jsonl`; nothing else is written. |
| `default` | Ledger used when a tool call names none. Optional.                                                 |
| `brokers` | Session name → ledger name(s) that session brokers. Optional.                                      |
| `wake`    | Events that wake a broker. Default as shown.                                                       |
| `pollMs`  | Broker poll interval, ≥ 250. Default 5000.                                                         |

The file lives in pi's agent dir (`$PI_CODING_AGENT_DIR` if set), which sandboxes
may mount read-only: tattle only reads it, and re-reads it on every call, so edits
apply without `/reload`. Without a config the tools are deactivated, so an
unconfigured session pays nothing for them in its prompt. `/tattle` shows the
config, the session's identity and the broker's state.

Sandboxed workers need `dir` bound read-write. If it is missing, every call fails
with "ledger dir … is missing (not bound into this sandbox?)" rather than
creating a private copy nobody else can see.

Identity (`by`) is the pi session name, falling back to `$PI_SUBAGENT_NAME` (set by
pi-interactive-subagents), then `anon`.

## Tools

| Tool                | Who          | Writes       | Required fields                         | Optional                          |
|---------------------|--------------|--------------|-----------------------------------------|-----------------------------------|
| `ledger_queue`      | orchestrator | `queued`     | `item`, `done`                          | `lane`, `depends`, `worktree`, `note` |
| `ledger_integrate`  | orchestrator | `integrated` | `item`, `sha`                           | `evidence`, `closes`              |
| `ledger_claim`      | worker       | `claimed`    | `item`                                  | `branch`, `note`, `steal`         |
| `ledger_checkpoint` | worker       | `checkpoint` | `item`, `sha`, `evidence`, `receipt`    | `branch`, `closes`                |
| `ledger_discover`   | worker       | `discovered` | `item` (found under), `note`            | `suggest` (id for the new item)   |
| `ledger_block`      | worker       | `blocked`    | `item`, `blocker`                       | `next`, `awaits` (`owner`/`orchestrator`) |
| `ledger_release`    | worker       | `released`   | `item`                                  | `note`                            |
| `ledger_read`       | anyone       | —            | —                                       | `view`, `since`, `item`, `lane`, `status`, `by`, `limit` |

Every tool also takes `ledger` (a bare name; default from config). Free-text fields
are collapsed to one line and capped (300 chars; 600 for `done`): a ledger line
points at evidence, it is not the evidence. Rules the write tools enforce:

- `queued` is the only event that may create a ledger file; a worker's typo'd
  ledger name fails instead of forking the protocol.
- `claimed` is refused while someone else holds the item (pass `steal: true` only
  when that worker is known to be gone) and on an integrated item (re-queue first).
- Claims on items that were never queued, claims on items with unmet
  dependencies, and checkpoints/releases by a non-holder are allowed, but the
  answer says so (`! …`).

Write answers are one line, the event's position and the item's new state:

```
pr1089#131 checkpoint source-capsule-contact claimed @capsule-contact-continue lane=source sha=31798fb37a ckpts=1
```

### Reading: `ledger_read`

`view: "events"` (default) lists events; `view: "items"` lists derived item states
(most urgent first; integrated items only with `status: "integrated"`). Filters:
`item` (shows that item in full, `done` criteria included), `lane`, `status` (the
item's current state), `by`.

The **cursor** is a line number (1-based, the same as `wc -l`). Every answer starts
with `<ledger> cursor=N <counts>`; pass `since: N` next time to get only newer
events, oldest first. If more than `limit` are new, the answer stops early and
tells you the cursor to continue from, so nothing is skipped. Without `since` you
get the last `limit` events.

```
pr1089 cursor=133 blocked=1 review=1 claimed=3 ready=8 waiting=98 integrated=1
#132 11-08 08:31 population-continue blocked population-roster blk="needs Server/full-reference harness" next="ask director"
#133 11-08 08:33 capsule-contact-continue released source-capsule-contact
```

## Schema v1

This is the contract other readers (e.g. a burn-down view) build on.

- **Lines** are specified by [`schema/event.v1.schema.json`](schema/event.v1.schema.json).
  Every line tattle writes carries `"v": 1` and validates against it (tested).
- **Derived state** (`ItemState` in [`src/ledger.ts`](src/ledger.ts)) is
  specified below.
- **Stability:** within v1, changes are additive only: new optional keys, new
  event names, new derived fields. Renaming or removing a key, or changing what
  one means, bumps `v` and the schema file. Readers must ignore unknown keys and
  unknown events. Lines without `v` are the pre-tattle ad-hoc format, read
  through the aliases below.
- **Don't re-derive.** Read the state with `derive()` from `src/ledger.ts` (pure
  Node, no dependencies), or from any language through the CLI:

  ```bash
  node projects/tattle/src/cli.ts state  <ledger.jsonl>             # {schema, ledger, cursor, bad_lines, counts, items: [ItemState]}
  node projects/tattle/src/cli.ts events <ledger.jsonl> [--since N] # {schema, ledger, cursor, bad_lines, events: [event + seq]}
  ```

  This needs Node ≥ 24.2. `cursor` works the same as in `ledger_read`, so a view
  can poll `events --since <cursor>`.

## The ledger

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
| `branch`    | claimed, checkpoint             | branch the work is on                           |
| `sha`       | checkpoint, integrated          | commit                                          |
| `evidence`  | checkpoint, integrated          | one line: fail→pass test, scoped result         |
| `receipt`   | checkpoint                      | path of the full receipt/log                    |
| `closes`    | checkpoint, integrated          | labels closed                                   |
| `blocker`   | blocked                         | what blocks                                     |
| `next`      | blocked                         | first step once unblocked                       |
| `awaits`    | blocked                         | who can unblock it: `orchestrator` or `owner` (the human) |
| `suggest`   | discovered                      | suggested id for the follow-up item             |
| `note`      | queued, claimed, discovered, released | one line                                  |

Readers also accept the ad-hoc keys earlier ledgers used (`id` for `item`,
`depends-on`, `done-criteria`, and `rows_closed` for `closes`), so an existing
ledger reads the same. A pre-tattle `blocked` line has no `awaits` and counts as
awaiting the orchestrator. Lines with other `event`s (e.g. an operator's `coordination` notes) are
shown but never change an item's state. Lines that are not JSON are counted
(`bad_lines=N`) and keep their line number.

### Derived item states

| State        | Meaning                                                         |
|--------------|-----------------------------------------------------------------|
| `waiting`    | queued; some `depends` not integrated yet (listed as `unmet=`)  |
| `ready`      | queued; every dependency integrated; nobody holds it            |
| `claimed`    | a worker holds it (`@holder`), possibly with checkpoints        |
| `blocked`    | a worker stopped on a blocker                                   |
| `review`     | released with checkpoints: the orchestrator's turn to integrate |
| `integrated` | done                                                            |

Each item's derived state (`ItemState`; `null`/absent fields omitted in JSON):

| Field          | Meaning                                                                        |
|----------------|--------------------------------------------------------------------------------|
| `id`, `status` | item id; one of the states above                                               |
| `queued`       | false if the item only appeared through worker events                          |
| `lane`, `depends`, `done`, `worktree` | from the latest `queued`                                |
| `unmet`        | dependencies not yet integrated (empty unless `waiting`)                       |
| `holder`       | worker holding it (claimed, or blocked without releasing)                      |
| `branch`, `sha`| latest branch; latest checkpoint or integration sha                            |
| `pending`      | checkpoints since last queued/integrated                                       |
| `checkpoints`  | every checkpoint, oldest first: `{seq, ts, by, sha, evidence, receipt, branch, closes}` |
| `integrated`   | latest integration: `{seq, ts, by, sha, evidence, closes}`                     |
| `block`        | present exactly when `blocked`: `{seq, ts, by, blocker, next, awaits}`         |
| `closes`       | every label closed by its checkpoints and integrations, first-seen order       |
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

### Concurrency

Each event is one `write(2)` of one line on an `O_APPEND` descriptor, so writers in
different processes (and `printf >>` from a shell) never interleave inside a line;
a test races eight processes to check it. Ledger files that are symlinks are
refused. Readers only consume complete lines, so a half-written line is read on
the next pass. If a foreign writer dies mid-line, the next event is glued onto
the fragment; the reader recovers it.

## Broker wake

A session whose name is a key of `brokers` polls its ledgers every `pollMs`. When
other sessions append events listed in `wake`, it gets one user message per poll,
as a new turn when idle or `deliverAs: "followUp"` while it is working:

```
tattle: pr1089 +2 cursor=133
#132 11-08 08:31 population-continue blocked population-roster blk="needs Server/full-reference harness"
#133 11-08 08:33 capsule-contact-continue released source-capsule-contact
= population-roster blocked @population-continue lane=native blk="needs Server/full-reference harness"
= source-capsule-contact review lane=source sha=31798fb37a ckpts=1
```

- The broker's own events never wake it. At most 25 events are shown per ledger;
  the rest are a `ledger_read since=…` away.
- The cursor is saved in the session (a `tattle-cursor` custom entry), so a
  restarted or resumed broker is woken for what it missed instead of skipping it.
  A session that has never brokered starts at the end of the ledger.
- The timer is `unref()`'d (a `pi -p` or RPC broker still exits), lives in a
  process-wide registry keyed by session, and is replaced, never doubled, by
  `/reload`.
- The role follows the session's name: a session renamed into (or out of) a
  broker role starts (or stops) polling.

## Development

```bash
bazel test //projects/tattle/...
```

The sources are TypeScript that pi loads directly; tests run them under a pinned
Node (`@nodejs_linux_x64`, type stripping) with `node:test`. `src/ledger.ts` (file
format, state machine, rendering) and `src/config.ts` are pure Node;
`src/extension.ts` takes its config path as an argument and is tested against a
fake `pi`; `src/index.ts` is the pi entry point; `src/cli.ts` is the JSON read
side.
