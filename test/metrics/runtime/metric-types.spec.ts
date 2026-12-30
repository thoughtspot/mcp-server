import { describe, expect, it, vi } from "vitest";
import {
	HISTOGRAM_BUCKETS_MS,
	METRIC_NAMES,
	getHistogramBuckets,
	getMetricKind,
	normalizeMetricLabels,
} from "../../../src/metrics/runtime/metric-types";

describe("metric-types", () => {
	it("returns the configured metric kind for known metrics", () => {
		expect(getMetricKind(METRIC_NAMES.httpRequestsTotal)).toBe("counter");
		expect(getMetricKind(METRIC_NAMES.httpRequestDurationMs)).toBe("histogram");
		expect(getMetricKind(METRIC_NAMES.httpInflightRequests)).toBe("gauge");
	});

	it("gives every metric increasing histogram buckets", () => {
		for (const name of Object.values(METRIC_NAMES)) {
			const buckets = getHistogramBuckets(name);
			expect(buckets).toEqual([...new Set(buckets)].sort((a, b) => a - b));
		}
		expect(getHistogramBuckets(METRIC_NAMES.toolDurationMs)).toBe(
			HISTOGRAM_BUCKETS_MS,
		);
	});

	it("normalizes labels and drops forbidden or unknown keys", () => {
		const warnSpy = vi
			.spyOn(console, "warn")
			.mockImplementation(() => undefined);

		const labels = normalizeMetricLabels({
			route_group: "mcp",
			outcome: "success",
			is_thinking: true,
			instanceUrl: "https://tenant.thoughtspot.cloud",
			unexpected_key: "value",
			tool_name: undefined,
		});

		expect(labels).toEqual({
			is_thinking: "true",
			outcome: "success",
			route_group: "mcp",
		});
		expect(warnSpy).toHaveBeenCalledTimes(2);
	});
});
