// The two schemas in ../../schema, as checks tattle can run on itself: the lines
// it (or anyone) writes against event.v1, and the documents tattlectl prints
// against state.v1. These implement just the parts of JSON Schema those files
// use; arson validates the same documents with a complete validator.
//
// Not imported by the pi extension: only tattlectl and the tests use it.
import { readFileSync } from "node:fs";

const load = (name: string) => JSON.parse(readFileSync(new URL(`../../schema/${name}`, import.meta.url), "utf8"));
const schema = load("event.v1.schema.json");
const stateSchema = load("state.v1.schema.json");

/** Keys a read-side document (or a nested object of it) has that its schema does not declare, or lacks. */
export function stateViolations(doc: Record<string, unknown>): string[] {
	const out: string[] = [];
	const fit = (where: string, o: Record<string, unknown>, def: { required?: string[]; properties: Record<string, unknown> }) => {
		for (const k of def.required ?? []) if (!(k in o)) out.push(`${where}: missing ${k}`);
		for (const k of Object.keys(o)) if (!(k in def.properties)) out.push(`${where}: undeclared ${k}`);
	};
	const defs = stateSchema.$defs;
	const stamped = (d: { required: string[]; properties: Record<string, unknown> }) => ({
		required: [...defs.stamp.required, ...d.required],
		properties: { ...defs.stamp.properties, ...d.properties },
	});
	fit("doc", doc, stateSchema);
	for (const ev of (doc.events ?? []) as Record<string, unknown>[]) fit(`event#${ev.seq}`, ev, defs.event);
	for (const it of (doc.items ?? []) as Record<string, unknown>[]) {
		fit(`item ${it.id}`, it, defs.item);
		for (const c of it.checkpoints as Record<string, unknown>[]) fit(`item ${it.id} checkpoint`, c, stamped(defs.checkpoint));
		for (const d of it.discovered as Record<string, unknown>[]) fit(`item ${it.id} discovery`, d, stamped(defs.discovery));
		if (it.integrated) fit(`item ${it.id} integrated`, it.integrated as Record<string, unknown>, stamped(defs.integration));
		if (it.block) fit(`item ${it.id} block`, it.block as Record<string, unknown>, stamped(defs.block));
		if (it.discarded) fit(`item ${it.id} discarded`, it.discarded as Record<string, unknown>, stamped(defs.discard));
	}
	const acc = doc.acceptance as Record<string, unknown> | undefined;
	if (acc) {
		fit("acceptance", acc, defs.acceptance);
		for (const r of acc.rows as Record<string, unknown>[]) {
			fit(`row ${r.label}`, r, defs.row);
			for (const k of ["reported", "landed"]) if (r[k]) fit(`row ${r.label} ${k}`, r[k] as Record<string, unknown>, defs.closure);
		}
		for (const st of acc.strays as Record<string, unknown>[]) fit(`stray #${st.seq}`, st, defs.stray);
	}
	return out;
}

/** Just the JSON Schema the v1 file uses: required, const, enum, string/array types, pattern, if/then. */
export function lineViolations(line: Record<string, unknown>): string[] {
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
