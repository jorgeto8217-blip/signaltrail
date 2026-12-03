import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const SECRET_PREFIX = "whsec_";

/** A webhook secret's shape; also enforced by a CHECK constraint in the database. */
export const WEBHOOK_SECRET_PATTERN = /^whsec_[0-9a-f]{64}$/;

/** A new random webhook secret (256 bits). Shown once when it is set. */
export function generateWebhookSecret(): string {
  return `${SECRET_PREFIX}${randomBytes(32).toString("hex")}`;
}

/** The `X-Hub-Signature-256` value GitHub sends for `body`: `sha256=` + hex HMAC-SHA256. */
export function signPayload(secret: string, body: Buffer | string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

/**
 * True when `header` is a well-formed `sha256=<64 hex>` signature of the exact
 * request bytes under `secret`. The digests are compared in constant time; any
 * other header shape (including the legacy SHA-1 `sha1=` form) is rejected.
 */
export function verifySignature(secret: string, body: Buffer, header: string | undefined): boolean {
  if (header === undefined) return false;
  const match = /^sha256=([0-9a-fA-F]{64})$/.exec(header.trim());
  if (match === null) return false;
  const received = Buffer.from(match[1]!.toLowerCase(), "hex");
  const expected = createHmac("sha256", secret).update(body).digest();
  return received.length === expected.length && timingSafeEqual(received, expected);
}
