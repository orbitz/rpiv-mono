import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type ArtifactHandle, fs as fsHandle, opaque } from "../handle.ts";
import type { ParseContext } from "../output-spec.ts";
import { StagePreflightError } from "../stage-errors.ts";
import type { BranchEntry } from "../transcript.ts";
import {
	artifactBucketName,
	artifactBucketOutcome,
	artifactMdOutcome,
	frontmatterDataParser,
	readArtifactFileOrFailure,
} from "./factories.ts";

const asst = (text: string): BranchEntry => ({
	type: "message",
	message: { role: "assistant", content: [{ type: "text", text }] },
});

const parseCtxOf = (cwd: string, skill: string, artifacts: readonly { handle: ArtifactHandle }[]): ParseContext => ({
	cwd,
	runId: "test",
	stageIndex: 0,
	state: {} as never,
	branch: [],
	branchOffset: undefined,
	snapshot: undefined,
	skill,
	artifacts,
});

const collectCtxOf = (cwd: string, branch: BranchEntry[]) =>
	({
		cwd,
		runId: "test",
		stageIndex: 0,
		state: {} as never,
		branch,
		branchOffset: undefined,
		snapshot: undefined,
		skill: "produce",
	}) as never;

describe("artifactBucketName", () => {
	it("returns safe bucket names unchanged", () => {
		expect(artifactBucketName("research")).toBe("research");
		expect(artifactBucketName("reviews-v2_x9")).toBe("reviews-v2_x9");
	});

	it("throws a halt at construction for unsafe names (escaping never gets the chance)", () => {
		for (const bad of ["", "a/b", "..", "notes.old", "with space"]) {
			let caught: unknown;
			try {
				artifactBucketName(bad);
			} catch (err) {
				caught = err;
			}
			expect(caught, `bucket ${JSON.stringify(bad)} must be rejected`).toBeInstanceOf(StagePreflightError);
			expect((caught as StagePreflightError).kind).toBe("halt");
		}
	});

	it("artifactBucketOutcome validates eagerly — the throw names the bad input, not a later collect", () => {
		expect(() => artifactBucketOutcome("../escape")).toThrow(StagePreflightError);
	});
});

describe("readArtifactFileOrFailure", () => {
	let tmpDir: string;
	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "rpiv-factories-"));
	});
	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("reads content for an existing file, resolving repo-relative paths against cwd", () => {
		writeFileSync(join(tmpDir, "doc.md"), "# hi");
		const read = readArtifactFileOrFailure("doc.md", tmpDir);
		expect(read.ok && read.content).toBe("# hi");
	});

	it("returns a 'missing' failure value instead of throwing", () => {
		const read = readArtifactFileOrFailure("gone.md", tmpDir);
		expect(read).toEqual({ ok: false, failure: { reason: "missing", path: "gone.md" } });
	});

	it("returns an 'unreadable' failure value for a directory", () => {
		mkdirSync(join(tmpDir, "adir"), { recursive: true });
		const read = readArtifactFileOrFailure("adir", tmpDir);
		expect(!read.ok && read.failure.reason).toBe("unreadable");
	});
});

