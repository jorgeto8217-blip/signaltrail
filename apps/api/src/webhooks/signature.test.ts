import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { generateWebhookSecret, signPayload, verifySignature, WEBHOOK_SECRET_PATTERN } from "./signature.js";

// Example from GitHub's "Validating webhook deliveries" documentation.
const DOC_SECRET = "It's a Secret to Everybody";
const DOC_BODY = Buffer.from("Hello, World!");
const DOC_SIGNATURE = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";

describe("webhook signatures", () => {
  it("matches GitHub's documented example", () => {
    expect(signPayload(DOC_SECRET, DOC_BODY)).toBe(DOC_SIGNATURE);
    expect(verifySignature(DOC_SECRET, DOC_BODY, DOC_SIGNATURE)).toBe(true);
  });

  it("accepts upper-case hex and surrounding whitespace", () => {
    const upper = `sha256=${DOC_SIGNATURE.slice(7).toUpperCase()}`;
    expect(verifySignature(DOC_SECRET, DOC_BODY, upper)).toBe(true);
    expect(verifySignature(DOC_SECRET, DOC_BODY, ` ${DOC_SIGNATURE} `)).toBe(true);
  });

  it("rejects a changed body, another secret or a missing header", () => {
    expect(verifySignature(DOC_SECRET, Buffer.from("Hello, World?"), DOC_SIGNATURE)).toBe(false);
    expect(verifySignature("another secret", DOC_BODY, DOC_SIGNATURE)).toBe(false);
    expect(verifySignature(DOC_SECRET, DOC_BODY, undefined)).toBe(false);
  });

  it("checks every byte, including whitespace GitHub would not add", () => {
    const body = Buffer.from('{"a":1}');
    const signature = signPayload("s", body);
    expect(verifySignature("s", Buffer.from('{"a":1}\n'), signature)).toBe(false);
    expect(verifySignature("s", Buffer.from('{"a": 1}'), signature)).toBe(false);
  });

  it.each([
    ["", "empty"],
    ["sha256=", "no digest"],
    [DOC_SIGNATURE.slice(0, -2), "short digest"],
    [`${DOC_SIGNATURE}00`, "long digest"],
    [DOC_SIGNATURE.replace("sha256=", "sha512="), "other algorithm"],
    [DOC_SIGNATURE.slice(7), "no prefix"],
    [`sha256=${"z".repeat(64)}`, "not hex"],
  ])("rejects a malformed header (%s: %s)", (value) => {
    expect(verifySignature(DOC_SECRET, DOC_BODY, value)).toBe(false);
  });

  it("rejects the legacy SHA-1 header even when it is correct", () => {
    const sha1 = `sha1=${createHmac("sha1", DOC_SECRET).update(DOC_BODY).digest("hex")}`;
    expect(verifySignature(DOC_SECRET, DOC_BODY, sha1)).toBe(false);
  });

  it("generates distinct 256-bit secrets", () => {
    const a = generateWebhookSecret();
    const b = generateWebhookSecret();
    expect(a).toMatch(WEBHOOK_SECRET_PATTERN);
    expect(a).not.toBe(b);
  });
});
