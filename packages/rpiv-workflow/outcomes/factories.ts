/**
 * Artifact-md outcome factories — announced-markdown-artifact composites
 * expressed without ANY project layout baked in. The directory convention
 * belongs to the consuming layer; these factories take the bucket name and
 * optional directory prefixes as parameters, so an overlay can wire them
 * against its own tree without reaching into another package's internals.
 *
 * Failure posture follows the package-wide convention (`CollectResult` doc,
 * output-spec.ts), split in two:
 *   - STRUCTURALLY wrong wiring (an unsafe bucket name) THROWS at
 *     construction — an authoring bug, not a runtime condition.
 *   - A missing or unreadable announced file, or frontmatter that will not
 *     parse, RETURNS failure values (`ArtifactReadFailure`) or degrades to
 *     empty data for the caller's parser contract to render. A stray colon
 *     in one artifact must not kill a multi-hour chain.
 */

import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { readFrontmatterData } from "../frontmatter.ts";
import { type ArtifactParser, defineParser, type Outcome } from "../output-spec.ts";
import { haltPreflight } from "../stage-errors.ts";
import { transcriptPathCollector } from "./collectors/transcript-path.ts";

/** Characters unsafe in a bucket name — it enters both a path regex and a directory segment. */
const UNSAFE_BUCKET_RE = /[^A-Za-z0-9_-]/;

/** Validate a bucket name for regex/path composition: a non-empty run of letters, digits, `_` or `-`. Returns it unchanged. */
export function artifactBucketName(bucket: string): string {
	if (bucket.length === 0 || UNSAFE_BUCKET_RE.test(bucket)) {
		throw haltPreflight("artifactBucketName", {
			toast: `unsafe bucket name ${JSON.stringify(bucket)}`,
			error: `artifactBucketName: bucket ${JSON.stringify(bucket)} must be a non-empty run of letters, digits, '_' or '-' — it composes into a path pattern and a named slot`,
		});
	}
	return bucket;
}

/** Regex metacharacters escaped when a caller fragment composes into a scan pattern. */
const REGEX_SPECIAL_RE = /[.*+?^${}()|[\]\\]/g;
const escapeFragment = (fragment: string): string => fragment.replace(REGEX_SPECIAL_RE, "\\$&");

/**
 * A tempered path segment: word chars, dots and dashes, refusing consecutive
 * dots anywhere inside — an elided prose reference (`…/...__phase-4.md`) can
 * never outrank a real announcement. One encoding shared by every factory here.
 */
const TEMPERED_SEGMENT = String.raw`(?:(?!\.\.)[\w.-])+`;

/** Resolve a handle path against `cwd` when repo-relative. */
const absArtifactPath = (cwd: string, path: string): string => (isAbsolute(path) ? path : join(cwd, path));

/** What went wrong reading an announced artifact file. Returned, never thrown. */
export type ArtifactReadFailure =
	| { reason: "missing"; path: string }
	| { reason: "unreadable"; path: string; cause: string };

/** Read one UTF-8 artifact file; on failure return the failure value instead of throwing. */
export function readArtifactFileOrFailure(
	path: string,
	cwd: string,
): { ok: true; content: string } | { ok: false; failure: ArtifactReadFailure } {
	const abs = absArtifactPath(cwd, path);
	if (!existsSync(abs)) return { ok: false, failure: { reason: "missing", path } };
	try {
		return { ok: true, content: readFileSync(abs, "utf-8") };
	} catch (err) {
		return {
			ok: false,
			failure: { reason: "unreadable", path, cause: err instanceof Error ? err.message : String(err) },
		};
	}
}

/** Knobs for {@link frontmatterDataParser}. */
export interface FrontmatterDataParserOpts<D = Record<string, unknown>> {
	/** Discriminator published under `output.kind`. Default `"artifact-md"`. */
	kind?: string;
	/** Shape the raw frontmatter object into the typed data channel. Default passes it through. */
	parse?: (frontmatter: Record<string, unknown>) => D;
}

