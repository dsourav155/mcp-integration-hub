import { trace } from "@opentelemetry/api";
import { describe, expect, it } from "vitest";
import { startTracing, stripQuery } from "../../src/obs/tracing.js";

describe("p8 tracing configuration", () => {
	it("stays off without an endpoint or exporter (no-op tracer)", () => {
		expect(startTracing({ version: "test" })).toBeUndefined();
		const span = trace.getTracer("x").startSpan("probe");
		expect(span.isRecording()).toBe(false);
		span.end();
	});

	it("strips query strings and fragments from URLs and request targets", () => {
		expect(stripQuery("/oauth/google/callback?state=a&code=b")).toBe(
			"/oauth/google/callback",
		);
		expect(stripQuery("https://h.test/p?x=1#frag")).toBe("https://h.test/p");
		expect(stripQuery("https://h.test/p#frag")).toBe("https://h.test/p");
		expect(stripQuery("/v1/sources")).toBe("/v1/sources");
	});
});
