// Shared fixtures: scratch dirs under Bazel's TEST_TMPDIR, and a fake `pi`.
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export function scratch(): string {
	const root = process.env.TEST_TMPDIR ?? tmpdir();
	mkdirSync(root, { recursive: true });
	return mkdtempSync(join(root, "tattle-"));
}

/** A ledger dir plus a tattle.json pointing at it. */
export function setup(extra: Record<string, unknown> = {}) {
	const root = scratch();
	const dir = join(root, "ledgers");
	mkdirSync(dir);
	const configPath = join(root, "tattle.json");
	writeFileSync(configPath, JSON.stringify({ dir, default: "work", ...extra }));
	return { root, dir, configPath, ledger: join(dir, "work.jsonl") };
}

type Handler = (event: unknown, ctx: unknown) => unknown;

export interface Fake {
	pi: any;
	ctx: any;
	tools: Map<string, any>;
	sent: Array<{ text: string; opts?: { deliverAs?: string } }>;
	entries: Array<Record<string, unknown>>;
	notes: string[];
	active: string[];
	state: { idle: boolean; name?: string };
	fire(event: string, payload?: unknown): Promise<void>;
	call(tool: string, params: Record<string, unknown>): Promise<string>;
}

/** Just enough of ExtensionAPI/ExtensionContext for tattle. `entries` is the session branch; reuse `sessionId` to model a /reload. */
export function fakePi(name?: string, entries: Array<Record<string, unknown>> = [], sessionId: string = randomUUID()): Fake {
	const tools = new Map<string, any>();
	const handlers = new Map<string, Handler[]>();
	const sent: Fake["sent"] = [];
	const notes: string[] = [];
	const state = { idle: true, name };
	const f: Fake = {
		tools,
		sent,
		entries,
		notes,
		state,
		active: ["read", "bash"],
		pi: {
			registerTool(t: any) {
				tools.set(t.name, t);
				f.active.push(t.name);
			},
			registerCommand() {},
			on(ev: string, h: Handler) {
				handlers.set(ev, [...(handlers.get(ev) ?? []), h]);
			},
			getSessionName: () => state.name,
			sendUserMessage(text: string, opts?: { deliverAs?: string }) {
				if (!state.idle && !opts?.deliverAs) throw new Error("streaming without deliverAs");
				sent.push({ text, opts });
			},
			appendEntry(customType: string, data: unknown) {
				entries.push({ type: "custom", customType, data });
			},
			getActiveTools: () => [...f.active],
			setActiveTools(names: string[]) {
				f.active = names;
			},
		},
		ctx: {
			isIdle: () => state.idle,
			sessionManager: { getBranch: () => entries, getSessionId: () => sessionId, getSessionFile: () => undefined },
			ui: {
				setStatus() {},
				notify(m: string) {
					notes.push(m);
				},
			},
		},
		async fire(event, payload = {}) {
			for (const h of handlers.get(event) ?? []) await h(payload, f.ctx);
		},
		async call(tool, params) {
			const t = tools.get(tool);
			if (!t) throw new Error(`no tool ${tool}`);
			const r = await t.execute("call-1", params, undefined, undefined, f.ctx);
			return r.content.map((c: { text: string }) => c.text).join("\n");
		},
	};
	return f;
}
