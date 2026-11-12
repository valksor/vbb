import {
  listDbBackups,
  listDbRestoreRollbacks,
  pruneDbBackups,
  pruneDbRestoreRollbacks,
  type DbBackupEntry,
  type DbBackupFormat,
  type DbBackupKind,
  type DbRestoreRollbackEntry,
} from "@bb/config/db-backups";
import {
  recoverInterruptedDbRestore,
  restoreDbBackup as restoreDbBackupInDataDir,
  type RestoreDbBackupResult,
  type RestoreRecoveryResult,
} from "@bb/config/db-backup-restore";

export function restoreDbBackup(
  dataDir: string,
  name: string,
): Promise<RestoreDbBackupResult> {
  return restoreDbBackupInDataDir(dataDir, name);
}

export interface RecoverDbBackupRestoreOptions {
  force?: boolean;
}

export function recoverDbBackupRestore(
  dataDir: string,
  options: RecoverDbBackupRestoreOptions = {},
): Promise<RestoreRecoveryResult | null> {
  return recoverInterruptedDbRestore(dataDir, () => undefined, {
    forceUnknown: options.force === true,
  });
}

export type { RestoreDbBackupResult, RestoreRecoveryResult };
export {
  listDbBackups,
  listDbRestoreRollbacks,
  pruneDbBackups,
  pruneDbRestoreRollbacks,
};
export type {
  DbBackupEntry,
  DbBackupFormat,
  DbBackupKind,
  DbRestoreRollbackEntry,
};
