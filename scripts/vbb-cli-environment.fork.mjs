import { DEFAULT_SERVER_PORT } from "./vbb-brand.fork.mjs";

const HEALTH_TIMEOUT_MS = 5_000;
const INHERITED_CONTEXT_KEYS = [
  "BB_ENVIRONMENT_ID",
  "BB_HOST_DAEMON_PORT",
  "BB_PROJECT_ID",
  "BB_TERMINAL_SESSION_ID",
  "BB_THREAD_ID",
  "BB_THREAD_STORAGE",
];

export function vbbServerUrl(environment = process.env) {
  const port = environment.BB_SERVER_PORT ?? DEFAULT_SERVER_PORT;
  if (!/^\d+$/u.test(port)) throw new Error("BB_SERVER_PORT must be numeric");
  return `http://127.0.0.1:${port}`;
}

export function vbbCliEnvironment(cli, environment = process.env) {
  return {
    ...Object.fromEntries(
      INHERITED_CONTEXT_KEYS.map((key) => [key, undefined]),
    ),
    BB_CLI: cli,
    BB_SERVER_URL: vbbServerUrl(environment),
  };
}

export function explicitBbCli(environment = process.env) {
  if ((environment.BB_THREAD_ID ?? "").trim() !== "") return undefined;
  const explicit = environment.BB_CLI?.trim();
  return explicit === "" ? undefined : explicit;
}

export async function assertVbbServer(
  environment = process.env,
  fetchImpl = fetch,
) {
  const url = vbbServerUrl(environment);
  let health;
  try {
    const response = await fetchImpl(`${url}/health`, {
      signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
    });
    health = await response.json();
  } catch (error) {
    throw new Error(
      `cannot reach a vbb server at ${url}; no plugin was changed. Start vbb, or set BB_SERVER_PORT to its port.`,
      { cause: error },
    );
  }
  if (
    typeof health !== "object" ||
    health === null ||
    health.product !== "vbb"
  ) {
    throw new Error(
      `the server at ${url} does not report product vbb; no plugin was changed. Set BB_SERVER_PORT to the port of your vbb server.`,
    );
  }
}
