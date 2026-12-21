/**
 * Session-backed resume continuation — runs inside the reopened child session.
 * Promotion runs produceAndValidateOutput, which owns at most one output repair.
 * Success persists and advances. Validation and extraction failures halt with
 * the adopted session. No second nudge follows rejection or exhaustion.
 */

import { MSG_RESUME_PROMOTED } from "../messages.ts";
import { readBranch, readSessionRef } from "../transcript.ts";
import type { StageSessionContext, WorkflowHostContext, WorkflowSessionContext } from "../types.ts";
import { produceAndValidateOutput } from "./extraction.ts";
import { haltStageOrSoftHalt, haltStageWithValidationFailure } from "./halt-routing.ts";
import { branchOffsetFor } from "./spawn.ts";
import { recordStageSuccess } from "./success-persist.ts";

// Same two-ctx split as the live post-processing pipeline: `observerCtx` is the long-lived launcher/observer
// (user-facing notifications + record + the chain continuation that spawns the
// next stage); `child` is the reopened persisted session (branch reads + repair).
// Observer records and routes; the child owns the transcript and repair.
export async function reattachStageSession(
	observerCtx: WorkflowHostContext,
	child: WorkflowSessionContext,
	s: StageSessionContext,
): Promise<void> {
	const offset = branchOffsetFor(s.stage.sessionPolicy, s.branchOffset);
	const session = readSessionRef(child, offset);
	const result = await produceAndValidateOutput(child, s, readBranch(child), offset);

	if (result.kind === "ok") {
		observerCtx.ui.notify(MSG_RESUME_PROMOTED(s.skill), "info");
		if (!(await recordStageSuccess(observerCtx, s, result.output, session))) return;
		await s.onSuccess(observerCtx, result.output);
		return;
	}
	if (result.kind === "validation-exhausted") {
		return haltStageWithValidationFailure(observerCtx, s, result.failureSummary, session);
	}
	return haltStageOrSoftHalt(observerCtx, s, { kind: "extraction", message: result.message }, session);
}
