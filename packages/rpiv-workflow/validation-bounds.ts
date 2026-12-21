/**
 * Output-validation policy bounds — retry-count defaults and range limits for
 * script stages and load-time rules, plus per-attempt timeout clamps shared by
 * session extraction (`sessions/extraction.ts`) and input preflight
 * (`runner/input-validation.ts`).
 *
 * A dependency-free LEAF (zero imports) so `validate/` can read the bounds
 * WITHOUT importing `validate-output.ts`. `validate-output.ts` re-exports
 * these so runtime callers keep one import.
 */

export const MIN_VALIDATION_RETRIES = 1;
export const MAX_VALIDATION_RETRIES = 3;
export const DEFAULT_VALIDATION_RETRIES = 1;

export const DEFAULT_VALIDATION_RETRY_TIMEOUT_MS = 5 * 60 * 1000;
/** Hard ceiling for a single validation attempt; mirrors MAX_BASH_TOOL_TIMEOUT_MS in packages/rpiv-pi/extensions/rpiv-core/bash-timeout.ts — same 30-min value, separately owned. */
export const MAX_VALIDATION_RETRY_TIMEOUT_MS = 30 * 60 * 1000;
export const MIN_VALIDATION_RETRY_TIMEOUT_MS = 1_000;

/**
 * Clamp `raw` to `[min, max]`, defaulting to `def` when `raw` is `undefined`.
 * This helper is used only for `validateTimeoutMs` in session extraction and
 * input preflight. Script retry counts use `DEFAULT_VALIDATION_RETRIES`
 * directly and load-time range checks, not this helper. Programmatic callers
 * that bypass load validation clamp to the nearest bound.
 */
export function clampRange(raw: number | undefined, min: number, def: number, max: number): number {
	return Math.max(min, Math.min(raw ?? def, max));
}
