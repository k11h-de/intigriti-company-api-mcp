import { describe, it, expect } from "vitest";
import {
  IntigritiApiError,
  describeApiErrorBody,
  MAX_ERROR_DETAIL_LENGTH,
} from "../src/errors.js";

describe("describeApiErrorBody", () => {
  it("extracts code and flattened extraParameters from a 400 validation body", () => {
    const body = {
      title: "Bad request.",
      status: 400,
      code: "UNVALI001",
      extraParameters: {
        closeReason: ["Close Reason must be empty when Status Trigger is not 1."],
      },
    };
    expect(describeApiErrorBody(body)).toBe(
      "code UNVALI001; closeReason: Close Reason must be empty when Status Trigger is not 1."
    );
  });

  it("extracts code from a 403 body without extraParameters", () => {
    expect(describeApiErrorBody({ title: "Forbidden", status: 403, code: "FORBID001" })).toBe(
      "code FORBID001"
    );
  });

  it("joins multiple messages per key and multiple keys", () => {
    const out = describeApiErrorBody({
      code: "UNVALI001",
      extraParameters: { a: ["one", "two"], b: "three", c: [42, null], d: [] },
    });
    expect(out).toBe("code UNVALI001; a: one / two; b: three");
  });

  it("parses a JSON string body (e.g. problem+json returned as text)", () => {
    expect(describeApiErrorBody('{"code":"FORBID001"}')).toBe("code FORBID001");
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["empty string", ""],
    ["plain text", "Internal Server Error"],
    ["HTML", "<html><body>502 Bad Gateway</body></html>"],
    ["malformed JSON", '{"code": "UNVA'],
    ["array", ["x"]],
    ["number", 500],
    ["object without known fields", { secret: "redacted-token", message: "nope" }],
    ["non-string code", { code: 123 }],
  ])("returns undefined for %s", (_label, body) => {
    expect(describeApiErrorBody(body)).toBeUndefined();
  });

  it("never surfaces fields other than code and extraParameters", () => {
    const out = describeApiErrorBody({
      code: "X",
      secret: "redacted-token",
      detail: "also-hidden",
    });
    expect(out).toBe("code X");
  });

  it("collapses whitespace/newlines", () => {
    expect(
      describeApiErrorBody({ extraParameters: { f: ["line1\n\n  line2"] } })
    ).toBe("f: line1 line2");
  });

  it("caps the length", () => {
    const out = describeApiErrorBody({
      code: "UNVALI001",
      extraParameters: { f: ["x".repeat(5000)] },
    })!;
    expect(out.length).toBe(MAX_ERROR_DETAIL_LENGTH);
    expect(out.endsWith("…")).toBe(true);
  });
});

describe("IntigritiApiError message", () => {
  it("includes the extracted details", () => {
    const err = new IntigritiApiError({
      status: 400,
      method: "PUT",
      url: "https://api.example.com/v2.1/submissions/P-1/state",
      body: { code: "UNVALI001", extraParameters: { closeReason: ["must be empty"] } },
    });
    expect(err.message).toBe(
      "PUT https://api.example.com/v2.1/submissions/P-1/state -> 400 (code UNVALI001; closeReason: must be empty)"
    );
  });

  it("keeps the bare message when the body has no details", () => {
    const err = new IntigritiApiError({ status: 500, method: "GET", url: "u", body: "oops" });
    expect(err.message).toBe("GET u -> 500");
  });
});
