import { describe, expect, it } from "vitest";
import {
  computeSha256,
  encodeGitHubBlobUrl,
  isSafeSegment,
  sanitizeFilename,
  signCallbackBody,
  validateBytesAndExtension,
} from "../../.github/scripts/process-upload.mjs";

describe("GitHub Actions process-upload.mjs safety & verification", () => {
  it("blocks path traversal in course/category slugs", () => {
    expect(isSafeSegment("french-grammar")).toBe(true);
    expect(isSafeSegment("../secrets")).toBe(false);
    expect(isSafeSegment("a/b")).toBe(false);
    expect(isSafeSegment("")).toBe(false);
  });

  it("validates PDF magic bytes and rejects disguised executables", () => {
    const realPdf = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "ascii");
    expect(() => validateBytesAndExtension(realPdf, ".pdf")).not.toThrow();

    const fakePdfWithMz = Buffer.from("MZ\x90\x00\x03\x00\x00\x00", "binary");
    expect(() => validateBytesAndExtension(fakePdfWithMz, ".pdf")).toThrow(/MZ\/PE/);

    const fakePdfText = Buffer.from("not actually a pdf", "utf8");
    expect(() => validateBytesAndExtension(fakePdfText, ".pdf")).toThrow(/PDF signature/);

    const realPng = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
    expect(() => validateBytesAndExtension(realPng, ".png")).not.toThrow();
  });

  it("computes deterministic SHA-256 and safe GitHub blob URLs", () => {
    const buf = Buffer.from("%PDF-1.4 sample content", "ascii");
    const hash = computeSha256(buf);
    expect(hash).toHaveLength(64);
    expect(hash).toBe(computeSha256(buf));

    const safeName = sanitizeFilename("جزوه جلسه ۱.pdf");
    expect(safeName).toMatch(/^[a-z0-9._-]+\.pdf$/);

    const url = encodeGitHubBlobUrl("msk777980/holdbase", "main", `materials/grammar/notes/2026-12-23_${hash.slice(0, 8)}_${safeName}`);
    expect(url).toContain("https://github.com/msk777980/holdbase/blob/main/materials/grammar/notes/");
  });

  it("produces valid HMAC callback headers", () => {
    const { timestamp, signature } = signCallbackBody("cb-secret", '{"job_id":"1"}', 1800000000);
    expect(timestamp).toBe("1800000000");
    expect(signature).toMatch(/^sha256=[a-f0-9]{64}$/);
  });
});
