const SECRET_KEY_PATTERN = /(token|secret|password|authorization|signature|pat|key|cookie)/i;

function redactString(value: string): string {
  return value
    .replace(/\b\d{6,12}:[A-Za-z0-9_-]{25,}\b/g, "[REDACTED_TG_TOKEN]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]+\b/g, "[REDACTED_GH_PAT]")
    .replace(/\bgh[pousr]_[A-Za-z0-9]+\b/g, "[REDACTED_GH_TOKEN]")
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, "Bearer [REDACTED]");
}

function sanitizeLogValue(value: unknown, depth = 0): unknown {
  if (depth > 4) return "[MAX_DEPTH]";
  if (typeof value === "string") return redactString(value);
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactString(value.message),
    };
  }
  if (Array.isArray(value)) {
    return value.slice(0, 20).map((item) => sanitizeLogValue(item, depth + 1));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      if (SECRET_KEY_PATTERN.test(k)) {
        out[k] = "[REDACTED]";
      } else {
        out[k] = sanitizeLogValue(v, depth + 1);
      }
    }
    return out;
  }
  return value;
}

export const logger = {
  info(message: string, meta?: Record<string, unknown>): void {
    console.log(
      JSON.stringify({
        level: "info",
        ts: new Date().toISOString(),
        message: redactString(message),
        ...(meta ? (sanitizeLogValue(meta) as Record<string, unknown>) : {}),
      }),
    );
  },

  warn(message: string, meta?: Record<string, unknown>): void {
    console.warn(
      JSON.stringify({
        level: "warn",
        ts: new Date().toISOString(),
        message: redactString(message),
        ...(meta ? (sanitizeLogValue(meta) as Record<string, unknown>) : {}),
      }),
    );
  },

  error(message: string, meta?: Record<string, unknown>): void {
    console.error(
      JSON.stringify({
        level: "error",
        ts: new Date().toISOString(),
        message: redactString(message),
        ...(meta ? (sanitizeLogValue(meta) as Record<string, unknown>) : {}),
      }),
    );
  },
};
