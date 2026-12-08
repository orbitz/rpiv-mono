import { describe, expect, it } from "vitest";
import { extractFrontmatter, readFrontmatterBlock, readFrontmatterData, readFrontmatterField } from "./frontmatter.ts";
import { StagePreflightError } from "./stage-errors.ts";

describe("extractFrontmatter", () => {
	it("splits block and body when a well-formed block leads the document", () => {
		const { block, body } = extractFrontmatter("---\nstatus: ready\nphase_n: 2\n---\n\n# Body text\n");
		expect(block).toBe("status: ready\nphase_n: 2");
		expect(body).toBe("# Body text");
	});

	it("reports no block for content that does not start with ---", () => {
		const { block, body } = extractFrontmatter("# Heading\n\nlater --- separator ---\n");
		expect(block).toBeUndefined();
		expect(body).toBe("# Heading\n\nlater --- separator ---\n");
	});

	it("tolerates CRLF line endings — the closing fence may be \\r\\n---", () => {
		const { block, body } = extractFrontmatter("---\r\nstatus: ready\r\n---\r\nBody\r\n");
		expect(block).toBe("status: ready");
		expect(body).toBe("Body");
	});

	it("closes at the FIRST \\n--- even when the body fences an example that contains --- lines", () => {
		const content = ["---", "status: ready", "---", "", "```md", "---", "date: x", "---", "```"].join("\n");
		const { block, body } = extractFrontmatter(content);
		expect(block).toBe("status: ready");
		expect(body).toBe("```md\n---\ndate: x\n---\n```"); // the fenced example stays in the body, never becomes the block
	});

	it("treats a --- inside a pre-body fence as inert — extraction only starts at position 0", () => {
		const content = ["# Notes", "```", "---", "x: 1", "---", "```"].join("\n");
		expect(extractFrontmatter(content).block).toBeUndefined();
	});

	it("strips a leading BOM before testing for the opening fence", () => {
		expect(extractFrontmatter("\uFEFF---\na: 1\n---\nbody").block).toBe("a: 1");
	});
});

describe("readFrontmatterBlock", () => {
	it("returns the raw YAML text verbatim", () => {
		expect(readFrontmatterBlock("---\na: 1\nb:\n  - x\n---\nbody")).toBe("a: 1\nb:\n  - x");
	});

	it("returns undefined when no block is present", () => {
		expect(readFrontmatterBlock("no frontmatter here")).toBeUndefined();
	});
});

describe("readFrontmatterData", () => {
	it("degrades to {} when no block is present", () => {
		expect(readFrontmatterData("plain body")).toEqual({});
	});

	it("never throws on malformed YAML — a stray ': ' in a scalar degrades to {}", () => {
		const bad = "---\ntarget: foo (lane UI: L0-L2)\n---\nbody";
		expect(() => readFrontmatterData(bad)).not.toThrow();
		expect(readFrontmatterData(bad)).toEqual({});
	});

	it("degrades to {} when the YAML parses to a non-object (an array)", () => {
		expect(readFrontmatterData("---\n- a\n- b\n---\nbody")).toEqual({});
	});
});

describe("readFrontmatterField", () => {
	it("reads a key through the default YAML arm", () => {
		expect(readFrontmatterField("---\nstatus: ready\n---\nbody", "status")).toBe("ready");
	});

	it("returns undefined for a missing key when no block is present", () => {
		expect(readFrontmatterField("plain body", "status")).toBeUndefined();
	});

	it("returns undefined when the block will not parse", () => {
		expect(() => readFrontmatterField("---\ntarget: foo (lane UI: L0-L2)\n---\nbody", "target")).not.toThrow();
		expect(readFrontmatterField("---\ntarget: foo (lane UI: L0-L2)\n---\nbody", "target")).toBeUndefined();
	});

	it("raises a kind-'invariant' StagePreflightError when a required key is absent from a present block", () => {
		let caught: unknown;
		try {
			readFrontmatterField("---\nstatus: ready\n---\nbody", "phase_n", "my-stage");
		} catch (err) {
			caught = err;
		}
		expect(caught).toBeInstanceOf(StagePreflightError);
		expect((caught as StagePreflightError).kind).toBe("invariant");
		expect((caught as StagePreflightError).skill).toBe("my-stage");
		expect((caught as Error).message).toMatch(/phase_n/);
	});

	it("honours an injected reader", () => {
		const seen: string[] = [];
		const value = readFrontmatterField("---\na: 1\n---\nbody", "a", "reader-test", (yamlBlock) => {
			seen.push(yamlBlock);
			return { a: 42 };
		});
		expect(seen).toEqual(["a: 1"]);
		expect(value).toBe(42);
	});
});
