import { restoreDbBackup } from "../../src/db-backup-restore.fork.js";

const [dataDir, name, stopAt] = process.argv.slice(2);
if (dataDir === undefined || name === undefined || stopAt === undefined) {
  throw new Error(
    "usage: <dataDir> <name> <staged|movedFirst|moved|installed>",
  );
}

const hold = async (): Promise<void> => {
  const keepAlive = setInterval(() => undefined, 1_000);
  process.stdout.write(`holding at ${stopAt}\n`);
  await new Promise<void>(() => keepAlive);
};

await restoreDbBackup(dataDir, name, {
  afterInstall: stopAt === "installed" ? hold : undefined,
  afterMoveAside: stopAt === "moved" ? hold : undefined,
  afterMoveAsideEntry: async (moved) => {
    if (stopAt === "movedFirst" && moved === "bb.db") {
      await hold();
    }
  },
  afterStage: stopAt === "staged" ? hold : undefined,
});
