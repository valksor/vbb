import { describe, expect, it } from "vitest";
import { createConnection, migrate } from "../src/index.js";
import { applyPublicHistory, createForkHistory } from "./fixtures/fork-history.fork.js";

describe("plugin label migration after fork history", () => {
  it("applies a missing upstream migration behind the latest fork migration", () => {
    const db = createConnection(":memory:");
    try {
      migrate(db);
      db.$client.exec("ALTER TABLE plugins DROP COLUMN last_failure_label");
      db.$client.exec(
        "ALTER TABLE plugin_state_snapshots DROP COLUMN rollback_candidate_label",
      );
      db.$client
        .prepare("DELETE FROM __drizzle_migrations WHERE created_at = ?")
        .run(1794340346214);
      migrate(db);
      expect(db.$client.pragma("table_info(plugins)")).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "last_failure_label" }),
        ]),
      );
      expect(db.$client.pragma("table_info(plugin_state_snapshots)")).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: "rollback_candidate_label" }),
        ]),
      );
    } finally {
      db.$client.close();
    }
  });

  it("preserves existing upstream label values on a repeated migration", () => {
    const db = createConnection(":memory:");
    try {
      migrate(db);
      db.$client.exec(
        "INSERT INTO plugins (id, source, root_dir, version, installed_at, updated_at, last_failure_label) VALUES ('test-label', 'path', '/tmp/test-label', '1', 1, 1, 'version 2')",
      );
      migrate(db);
      expect(
        db.$client
          .prepare("SELECT last_failure_label FROM plugins WHERE id = ?")
          .get("test-label"),
      ).toEqual({ last_failure_label: "version 2" });
    } finally {
      db.$client.close();
    }
  });

  it("replays imported migrations after the old fork history", () => {
    const db = createConnection(":memory:");
    try {
      createForkHistory(db, 0, 0);
      applyPublicHistory(db, 0, 168);

      for (let attempt = 0; attempt < 2; attempt += 1) {
        migrate(db);
        expect(
          db.$client
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('thread_run_states', 'thread_turn_requests') ORDER BY name",
            )
            .all(),
        ).toEqual([
          { name: "thread_run_states" },
          { name: "thread_turn_requests" },
        ]);
        for (const timestamp of [
          1794642257433,
          1795025543077,
          1795043705022,
        ]) {
          expect(
            db.$client
              .prepare(
                "SELECT COUNT(*) AS count FROM __drizzle_migrations WHERE created_at = ?",
              )
              .get(timestamp),
          ).toEqual({ count: 1 });
        }
      }
    } finally {
      db.$client.close();
    }
  });
});
