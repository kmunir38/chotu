const sensitivePattern = /(password|secret|token|cookie|authorization|oauth|recovery|totp|csrf)/i;

export type LogFields = Record<string, unknown>;

export function log(level: "info" | "warn" | "error", event: string, fields: LogFields = {}): void {
  const safe: LogFields = {};
  for (const [key, value] of Object.entries(fields)) {
    if (sensitivePattern.test(key)) safe[key] = "[redacted]";
    else if (typeof value === "string") safe[key] = value.slice(0, 2_000).replace(/(Bearer\s+)[A-Za-z0-9._~+\/-]+/gi, "$1[redacted]");
    else if (typeof value === "number" || typeof value === "boolean" || value === null) safe[key] = value;
  }
  const record = JSON.stringify({ at: new Date().toISOString(), level, event, ...safe });
  (level === "error" ? process.stderr : process.stdout).write(record + "\n");
}
