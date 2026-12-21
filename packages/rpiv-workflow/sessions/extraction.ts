/**
 * Output production + validation retry loop. Sits between the
 * post-session classifier (which decides "stage finished cleanly?") and
 * the persistence helpers ("record this stage").
 *
 * Public entry: `produceAndValidateOutput`. Returns a tagged outcome
 * — `ok` with the output, `fatal` (halt with a wording the
 * collector/parser supplied), or `validation-exhausted` (halt after the
 * retry budget tripped without a passing schema).
 *
 * The two-step contract:
 *   1. `outcome.collector.collect(ctx)` — enumerate artifacts.
 *   2. `outcome.parser?.parse(ctx)`     — shape the typed data channel
 *                                        (default: data = artifacts,
 *                                        kind = "artifacts").
 */

import { isDeepStrictEqual } from "node:util";

import type { StageDef, StageSchema } from "../api.ts";
import { allocateStageNumber, currentStageRef } from "../audit.ts";
import { lifecycleCtxFromSession } from "../events.ts";
import type { Artifact } from "../handle.ts";
import { assertNever, formatError, nowIso, withTimeout } from "../internal-utils.ts";
import {
	ERR_COLLECTOR_THREW,
	ERR_PARSER_THREW,
	ERR_SCHEMA_TIMEOUT,
	ERR_VALIDATE_RETRY_UNCHANGED,
} from "../messages.ts";
import { sideEffectOutcome } from "../outcomes/index.ts";
import { finalizeOutput, type Output, outputMeta } from "../output.ts";
import type { CollectContext, Outcome } from "../output-spec.ts";
import { effectiveOutputSchemaOf } from "../stage-identity.ts";
import { type BranchEntry, readBranch } from "../transcript.ts";
import type { StageSessionContext, WorkflowSessionContext } from "../types.ts";
import {
	DEFAULT_VALIDATION_RETRY_TIMEOUT_MS,
	describeFailure,
	MAX_VALIDATION_RETRY_TIMEOUT_MS,
	MIN_VALIDATION_RETRY_TIMEOUT_MS,
	type SchemaValidationFailure,
	type ValidationResult,
	validateOutputData,
} from "../validate-output.ts";
import { clampRange } from "../validation-bounds.ts";
import { resolveDigest } from "../worktree-digest.ts";
import { resendIntoChild } from "./spawn.ts";

/**
 * The fatal arm shared by every extraction-stage outcome — `{ kind: "fatal";
 * message }`. Declared four times inline before (OutputProduction,
 * RunOutcomeResult, enforceCompletionContract, validateOrFatal); the ok arms
 * genuinely differ (OutputProduction carries a validation-exhausted third arm;
 * validateOrFatal's ok payload is a ValidationResult under `result`, not an
 * Output under `output`), so a single generic `FatalOr<T>` would force a field
 * misnomer — the fatal arm is the part that's actually identical, so it's the
 * thing to name once.
 */
type Fatal = { kind: "fatal"; message: string };

export type OutputProduction =
	| { kind: "ok"; output: Output }
	| Fatal
	| { kind: "validation-exhausted"; failureSummary: string };

/** Retry loop re-produces against the latest branch after each fix request. */
export async function produceAndValidateOutput(
	ctx: WorkflowSessionContext,
	s: StageSessionContext,
	branch: BranchEntry[],
	branchOffset: number | undefined,
): Promise<OutputProduction> {
	// Allocate the activation's stage number ONCE, before any output envelope
	// is built — the envelope's `meta.stageNumber`, the eventual audit row
	// (success or failure), and every lifecycle ref share this value.
	s.allocatedStageNumber ??= allocateStageNumber(s.state);
	const outcome = resolveOutcome(s.stage, s.skill);
	const collectCtx = buildCollectCtx(s, branch, branchOffset);
	const finalize = (parts: { kind: string; artifacts: readonly Artifact[]; data: unknown }) => wrapOutput(s, parts);

	const produced = await runOutcome(outcome, collectCtx, finalize);
	const initial = produced.kind === "ok" ? enforceCompletionContract(s.stage, s.skill, produced.output) : produced;
	return retryUntilValid(ctx, s, { outcome, collectCtx, finalize }, initial);
}