/**
 * Parser factory — reads the frontmatter of the primary `fs` artifact into
 * the typed data channel. FATAL only for structural breaks: a non-fs handle
 * (names the stage and the handle kind) or an announced-but-missing file
 * (names the path — the agent claimed to write and did not). An absent or
 * unparseable block degrades to empty data so the stage's output validation
 * judges the missing field, not the YAML lexer. Compose `parse` for typed
 * narrowing over the RAW frontmatter object.
 */
export function frontmatterDataParser<D = Record<string, unknown>>(
	opts?: FrontmatterDataParserOpts<D>,
): ArtifactParser<unknown, string, D> {
	const kind = opts?.kind ?? "artifact-md";
	const shape = opts?.parse ?? ((fm: Record<string, unknown>) => fm as D);
	return defineParser({
		parse(ctx) {
			const primary = ctx.artifacts[0];
			if (primary?.handle.kind !== "fs") {
				return {
					kind: "fatal",
					message: `${ctx.skill}: frontmatterDataParser requires an fs artifact (got ${primary?.handle.kind ?? "none"})`,
				};
			}
			const read = readArtifactFileOrFailure(primary.handle.path, ctx.cwd);
			if (!read.ok) {
				const detail = read.failure.reason === "unreadable" ? `: ${read.failure.cause}` : "";
				return {
					kind: "fatal",
					message: `${ctx.skill}: announced ${read.failure.path} but it could not be read (${read.failure.reason}${detail})`,
				};
			}
			return { kind: "ok", payload: { kind, data: shape(readFrontmatterData(read.content)) } };
		},
	});
}

/** Knobs for {@link artifactMdOutcome}. */
export interface ArtifactMdOutcomeOpts<D = Record<string, unknown>> extends FrontmatterDataParserOpts<D> {
	/** Literal directory prefixes ahead of the scanned `<dir>/<file>.md` segments (regex-escaped by the factory). Omitted: any two-segment markdown path. */
	dirs?: readonly string[];
}

/**
 * Build the announcement-scan pattern for one factory configuration.
 * Unrestricted: any `<dir>/<file>.md`. Bucket-narrowed: exactly
 * `<buckets…>/<bucket>/<file>.md` — the bucket is one literal segment,
 * then ONE tempered filename segment (the bucket layout carries no
 * intermediate directory).
 */
const mdPatternFor = (dirs: readonly string[] | undefined, bucket?: string): RegExp => {
	const prefix = (dirs ?? []).map(escapeFragment);
	if (bucket !== undefined) {
		return new RegExp(
			`${[...prefix, escapeFragment(artifactBucketName(bucket)), TEMPERED_SEGMENT].join("/")}.md`,
			"g",
		);
	}
	return new RegExp(`${[...prefix, TEMPERED_SEGMENT, TEMPERED_SEGMENT].join("/")}.md`, "g");
};

/**
 * Announced-markdown-artifact outcome factory — scans the assistant text
 * (and, via the base collector, file-writing tool arguments) for a
 * `<dirs…>/<dir>/<file>.md` announcement and parses its frontmatter. The
 * generic twin of a convention layer's pre-bundled produces outcome.
 */
export function artifactMdOutcome<D = Record<string, unknown>>(
	opts?: ArtifactMdOutcomeOpts<D>,
): Outcome<unknown, string, D> {
	const { dirs, ...parserOpts } = opts ?? {};
	return {
		collector: transcriptPathCollector({ pattern: mdPatternFor(dirs) }),
		parser: frontmatterDataParser<D>(parserOpts),
	};
}

/**
 * Bucket-narrowed variant — accepts only paths under the ONE given bucket
 * AND publishes the output under `state.named[bucket]`, so downstream
 * stages read the bucket without restating it per stage. Several stages
 * sharing a bucket converge on one named slot (latest wins on read).
 */
export function artifactBucketOutcome<D = Record<string, unknown>>(
	bucket: string,
	opts?: ArtifactMdOutcomeOpts<D>,
): Outcome<unknown, string, D> {
	artifactBucketName(bucket); // validate eagerly — the throw names the bad input, not a later collect
	const { dirs, ...parserOpts } = opts ?? {};
	return {
		name: bucket,
		collector: transcriptPathCollector({ pattern: mdPatternFor(dirs, bucket) }),
		parser: frontmatterDataParser<D>(parserOpts),
	};
}
