const encoder = new TextEncoder();

/**
 * Constant-time string comparison using SHA-256 digests to avoid length leaks.
 */
export async function timingSafeEqualStrings(a: string, b: string): Promise<boolean> {
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(a)),
    crypto.subtle.digest("SHA-256", encoder.encode(b)),
  ]);
  return crypto.subtle.timingSafeEqual(hashA, hashB);
}

/**
 * Compute HMAC-SHA256 hex digest over payload string.
 */
export async function hmacSha256Hex(secret: string, message: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await crypto.subtle.sign("HMAC", key, encoder.encode(message));
  return bytesToHex(new Uint8Array(sig));
}

/**
 * Verify callback HMAC-SHA256 signature (`sha256=<hex>`) with replay window check.
 */
export async function verifyCallbackSignature(params: {
  secret: string;
  timestampHeader: string | null;
  signatureHeader: string | null;
  rawBody: string;
  nowEpochSeconds?: number;
  maxSkewSeconds?: number;
}): Promise<{ ok: boolean; reason?: string }> {
  const {
    secret,
    timestampHeader,
    signatureHeader,
    rawBody,
    nowEpochSeconds = Math.floor(Date.now() / 1000),
    maxSkewSeconds = 300,
  } = params;

  if (!secret) return { ok: false, reason: "missing_secret" };
  if (!timestampHeader || !signatureHeader) {
    return { ok: false, reason: "missing_signature_headers" };
  }

  const ts = Number.parseInt(timestampHeader, 10);
  if (!Number.isFinite(ts) || Math.abs(nowEpochSeconds - ts) > maxSkewSeconds) {
    return { ok: false, reason: "timestamp_out_of_window" };
  }

  const expectedHex = await hmacSha256Hex(secret, `${ts}.${rawBody}`);
  const expectedHeader = `sha256=${expectedHex}`;
  const valid = await timingSafeEqualStrings(signatureHeader.trim().toLowerCase(), expectedHeader);
  return valid ? { ok: true } : { ok: false, reason: "invalid_signature" };
}

export function generateRandomTokenHex(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

export function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (const b of bytes) {
    hex += b.toString(16).padStart(2, "0");
  }
  return hex;
}
