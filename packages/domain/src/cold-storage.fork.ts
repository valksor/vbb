export const COLD_STORAGE_MIN_MOVE_AFTER_DAYS = 1;
export const COLD_STORAGE_MAX_MOVE_AFTER_DAYS = 3650;
export const COLD_STORAGE_DEFAULT_MOVE_AFTER_DAYS = 7;

export function isValidColdStorageMoveAfterDays(value: unknown): boolean {
  return (
    value === null ||
    (typeof value === "number" &&
      Number.isInteger(value) &&
      value >= COLD_STORAGE_MIN_MOVE_AFTER_DAYS &&
      value <= COLD_STORAGE_MAX_MOVE_AFTER_DAYS)
  );
}