/**
 * Explicit `stage.outcome` wins. Defaults:
 *  - `side-effect` → `sideEffectOutcome` (universal — emits empty artifacts).
 *  - `produces`    → throws. There is no framework-wide default; the
 *    `.rpiv/artifacts/<bucket>/<file>.md` layout is an rpiv-pi convention
 *    and lives in that package. `validate-workflow.ts` rejects this at
 *    load time; the runtime throw is defense-in-depth for programmatic
 *    embedders that bypassed validation.
 */
function resolveOutcome(stage: StageDef, skill: string): Outcome {
	if (stage.outcome) return stage.outcome;
	switch (stage.kind) {
		case "side-effect":
			return sideEffectOutcome;
		case "produces":
			throw new Error(
				`dispatchStage: stage "${skill}" has kind "produces" but no \`outcome\` — ` +
					"there is no framework default for produces stages (the `.rpiv/artifacts/` layout is " +
					"an rpiv-pi convention). Either wire `outcome: rpivArtifactMdOutcome` (from @juicesharp/rpiv-pi) " +
					"or supply your own `{ collector, parser? }`.",
			);
		default:
			return assertNever(stage.kind);
	}
}

/**
 * Contract: `branch` is always the FULL unsliced branch and
 * `branchOffset` is always the policy-derived offset (continue → the
 * stage's captured offset; fresh → undefined). Collectors slice on
 * demand via the `branchOffset` field. Initial production and retry
 * production use the same offset value.
 */
function buildCollectCtx(
	s: StageSessionContext,
	branch: BranchEntry[],
	branchOffset: number | undefined,
): CollectContext {
	return {
		cwd: s.cwd,
		runId: s.runId,
		stageIndex: s.stageIndex,
		state: s.state,
		branch,
		branchOffset,
		snapshot: s.snapshot,
		skill: s.skill,
		...(s.unit?.label !== undefined ? { unitLabel: s.unit.label } : {}),
	};
}

function wrapOutput(
	s: StageSessionContext,
	parts: { kind: string; artifacts: readonly Artifact[]; data: unknown },
): Output {
	return finalizeOutput(
		parts,
		outputMeta({
			stage: s.stageName,
			skill: s.skill,
			// Pre-allocated by `produceAndValidateOutput` before any finalize runs —
			// no `lastAllocatedStageNumber + 1` peek, no temporal coupling with
			// recordStage.
			stageNumber: s.allocatedStageNumber!,
			ts: nowIso(),
			runId: s.runId,
		}),
	);
}

export type OutputRejection =
	| { kind: "collector"; message: string }
	| { kind: "parser"; message: string }
	| { kind: "contract"; message: string; output: Output }
	| { kind: "schema"; failures: SchemaValidationFailure[]; output: Output };

type ProductionResult = { kind: "ok"; output: Output } | { kind: "rejected"; rejection: OutputRejection } | Fatal;

/**
 * The collector → parser pipeline. When `parser` is omitted, the
 * output emits `kind: "artifacts"` with `data = artifacts` — a stage
 * that only needs to enumerate doesn't have to write a parser.
 *
 * `collect`/`parse` are the PRIMARY user extension points, so a throw from
 * either is guarded here and attributed ("collector threw…"), folding into
 * the same fatal arm a tagged `{ kind: "fatal" }` return takes — instead of
 * escaping to the runner's generic catch and reading as a machinery failure.
 */
async function runOutcome(
	outcome: Outcome,
	ctx: CollectContext,
	finalize: (parts: { kind: string; artifacts: readonly Artifact[]; data: unknown }) => Output,
): Promise<ProductionResult> {
	let collected: Awaited<ReturnType<typeof outcome.collector.collect>>;
	try {
		collected = await outcome.collector.collect(ctx);
	} catch (e) {
		return { kind: "fatal", message: ERR_COLLECTOR_THREW(ctx.skill, formatError(e)) };
	}
	if (collected.kind === "fatal") {
		return { kind: "rejected", rejection: { kind: "collector", message: collected.message } };
	}

	if (!outcome.parser) {
		return {
			kind: "ok",
			output: finalize({ kind: "artifacts", artifacts: collected.artifacts, data: collected.artifacts }),
		};
	}

	let parsed: Awaited<ReturnType<typeof outcome.parser.parse>>;
	try {
		parsed = await outcome.parser.parse({ ...ctx, artifacts: collected.artifacts });
	} catch (e) {
		return { kind: "fatal", message: ERR_PARSER_THREW(ctx.skill, formatError(e)) };
	}
	if (parsed.kind === "fatal") {
		return { kind: "rejected", rejection: { kind: "parser", message: parsed.message } };
	}
	return {
		kind: "ok",
		output: finalize({
			kind: parsed.payload.kind,
			artifacts: collected.artifacts,
			data: parsed.payload.data,
		}),
	};
}

