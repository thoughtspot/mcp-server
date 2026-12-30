import { ThoughtSpotApiError } from "../../services/types";
import { getStatusClass } from "./metric-context";
import { METRIC_NAMES } from "./metric-types";
import type { MetricsRecorder } from "./metrics-recorder";

// success: new token stored. upstream_error: this try failed, another one is
// scheduled. expired: no token left to refresh, so the user must sign in again.
// error: our own code failed, not the cluster.
export type TokenRefreshOutcome =
	| "success"
	| "upstream_error"
	| "expired"
	| "error";

export function recordTokenRefresh(
	recorder: MetricsRecorder,
	{
		outcome,
		isRetry,
		timeToExpiryMs,
		error,
	}: {
		outcome: TokenRefreshOutcome;
		// An earlier refresh of the same token failed.
		isRetry: boolean;
		// From the start of this refresh to the token's real expiry. Undefined if the
		// expiry is unknown.
		timeToExpiryMs?: number;
		error?: unknown;
	},
): void {
	const labels = { outcome, is_retry: isRetry };
	recorder.count(METRIC_NAMES.tokenRefreshTotal, 1, {
		...labels,
		// Timeouts and network errors have no status.
		...(error !== undefined && {
			status_class:
				error instanceof ThoughtSpotApiError
					? getStatusClass(error.status)
					: "unknown",
		}),
	});
	if (timeToExpiryMs !== undefined) {
		// 0 means the refresh started too late.
		recorder.histogram(
			METRIC_NAMES.tokenRefreshTimeToExpiryMs,
			Math.max(0, timeToExpiryMs),
			labels,
		);
	}
}
