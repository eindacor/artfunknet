export function isLocalDevelopment(environment: NodeJS.ProcessEnv = process.env): boolean {
  if (environment.NODE_ENV === "production") return false;
  try {
    const url = new URL(environment.APP_BASE_URL ?? "http://localhost:3000");
    return ["http:", "https:"].includes(url.protocol) &&
      ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch {
    return false;
  }
}
