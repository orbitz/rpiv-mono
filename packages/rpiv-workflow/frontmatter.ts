/**
 * Frontmatter readers — pure extraction and field reads over markdown
 * content. No fs access, no state: bytes in, values out.
 *
 * The extraction rule mirrors Pi's `parseFrontmatter` exactly: normalise
 * line endings and strip a leading BOM; when the document starts with
 * `---`, the first `\n---` closes the block. ONE deliberate difference:
 * malformed YAML never throws here — it degrades to "no data" and the
 * caller decides. A caller that KNOWS a key must exist reads through
 * `readFrontmatterField`, which raises a `StagePreflightError` of kind
 * `"invariant"` when the block IS present but the key is absent — an
 * authoring-time-knowable violation, so validation should have caught it.
 */

import { parse } from "yaml";
import { invariantPreflight } from "./stage-errors.ts";

/** The result of extracting frontmatter from one document. */
export interface FrontmatterExtraction {
	/** Raw YAML text between the fences; `undefined` when no block is present. */
	block: string | undefined;
	/** The document body after the block, trimmed (Pi's trim). */
	body: string;
}

/** Turns a raw YAML block into a plain object; `null` on any failure or non-object result. */
export type FrontmatterReader = (yamlBlock: string) => Record<string, unknown> | null;

/** Default reader — `yaml` parse, fail-soft to `null`. */
const defaultReader: FrontmatterReader = (yamlBlock) => {
	let parsed: unknown;
	try {
		parsed = parse(yamlBlock);
	} catch {
		return null;
	}
	return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
		? (parsed as Record<string, unknown>)
		: null;
};

/**
 * Split content into its frontmatter block and body. Mirrors Pi's rule:
 * a document not starting with `---` has no block, and the FIRST `\n---`
 * closes it — even when body text later contains `---` lines.
 */
export function extractFrontmatter(content: string): FrontmatterExtraction {
	const normalized = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
	if (!normalized.startsWith("---")) return { block: undefined, body: normalized };
	const end = normalized.indexOf("\n---", 3);
	if (end === -1) return { block: undefined, body: normalized };
	return { block: normalized.slice(4, end), body: normalized.slice(end + 4).trim() };
}

/** Read the raw YAML block from `content`; `undefined` when no block is present. */
export function readFrontmatterBlock(content: string): string | undefined {
	return extractFrontmatter(content).block;
}

/** Read every frontmatter key. Degrades to `{}` when no block is present or the YAML will not parse. Never throws. */
export function readFrontmatterData(content: string): Record<string, unknown> {
	const block = readFrontmatterBlock(content);
	if (block === undefined) return {};
	return defaultReader(block) ?? {};
}

/** Read one key through the default YAML arm. */
export function readFrontmatterField(content: string, key: string, who?: string): unknown;
/** Read one key through an injected reader (any shape the caller needs). */
export function readFrontmatterField(content: string, key: string, who: string, reader: FrontmatterReader): unknown;
export function readFrontmatterField(content: string, key: string, who?: string, reader?: FrontmatterReader): unknown {
	const attribution = who ?? "frontmatter";
	const block = readFrontmatterBlock(content);
	if (block === undefined) return undefined;
	const data = (reader ?? defaultReader)(block);
	if (data === null) return undefined; // malformed YAML — the caller decides what an unparseable header means
	if (!(key in data)) {
		throw invariantPreflight(attribution, `${attribution}: frontmatter block carries no '${key}' key`);
	}
	return data[key];
}
