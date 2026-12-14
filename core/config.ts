export interface Config {
  databaseUrl: string;
  port: number;
  gatewayUrl: string;
  callbackUrl: string;
  autoProvisionDevices: boolean;
  pgPoolMax: number;
  /** Most sends in flight per worker (spec "Worker loop"; the priority scenario lowers it to 50). */
  maxInFlight: number;
}

type Env = Record<string, string | undefined>;

function parseBool(name: string, raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === "") return fallback;
  const v = raw.trim().toLowerCase();
  if (["1", "true", "yes", "on"].includes(v)) return true;
  if (["0", "false", "no", "off"].includes(v)) return false;
  throw new Error(`${name} must be a boolean, got ${JSON.stringify(raw)}`);
}

function parseInt10(name: string, raw: string | undefined, fallback: number, min: number, max: number): number {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw.trim())) throw new Error(`${name} must be an integer, got ${JSON.stringify(raw)}`);
  const n = Number(raw);
  if (n < min || n > max) throw new Error(`${name} must be between ${min} and ${max}, got ${n}`);
  return n;
}

function parseUrl(name: string, raw: string | undefined, fallback: string): string {
  const v = raw === undefined || raw === "" ? fallback : raw;
  try {
    new URL(v);
  } catch {
    throw new Error(`${name} must be a URL, got ${JSON.stringify(v)}`);
  }
  return v;
}

/**
 * The gateway client speaks plain http only. `host:9000` with no scheme parses as a URL with protocol
 * `host:`, and https would make every request fail to build, so both fail here, at start.
 */
function parseHttpUrl(name: string, raw: string | undefined, fallback: string): string {
  const v = parseUrl(name, raw, fallback);
  if (new URL(v).protocol !== "http:") throw new Error(`${name} must be an http:// URL, got ${JSON.stringify(v)}`);
  return v;
}

/** Reads and validates configuration. Throws on a bad value so the process fails at start, not mid-run. */
export function loadConfig(env: Env = process.env): Config {
  return {
    databaseUrl: parseUrl("DATABASE_URL", env.DATABASE_URL, "postgres://postgres:postgres@localhost:5432/postgres"),
    port: parseInt10("PORT", env.PORT, 8080, 1, 65535),
    gatewayUrl: parseHttpUrl("GATEWAY_URL", env.GATEWAY_URL, "http://localhost:9000"),
    callbackUrl: parseUrl("CALLBACK_URL", env.CALLBACK_URL, "http://localhost:8080/callbacks/gateway"),
    autoProvisionDevices: parseBool("AUTO_PROVISION_DEVICES", env.AUTO_PROVISION_DEVICES, false),
    pgPoolMax: parseInt10("PG_POOL_MAX", env.PG_POOL_MAX, 10, 1, 1000),
    maxInFlight: parseInt10("MAX_IN_FLIGHT", env.MAX_IN_FLIGHT, 1500, 1, 100_000),
  };
}
