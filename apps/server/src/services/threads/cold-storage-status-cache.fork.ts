import type { ColdStorageStatusResponse } from "@bb/server-contract";

export const COLD_STORAGE_STATUS_TTL_MS = 10_000;

interface CachedStatus {
  expiresAt: number;
  value: Promise<ColdStorageStatusResponse>;
}

const cache = new WeakMap<object, CachedStatus>();

export function invalidateColdStorageStatus(owner: object): void {
  cache.delete(owner);
}

export function readCachedColdStorageStatus(
  owner: object,
  now: number,
  compute: () => Promise<ColdStorageStatusResponse>,
): Promise<ColdStorageStatusResponse> {
  const cached = cache.get(owner);
  if (cached !== undefined && now < cached.expiresAt) return cached.value;
  const entry: CachedStatus = {
    expiresAt: now + COLD_STORAGE_STATUS_TTL_MS,
    value: compute(),
  };
  cache.set(owner, entry);
  entry.value.catch(() => {
    if (cache.get(owner) === entry) cache.delete(owner);
  });
  return entry.value;
}
