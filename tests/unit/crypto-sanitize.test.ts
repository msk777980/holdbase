import { describe, expect, it } from "vitest";
import { hmacSha256Hex, timingSafeEqualStrings, verifyCallbackSignature } from "../../src/lib/crypto";
import { sanitizeFilename, toSafeSlug, validateUploadMetadata } from "../../src/lib/sanitize";

describe("Security, crypto, and filename sanitization", () => {
  it("compares strings in constant time", async () => {
    expect(await timingSafeEqualStrings("secret-123", "secret-123")).toBe(true);
    expect(await timingSafeEqualStrings("secret-123", "secret-124")).toBe(false);
    expect(await timingSafeEqualStrings("short", "much-longer-secret")).toBe(false);
  });

  it("verifies HMAC-SHA256 callback signatures and rejects replay/tampering", async () => {
    const secret = "super-secret-key";
    const body = JSON.stringify({ job_id: "job-1", status: "completed" });
    const nowSec = 1_800_000_000;
    const sig = await hmacSha256Hex(secret, `${nowSec}.${body}`);

    const valid = await verifyCallbackSignature({
      secret,
      timestampHeader: String(nowSec),
      signatureHeader: `sha256=${sig}`,
      rawBody: body,
      nowEpochSeconds: nowSec + 10,
    });
    expect(valid.ok).toBe(true);

    const expired = await verifyCallbackSignature({
      secret,
      timestampHeader: String(nowSec - 600),
      signatureHeader: `sha256=${sig}`,
      rawBody: body,
      nowEpochSeconds: nowSec,
    });
    expect(expired.ok).toBe(false);

    const tampered = await verifyCallbackSignature({
      secret,
      timestampHeader: String(nowSec),
      signatureHeader: `sha256=${sig}`,
      rawBody: JSON.stringify({ job_id: "job-1", status: "failed" }),
      nowEpochSeconds: nowSec,
    });
    expect(tampered.ok).toBe(false);
  });

  it("sanitizes path traversal and transliterates Persian slugs/filenames safely", () => {
    expect(toSafeSlug("متن پایه")).toBe("mtn-payh");
    expect(sanitizeFilename("../../../etc/passwd.exe", ".pdf")).toBe("passwd.exe");
    expect(sanitizeFilename("جزوه گرامر جلسه دوم.pdf")).toBe("jzvh-gramr-jlsh-dvm.pdf");
  });

  it("blocks dangerous executables and oversized Telegram files", () => {
    const exeCheck = validateUploadMetadata({
      filename: "malware.exe",
      mimeType: "application/x-msdownload",
      fileSize: 1024,
      maxBytes: 20 * 1024 * 1024,
    });
    expect(exeCheck.ok).toBe(false);

    const bigPdf = validateUploadMetadata({
      filename: "book.pdf",
      mimeType: "application/pdf",
      fileSize: 25 * 1024 * 1024,
      maxBytes: 20 * 1024 * 1024,
    });
    expect(bigPdf.ok).toBe(false);

    const okPdf = validateUploadMetadata({
      filename: "lecture.pdf",
      mimeType: "application/pdf",
      fileSize: 1024 * 100,
      maxBytes: 20 * 1024 * 1024,
    });
    expect(okPdf.ok).toBe(true);
  });
});
