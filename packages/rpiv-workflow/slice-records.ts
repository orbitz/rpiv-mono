/**
 * Slice-record readers — pure parsers over the slice-map and design
 * artifact grammar. Content goes in, records come out: no fs reads, no
 * run state. The convention layer (which owns the channel plumbing) can
 * build on these without this package reaching into it.
 *
 * `parseSliceRecords` derive-checks the frontmatter `slices:` array
 * against the body's `## Slice N:` headings and the declared
 * `slice_count` scalar. A mismatch means the producer's rebuild was
 * skipped or the array went stale, so it raises a `StagePreflightError`
 * of kind `"halt"` attributed to `who` — dispatching a wrong unit list
 * is worse than halting. `who` stays positional-first so a convention
 * layer swapping in its own reader is a rename, not a reshuffle.
 */

import { basename } from "node:path";
import { readFrontmatterData } from "./frontmatter.ts";
import { haltPreflight } from "./stage-errors.ts";

/** One entry of a slice map's `slices:` frontmatter array. */
export interface SliceRecord {
	n: number;
	title: string;
}

/** One frozen coverage unit a slice map declares in its `coverage:` frontmatter. */
export interface CoverageUnit {
	id: string;
	brief: string;
}

/** Optional context for error attribution. `path` appears in messages only. */
export interface SliceRecordsOpts {
	/** The document path, when the caller has one — quoted in failure messages. */
	path?: string;
}

const SLICE_HEADING_SOURCE = String.raw`^## Slice (\d+):`;

/** `## Slice N:` headings — the source of truth a slice map's `slices:` array derives from. */
export const SLICE_HEADING_RE = new RegExp(SLICE_HEADING_SOURCE, "gm");

/** Same pattern, single-line form — used by the fence-aware counter below. */
const SLICE_HEADING_LINE_RE = new RegExp(SLICE_HEADING_SOURCE);

/** A design filename encodes its slice as `…slice-<N>…` — the design-fanout naming convention. */
export const SLICE_DESIGN_SLICE_RE = /slice-(\d+)/;

/** A fence-opening line: optional leading whitespace then 3+ backticks or 3+ tildes. */
const FENCE_LINE_RE = /^\s*(`{3,}|~{3,})/;

/** Whether `line` closes the fence whose opener recorded `fenceChar` and `fenceLen` (same char, at least as long). */
const closesFence = (line: string, marker: string, fenceChar: string, fenceLen: number): boolean =>
	marker[0] === fenceChar && marker.length >= fenceLen && line.trim().length === marker.length;

/**
 * Count `## Slice N:` heading lines that sit OUTSIDE fenced code blocks.
 * A heading inside a ``` / ~~~ fence is example text, not structure —
 * a meta-document legitimately quotes the pipeline's own fixtures.
 */
export function countSliceHeadings(content: string): number {
	let inFence = false;
	let fenceChar = "";
	let fenceLen = 0;
	let count = 0;
	for (const line of content.split("\n")) {
		const fence = FENCE_LINE_RE.exec(line);
		if (fence) {
			const marker = fence[1]!;
			if (!inFence) {
				inFence = true;
				fenceChar = marker[0]!;
				fenceLen = marker.length;
			} else if (closesFence(line, marker, fenceChar, fenceLen)) {
				inFence = false;
				fenceLen = 0;
				fenceChar = "";
			}
			continue;
		}
		if (!inFence && SLICE_HEADING_LINE_RE.test(line)) count++;
	}
	return count;
}

/**
 * Parse a slice map's `slices:` frontmatter into `{ n, title }` records,
 * derive-checked against the body's `## Slice N:` headings and the
 * `slice_count` scalar. `who` names the owner attributed to every
 * failure. A missing `n` falls back to position (1-based); a duplicate
 * `n` halts.
 */
export function parseSliceRecords(content: string, who: string, opts?: SliceRecordsOpts): readonly SliceRecord[] {
	const fm = readFrontmatterData(content);
	const location = opts?.path ? ` ${opts.path}` : "";
	const raw = fm.slices;
	const entries = Array.isArray(raw) ? raw : [];
	const headingCount = countSliceHeadings(content);
	if (entries.length !== headingCount) {
		throw haltPreflight(who, {
			toast: `${who}: slice map${location} has mismatched slices`,
			error: `${who}: slice map${location} frontmatter slices (${entries.length}) ≠ '## Slice N:' headings (${headingCount}) — the derived array is stale against the body`,
		});
	}
	if ((entries.length > 0 || fm.slice_count !== undefined) && fm.slice_count !== entries.length) {
		throw haltPreflight(who, {
			toast: `${who}: slice map${location} has invalid slice_count`,
			error: `${who}: slice map${location} frontmatter slice_count (${String(fm.slice_count)}) ≠ slices length (${entries.length}) — rebuild slice_count from the '## Slice N:' headings`,
		});
	}
	const seen = new Set<number>();
	return entries.map((entry, index) => {
		const e = (entry ?? {}) as Record<string, unknown>;
		const n = typeof e.n === "number" ? e.n : index + 1;
		if (seen.has(n)) {
			throw haltPreflight(who, {
				toast: `${who}: slice map${location} repeats slice number ${n}`,
				error: `${who}: slice map${location} frontmatter declares slice ${n} twice — renumber n contiguously from the '## Slice N:' headings`,
			});
		}
		seen.add(n);
		return { n, title: typeof e.title === "string" ? e.title : "" };
	});
}

/** Parse a slice map's `coverage:` frontmatter into `{ id, brief }` units (empty when absent). Units without a string `id` are dropped. */
export function parseSliceCoverageUnits(content: string): CoverageUnit[] {
	const raw = readFrontmatterData(content).coverage;
	if (!Array.isArray(raw)) return [];
	return raw.flatMap((e) => {
		const o = (e ?? {}) as Record<string, unknown>;
		return typeof o.id === "string" ? [{ id: o.id, brief: typeof o.brief === "string" ? o.brief : "" }] : [];
	});
}

/** The coverage-unit ids a slice entry claims to deliver (its `covers:` array; empty when absent). */
export function sliceCovers(entry: Record<string, unknown>): string[] {
	const raw = entry.covers;
	return Array.isArray(raw) ? raw.filter((c): c is string => typeof c === "string") : [];
}

/** A positive integer, or a string spelling one (`slice_n: "3"` survives a quoted scalar). */
const positiveInt = (v: unknown): number | undefined => {
	const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : Number.NaN;
	return Number.isInteger(n) && n > 0 ? n : undefined;
};

/** Derive a slice number from position (1-based). Callers own uniqueness checks. */
export function deriveSliceNumber(index: number): number {
	return index + 1;
}

/**
 * The slice number a design artifact identifies as its own. The frontmatter
 * `slice_n` is the AUTHORITY; the filename's `slice-<N>` token is the
 * fallback for an entry whose data carries none. `undefined` when neither
 * resolves — a positional guess would silently mis-route the wiring.
 */
export function findDesignSliceNumber(data: unknown, path: string): number | undefined {
	const fromData = positiveInt((data as Record<string, unknown> | null | undefined)?.slice_n);
	if (fromData !== undefined) return fromData;
	const match = SLICE_DESIGN_SLICE_RE.exec(basename(path));
	return match ? Number(match[1]) : undefined;
}