/**
 * Contract check: `produces` stages MUST emit at least one
 * artifact. The collector/parser pair can succeed structurally
 * (kind: "ok") with zero artifacts — that's a chain halt for
 * `produces` (the stage promised an output and didn't deliver)
 * but a normal pass-through for `side-effect`.
 */
function enforceCompletionContract(stage: StageDef, skill: string, output: Output): ProductionResult {
	if (stage.kind === "produces" && output.artifacts.length === 0) {
		return {
			kind: "rejected",
			rejection: {
				kind: "contract",
				message: `${skill} finished without producing any artifact (collector returned an empty list)`,
				output,
			},
		};
	}
	return { kind: "ok", output };
}

function shouldValidateOutput(s: StageSessionContext, output: Output): boolean {
	return !!(effectiveOutputSchemaOf(s.stage, s.stageName, s.skillContracts) && output.data !== undefined);
}

export interface RetryDeps {
	outcome: Outcome;
	collectCtx: CollectContext;
	finalize: (parts: { kind: string; artifacts: readonly Artifact[]; data: unknown }) => Output;
}

/**
 * Validation-retry mechanism-1 gate: did the worktree stay byte-identical
 * between the failed validate and the post-fix re-read? An UNCHANGED digest
 * means the agent's fix touched nothing observable (tracked files OR
 * gitignored artifacts under `.rpiv/artifacts/`, both hashed by
 * `computeWorktreeDigest`), so the next `produce` → `validate` cycle would
 * re-run the same failing validation — fail fast instead of looping.
 *
 * An `undefined` baseline (non-repo / git missing — `resolveDigest` degrades
 * to `undefined`) ALWAYS proceeds: degrade on a missing signal, never skip.
 */
export const worktreeUnchangedSince = (baselineDigest: string | undefined, s: StageSessionContext): boolean =>
	baselineDigest !== undefined && resolveDigest(s.worktreeDigest, s.cwd) === baselineDigest;

/**
 * The retry-loop `produce` hook: re-production of the stage's output.
 * Re-reads the branch (the agent's fix landed as new messages), re-runs the
 * collector → parser pipeline (`runOutcome`), and re-checks the completion
 * contract. The initial production already ran inside
 * `produceAndValidateOutput` before the controller opened.
 */
async function reproduceOutput(
	ctx: WorkflowSessionContext,
	s: StageSessionContext,
	deps: RetryDeps,
): Promise<ProductionResult> {
	const retryBranch = readBranch(ctx);
	const produced = await runOutcome(deps.outcome, { ...deps.collectCtx, branch: retryBranch }, deps.finalize);
	if (produced.kind !== "ok") return produced;
	return enforceCompletionContract(s.stage, s.skill, produced.output);
}

/**
 * The retry-loop `validate` hook: run the output schema against the produced
 * data, guarded by `timeoutMs` (the same `validateTimeoutMs` budget that
 * bounds `askAgentToFix`). Maps `validateOrFatal`'s `Fatal` outcome (a
 * thrown/rejected/timed-out schema) onto the engine's `{ kind: "aborted" }`
 * arm so a schema failure halts the loop instead of re-prompting the agent.
 */
export async function validateOutput(
	schema: StageSchema,
	skill: string,
	timeoutMs: number,
	output: Output,
): Promise<{ kind: "ok"; result: ValidationResult } | { kind: "aborted"; abort: Fatal }> {
	const validation = await validateOrFatal(schema, output.data, skill, timeoutMs);
	if (validation.kind === "fatal") return { kind: "aborted", abort: validation };
	return { kind: "ok", result: validation.result };
}

