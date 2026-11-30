/**
 * Reads a required environment variable or fails fast with a clear message.
 */
export function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

/**
 * Reads an optional trimmed environment variable.
 */
export function optionalEnv(name: string, fallback = ""): string {
  return process.env[name]?.trim() || fallback;
}