describe("frontmatterDataParser", () => {
	let tmpDir: string;
	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "rpiv-fmd-"));
	});
	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("publishes the frontmatter object under kind 'artifact-md'", async () => {
		writeFileSync(join(tmpDir, "out.md"), "---\nstatus: ready\nphase_n: 2\n---\nbody");
		const result = await frontmatterDataParser().parse(
			parseCtxOf(tmpDir, "test-stage", [{ handle: fsHandle("out.md") }]),
		);
		expect(result.kind).toBe("ok");
		if (result.kind !== "ok") return;
		expect(result.payload.kind).toBe("artifact-md");
		expect(result.payload.data).toEqual({ status: "ready", phase_n: 2 });
	});

	it("fatals when there is no fs artifact, naming the stage and the handle kind", async () => {
		const result = await frontmatterDataParser().parse(parseCtxOf(tmpDir, "mint-stage", [{ handle: opaque("x") }]));
		expect(result.kind).toBe("fatal");
		if (result.kind !== "fatal") return;
		expect(result.message).toMatch(/mint-stage/);
		expect(result.message).toMatch(/opaque/);
	});

	it("fatals naming the announced-but-missing file", async () => {
		const result = await frontmatterDataParser().parse(
			parseCtxOf(tmpDir, "test-stage", [{ handle: fsHandle("nope.md") }]),
		);
		expect(result.kind).toBe("fatal");
		if (result.kind !== "fatal") return;
		expect(result.message).toMatch(/nope\.md/);
		expect(result.message).toMatch(/missing/);
	});

	it("degrades to empty data when the frontmatter will not parse", async () => {
		writeFileSync(join(tmpDir, "bad.md"), "---\ntarget: foo (lane UI: L0-L2)\n---\nbody");
		const result = await frontmatterDataParser().parse(
			parseCtxOf(tmpDir, "test-stage", [{ handle: fsHandle("bad.md") }]),
		);
		expect(result.kind).toBe("ok");
		if (result.kind !== "ok") return;
		expect(result.payload.data).toEqual({});
	});

	it("hands the composed custom parser the raw frontmatter object", async () => {
		writeFileSync(join(tmpDir, "out.md"), "---\nstatus: ready\nextra: 1\n---\nbody");
		const seen: Record<string, unknown>[] = [];
		const parser = frontmatterDataParser<{ status: string }>({
			kind: "custom",
			parse(fm) {
				seen.push(fm);
				return { status: String(fm.status) };
			},
		});
		const result = await parser.parse(parseCtxOf(tmpDir, "test-stage", [{ handle: fsHandle("out.md") }]));
		expect(seen).toEqual([{ status: "ready", extra: 1 }]);
		if (result.kind !== "ok") return;
		expect(result.payload).toEqual({ kind: "custom", data: { status: "ready" } });
	});
});

describe("artifactMdOutcome / artifactBucketOutcome", () => {
	let tmpDir: string;
	beforeEach(() => {
		tmpDir = mkdtempSync(join(tmpdir(), "rpiv-outcome-"));
	});
	afterEach(() => {
		rmSync(tmpDir, { recursive: true, force: true });
	});

	it("artifactMdOutcome collects an announced <dir>/<file>.md and parses its frontmatter", async () => {
		mkdirSync(join(tmpDir, "notes"), { recursive: true });
		writeFileSync(join(tmpDir, "notes", "hello.md"), "---\nstatus: done\n---\nbody");
		const outcome = artifactMdOutcome();
		const collected = await outcome.collector.collect(
			collectCtxOf(tmpDir, [asst("wrote notes/hello.md — see notes/hello.md")]),
		);
		expect(collected.kind).toBe("ok");
		if (collected.kind !== "ok") return;
		expect(collected.artifacts[0]?.handle).toEqual({ kind: "fs", path: "notes/hello.md" });
	});

	it("an elided prose reference never outranks the real announcement (tempered segments)", async () => {
		mkdirSync(join(tmpDir, "notes"), { recursive: true });
		writeFileSync(join(tmpDir, "notes", "hello.md"), "---\na: 1\n---\n");
		const outcome = artifactMdOutcome();
		const branch: BranchEntry[] = [
			asst("elided .../notes/__phase-4.md is elsewhere; the real file is notes/hello.md"),
		];
		const collected = await outcome.collector.collect(collectCtxOf(tmpDir, branch));
		if (collected.kind !== "ok") return;
		expect(collected.artifacts.at(-1)?.handle).toEqual({ kind: "fs", path: "notes/hello.md" });
	});

	it("artifactBucketOutcome narrows to its bucket and publishes under state.named[bucket]", async () => {
		mkdirSync(join(tmpDir, "plans"), { recursive: true });
		writeFileSync(join(tmpDir, "plans", "phase-1.md"), "---\nstatus: ready\n---\nbody");
		const outcome = artifactBucketOutcome("plans");
		expect(outcome.name).toBe("plans");
		const hit = await outcome.collector.collect(collectCtxOf(tmpDir, [asst("see plans/phase-1.md")]));
		expect(hit.kind).toBe("ok");
		const miss = await outcome.collector.collect(collectCtxOf(tmpDir, [asst("see other/phase-1.md")]));
		expect(miss.kind).toBe("fatal");
	});
});
