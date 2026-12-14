type Level = "debug" | "info" | "warn" | "error";

/** One JSON line per call, so logs can be searched by field (spec "Observability"). */
export function log(level: Level, msg: string, fields: Record<string, unknown> = {}): void {
  const line = JSON.stringify({ ts: new Date().toISOString(), level, msg, ...fields });
  if (level === "error" || level === "warn") process.stderr.write(line + "\n");
  else process.stdout.write(line + "\n");
}

export function errFields(err: unknown): Record<string, unknown> {
  if (err instanceof Error) return { error: err.message, code: (err as { code?: unknown }).code };
  return { error: String(err) };
}