/**
 * The repair seam: fired between a rejected production and re-production.
 * Sequence:
 *   1. Capture the worktree digest baseline — ONLY when the rejection carries
 *      a produced Output (schema/contract). An outputless collector/parser
 *      reject has nothing to compare, so the fixed one-repair budget is the
 *      only bound and no digest is read.
 *   2. Fire `onStageRetry` before the agent is re-prompted (the ref shares the
 *      activation's allocator number via `currentStageRef` so listeners
 *      correlate retry ↔ end; graph position `stageIndex + 1` diverges past
 *      any loop).
 *   3. Re-prompt the agent (`askAgentToFix`); a throw becomes an abort.
 *   4. Return the baseline for the caller's post-re-production no-op
 *      comparison — the decision moved AFTER re-production (see
 *      `retryUntilValid`), so this hook never aborts on a stale digest itself.
 */
export async function handleRetry(
	ctx: WorkflowSessionContext,
	s: StageSessionContext,
	rejection: OutputRejection,
	timeoutMs: number,
): Promise<{ kind: "ok"; baselineDigest: string | undefined } | { kind: "aborted"; abort: Fatal }> {
	// An outputless reject (collector/parser) has no produced value to compare,
	// so the fixed repair budget is the only bound — do not capture a digest.
	const baselineDigest =
		outputOfRejection(rejection) === undefined ? undefined : resolveDigest(s.worktreeDigest, s.cwd);
	await s.lifecycle.fire(ctx, "onStageRetry", currentStageRef(s), 1, lifecycleCtxFromSession(s));
	try {
		await askAgentToFix(ctx, s, rejection, timeoutMs);
	} catch (e) {
		return { kind: "aborted", abort: { kind: "fatal", message: formatError(e) } };
	}
	return { kind: "ok", baselineDigest };
}

function rejectionLines(rejection: OutputRejection): string[] {
	return rejection.kind === "schema" ? rejection.failures.map(describeFailure) : [rejection.message];
}

function terminalRejection(rejection: OutputRejection): OutputProduction {
	return rejection.kind === "schema"
		? validationExhausted(rejection.failures)
		: { kind: "fatal", message: rejection.message };
}

async function evaluateProduction(
	s: StageSessionContext,
	produced: ProductionResult,
	schema: StageSchema | undefined,
	timeoutMs: number,
): Promise<ProductionResult> {
	if (produced.kind !== "ok" || !shouldValidateOutput(s, produced.output)) return produced;
	const validation = await validateOutput(schema!, s.skill, timeoutMs, produced.output);
	if (validation.kind === "aborted") return validation.abort;
	if (validation.result.valid) return produced;
	return {
		kind: "rejected",
		rejection: { kind: "schema", output: produced.output, failures: validation.result.failures },
	};
}

function outputOfRejection(rejection: OutputRejection): Output | undefined {
	return rejection.kind === "collector" || rejection.kind === "parser" ? undefined : rejection.output;
}

function outputOfProduction(produced: ProductionResult): Output | undefined {
	if (produced.kind === "ok") return produced.output;
	if (produced.kind === "rejected") return outputOfRejection(produced.rejection);
	return undefined;
}

function outputComparisonValue(output: Output) {
	return {
		kind: output.kind,
		data: output.data,
		artifacts: output.artifacts.map((artifact) => ({ handle: artifact.handle, role: artifact.role })),
	};
}

function outputsEquivalent(a: Output, b: Output): boolean {
	return isDeepStrictEqual(outputComparisonValue(a), outputComparisonValue(b));
}

