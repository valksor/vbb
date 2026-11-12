import { BRAND_PRODUCT } from "@bb/config/brand";

const HEALTH_PATH = "/health";

export function withHealthProduct<Body extends object>(
  pathname: string | undefined,
  body: Body,
): Body | (Body & { product: string }) {
  return pathname === HEALTH_PATH ? { ...body, product: BRAND_PRODUCT } : body;
}
