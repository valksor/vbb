import { BRAND_CLI, BRAND_PRODUCT } from "@bb/config/brand";
import { CliExitError } from "./action.js";
import { cliFetch } from "./client.js";

const PRODUCT_PROBE_TIMEOUT_MS = 2_000;

export type ServerProduct = "other" | "unconfirmed" | "unreachable" | "vbb";

export async function readServerProduct(
  serverUrl: string,
): Promise<ServerProduct> {
  let response: Response;
  try {
    response = await cliFetch(`${serverUrl}/health`, {
      signal: AbortSignal.timeout(PRODUCT_PROBE_TIMEOUT_MS),
    });
  } catch {
    return "unreachable";
  }
  if (!response.ok) {
    return "unconfirmed";
  }
  let body: unknown;
  try {
    body = await response.json();
  } catch {
    return "unconfirmed";
  }
  if (typeof body !== "object" || body === null) {
    return "unconfirmed";
  }
  return "product" in body && body.product === BRAND_PRODUCT ? "vbb" : "other";
}

export function formatNotVbbServer(serverUrl: string): string {
  return `This server is not ${BRAND_CLI} (${serverUrl}).`;
}

function formatUnconfirmedServer(serverUrl: string): string {
  return `${BRAND_CLI} could not confirm which server answered at ${serverUrl}.`;
}

export async function assertServerIsVbb(serverUrl: string): Promise<void> {
  const product = await readServerProduct(serverUrl);
  if (product === "other" || product === "unconfirmed") {
    const reason =
      product === "other"
        ? formatNotVbbServer(serverUrl)
        : formatUnconfirmedServer(serverUrl);
    throw new CliExitError(`${reason} ${BRAND_CLI} did not change it.`, 1);
  }
}

export async function warnWhenServerIsNotVbb(serverUrl: string): Promise<void> {
  const product = await readServerProduct(serverUrl);
  if (product === "other") {
    console.error(`Warning: ${formatNotVbbServer(serverUrl)}`);
  } else if (product === "unconfirmed") {
    console.error(`Warning: ${formatUnconfirmedServer(serverUrl)}`);
  }
}