async function retryUntilValid(
	ctx: WorkflowSessionContext,
	s: StageSessionContext,
	deps: RetryDeps,
	initial: ProductionResult,
): Promise<OutputProduction> {
	const schema = effectiveOutputSchemaOf(s.stage, s.stageName, s.skillContracts);
	const timeoutMs = clampRange(
		s.stage.validateTimeoutMs,
		MIN_VALIDATION_RETRY_TIMEOUT_MS,
		DEFAULT_VALIDATION_RETRY_TIMEOUT_MS,
		MAX_VALIDATION_RETRY_TIMEOUT_MS,
	);
	let current = initial;
	let repairUsed = false;

	for (;;) {
		const evaluated = await evaluateProduction(s, current, schema, timeoutMs);
		if (evaluated.kind === "ok" || evaluated.kind === "fatal") return evaluated;
		if (repairUsed || (s.stage.onInvalid ?? "retry") === "halt") return terminalRejection(evaluated.rejection);
		repairUsed = true;
		const retry = await handleRetry(ctx, s, evaluated.rejection, timeoutMs);
		if (retry.kind === "aborted") return retry.abort;
		const reproduced = await reproduceOutput(ctx, s, deps);
		const previousOutput = outputOfRejection(evaluated.rejection);
		const nextOutput = outputOfProduction(reproduced);
		if (
			previousOutput !== undefined &&
			nextOutput !== undefined &&
			worktreeUnchangedSince(retry.baselineDigest, s) &&
			outputsEquivalent(previousOutput, nextOutput)
		) {
			return { kind: "fatal", message: ERR_VALIDATE_RETRY_UNCHANGED(s.skill || s.stageName) };
		}
		current = reproduced;
	}
}

/**
 * Sent to the AGENT as a follow-up message when an output-schema validation
 * fails — instructs it to re-write the artifact at the same path with a
 * corrected frontmatter. Lives beside its only consumer (this is
 * model-facing prompt text, not a UI constant). `errorLines` is a pre-joined
 * bullet list (one line per failure) so the factory stays single-arg-typed.
 */
const MSG_VALIDATION_RETRY_PROMPT = (skill: string, errorLines: string) =>
	`The ${skill} artifact's frontmatter doesn't satisfy the expected output schema. ` +
	"Fix only the fields listed below, then re-write the artifact at the same path (don't move it):\n\n" +
	`${errorLines}`;

/**
 * The agent-facing repair prompt for a tagged collector/parser/contract
 * rejection (a schema rejection keeps `MSG_VALIDATION_RETRY_PROMPT`).
 * Unlike the schema prompt it names the artifact OR the terminal result
 * block — the agent picks the channel its rejection came from.
 */
const MSG_OUTPUT_REPAIR_PROMPT = (stage: string, errorLines: string) =>
	`The ${stage} stage output was rejected. ` +
	"Fix only the problems listed below, then re-emit the required artifact or terminal result block:\n\n" +
	`${errorLines}`;

/**
 * Translate a thrown `validateOutputData` (user-authored schemas may throw
 * synchronously or reject their Promise) into the canonical fatal-extraction
 * outcome. Async schemas are guarded by `timeoutMs` — the same
 * `validateTimeoutMs` budget that bounds the agent-settle step on a
 * retry.
 */
async function validateOrFatal(
	schema: StageSchema,
	data: unknown,
	skill: string,
	timeoutMs: number,
): Promise<{ kind: "ok"; result: ValidationResult } | Fatal> {
	try {
		const result = await withTimeout(
			Promise.resolve(validateOutputData(schema, data)),
			timeoutMs,
			ERR_SCHEMA_TIMEOUT("outputSchema", timeoutMs),
		);
		return { kind: "ok", result };
	} catch (e) {
		return { kind: "fatal", message: `${skill}: ${formatError(e)}` };
	}
}

async function askAgentToFix(
	ctx: WorkflowSessionContext,
	s: StageSessionContext,
	rejection: OutputRejection,
	timeoutMs: number,
): Promise<void> {
	const stage = s.skill || s.stageName;
	const errorLines = rejectionLines(rejection)
		.map((line) => ` • ${line}`)
		.join("\n");
	const prompt =
		rejection.kind === "schema"
			? MSG_VALIDATION_RETRY_PROMPT(stage, errorLines)
			: MSG_OUTPUT_REPAIR_PROMPT(stage, errorLines);
	await withTimeout(
		resendIntoChild(ctx, prompt),
		timeoutMs,
		`${stage}: validation retry attempt 1 exceeded ${timeoutMs}ms — agent did not settle`,
	);
}

function validationExhausted(failures: SchemaValidationFailure[]): OutputProduction {
	const failureSummary = failures.map(describeFailure).join("; ");
	return { kind: "validation-exhausted", failureSummary };
}
