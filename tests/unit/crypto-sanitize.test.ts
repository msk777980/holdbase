import { describe, expect, it } from "vitest";
import { hmacSha256Hex, timingSafeEqualStrings, verifyCallbackSignature } from "../../src/lib/crypto";
import {
  isBackTriggerWord,
  isCancelTriggerWord,
  isStartTriggerWord,
  parseFlexibleTime,
  sanitizeFilename,
  toSafeSlug,
  validateUploadMetadata,
} from "../../src/lib/sanitize";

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

  it("matches exact Goomba, Back, and Cancel trigger words cleanly without false positives", () => {
    expect(isStartTriggerWord("گومبا")).toBe(true);
    expect(isStartTriggerWord("  گومبا!  ")).toBe(true);
    expect(isStartTriggerWord("ګومبا")).toBe(true);
    expect(isStartTriggerWord("گومبایا")).toBe(false);
    expect(isStartTriggerWord("سلام گومبا")).toBe(false);
    expect(isStartTriggerWord("این گومبا چیه")).toBe(false);

    expect(isCancelTriggerWord("انصراف")).toBe(true);
    expect(isCancelTriggerWord("لغو!")).toBe(true);
    expect(isCancelTriggerWord("لغو تکلیف شماره ۳")).toBe(false);

    expect(isBackTriggerWord("بازگشت")).toBe(true);
    expect(isBackTriggerWord("برگشت")).toBe(true);
    expect(isBackTriggerWord("سلام")).toBe(false);
  });

  it("parses flexible Persian/English times and rejects invalid times cleanly", () => {
    expect(parseFlexibleTime("۱۰:۳۰")).toEqual({ ok: true, hhmm: "10:30", minutesOfDay: 630 });
    expect(parseFlexibleTime("10.30")).toEqual({ ok: true, hhmm: "10:30", minutesOfDay: 630 });
    expect(parseFlexibleTime("۸ و نیم")).toEqual({ ok: true, hhmm: "08:30", minutesOfDay: 510 });
    expect(parseFlexibleTime("۴ عصر")).toEqual({ ok: true, hhmm: "16:00", minutesOfDay: 960 });
    expect(parseFlexibleTime("ساعت ۱۲:۰۰")).toEqual({ ok: true, hhmm: "12:00", minutesOfDay: 720 });
    expect(parseFlexibleTime("99:99").ok).toBe(false);
    expect(parseFlexibleTime("سلام").ok).toBe(false);
  });
});
