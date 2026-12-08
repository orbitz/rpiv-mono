import { describe, expect, it } from "vitest";
import {
	countSliceHeadings,
	deriveSliceNumber,
	findDesignSliceNumber,
	parseSliceCoverageUnits,
	parseSliceRecords,
	sliceCovers,
} from "./slice-records.ts";
import { StagePreflightError } from "./stage-errors.ts";

const sliceMap = (frontmatter: string, body: string): string => `---\n${frontmatter}\n---\n\n${body}`;
const headings = (ns: number[]): string => ns.map((n) => `## Slice ${n}: Title ${n}`).join("\n");

const catchHalt = (fn: () => unknown): StagePreflightError => {
	try {
		fn();
	} catch (err) {
		expect(err).toBeInstanceOf(StagePreflightError);
		return err as StagePreflightError;
	}
	throw new Error("expected a halt");
};

describe("parseSliceRecords", () => {
	it("parses contiguous records with titles from a well-formed map", () => {
		const content = sliceMap(
			"slices:\n  - { n: 1, title: First }\n  - { n: 2, title: Second }\nslice_count: 2",
			headings([1, 2]),
		);
		expect(parseSliceRecords(content, "MY-STAGE")).toEqual([
			{ n: 1, title: "First" },
			{ n: 2, title: "Second" },
		]);
	});

	it("halts on a stale derived array (length ≠ heading count), attributing who and the path", () => {
		const content = sliceMap(
			"slices:\n  - { n: 1, title: A }\n  - { n: 2, title: B }\n  - { n: 3, title: C }\nslice_count: 3",
			headings([1, 2]),
		);
		const err = catchHalt(() => parseSliceRecords(content, "SYNTH", { path: "maps/slices.md" }));
		expect(err.kind).toBe("halt");
		expect(err.skill).toBe("SYNTH");
		expect(err.message).toMatch(/maps\/slices\.md/);
		expect(err.message).toMatch(/stale against the body/);
	});

	it("halts when slice_count disagrees with the slices length", () => {
		const content = sliceMap(
			"slices:\n  - { n: 1, title: A }\n  - { n: 2, title: B }\nslice_count: 5",
			headings([1, 2]),
		);
		const err = catchHalt(() => parseSliceRecords(content, "FANOUT"));
		expect(err.notifyMsg).toMatch(/invalid slice_count/);
		expect(err.message).toMatch(/slice_count \(5\) ≠ slices length \(2\)/);
	});

	it("falls back to position when an entry has no n", () => {
		const content = sliceMap("slices:\n  - { title: A }\n  - { n: 9, title: B }\nslice_count: 2", headings([1, 2]));
		expect(parseSliceRecords(content, "X").map((r) => r.n)).toEqual([1, 9]);
	});

	it("halts on a duplicate n", () => {
		const content = sliceMap(
			"slices:\n  - { n: 1, title: A }\n  - { n: 1, title: B }\nslice_count: 2",
			headings([1, 2]),
		);
		const err = catchHalt(() => parseSliceRecords(content, "X"));
		expect(err.notifyMsg).toMatch(/repeats slice number 1/);
		expect(err.message).toMatch(/declares slice 1 twice/);
	});

	it("degrades an absent slices array plus zero headings to []", () => {
		const content = sliceMap("other: true", "# No slices declared");
		expect(parseSliceRecords(content, "X")).toEqual([]);
	});
});

describe("countSliceHeadings", () => {
	it("counts headings outside fences only — a fenced example must not count", () => {
		const content = [
			headings([1, 2]),
			"",
			"```md",
			"## Slice 3: fixture text",
			"## Slice 4: also fixture",
			"```",
		].join("\n");
		expect(countSliceHeadings(content)).toBe(2);
	});

	it("accepts a tilde fence as a fence", () => {
		expect(countSliceHeadings(["## Slice 1: x", "~~~", "## Slice 2: y", "~~~"].join("\n"))).toBe(1);
	});
});

describe("parseSliceCoverageUnits", () => {
	it("keeps units with a string id and defaults a missing brief to empty", () => {
		const content = sliceMap(
			"coverage:\n  - { id: c1, brief: one }\n  - { id: c2 }\n  - { brief: no id here }\n  - nope",
			"# body",
		);
		expect(parseSliceCoverageUnits(content)).toEqual([
			{ id: "c1", brief: "one" },
			{ id: "c2", brief: "" },
		]);
	});

	it("returns [] when coverage is absent", () => {
		expect(parseSliceCoverageUnits(sliceMap("slices: []", "body"))).toEqual([]);
	});
});

describe("sliceCovers", () => {
	it("keeps string ids only", () => {
		expect(sliceCovers({ covers: ["c1", 7, "c2"] })).toEqual(["c1", "c2"]);
		expect(sliceCovers({})).toEqual([]);
	});
});

describe("deriveSliceNumber", () => {
	it("is 1-based position", () => {
		expect(deriveSliceNumber(0)).toBe(1);
		expect(deriveSliceNumber(4)).toBe(5);
	});
});

describe("findDesignSliceNumber", () => {
	it("resolves identity from frontmatter data before the filename token", () => {
		expect(findDesignSliceNumber({ slice_n: 4 }, "design-slice-9.md")).toBe(4);
		expect(findDesignSliceNumber({ slice_n: "4" }, "plain.md")).toBe(4);
	});

	it("falls back to the filename slice-<N> token when data carries no slice_n", () => {
		expect(findDesignSliceNumber({}, "foo-slice-7-bar.md")).toBe(7);
		expect(findDesignSliceNumber(undefined, "/abs/path/x-slice-2.md")).toBe(2);
	});

	it("returns undefined when neither carrier resolves", () => {
		expect(findDesignSliceNumber({ other: 1 }, "no-token-here.md")).toBeUndefined();
	});
});
