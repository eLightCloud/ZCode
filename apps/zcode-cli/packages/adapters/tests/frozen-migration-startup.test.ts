import { createHash } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SQLITE_MIGRATIONS } from "../src/storage/session-store/migrations.js";
import {
  runSqliteSessionMigrations,
  runSqliteSessionMigrationsAsync,
} from "../src/storage/session-store/migration-runner.js";

const SELECTION = "0020_provider_model_selection";
const REASONING = "0022_backfilled_session_reasoning";
const APPLIED_AT = 1_000;
const databases: DatabaseSync[] = [];
const checksum = (sql: string) => createHash("sha256").update(sql.trim()).digest("hex");
const legacy = { providerID: "builtin:bigmodel-coding-plan", modelID: "glm-5.3", variant: "high" };

function createFixture() {
  const db = new DatabaseSync(":memory:");
  databases.push(db);
  db.exec(
    "PRAGMA foreign_keys=ON; CREATE TABLE schema_migration(id TEXT PRIMARY KEY, checksum TEXT NOT NULL, app_version TEXT, time_applied INTEGER NOT NULL)",
  );
  applyFrozen(db, SELECTION);
  return db;
}
function applyFrozen(db: DatabaseSync, before = "9999") {
  for (const migration of SQLITE_MIGRATIONS.filter((m) => m.id < before)) {
    if (db.prepare("SELECT 1 FROM schema_migration WHERE id=?").get(migration.id)) continue;
    db.exec(migration.sql);
    db.prepare("INSERT INTO schema_migration VALUES(?,?,?,?)").run(
      migration.id,
      checksum(migration.sql),
      migration.appVersion,
      APPLIED_AT,
    );
  }
}
function seedSession(db: DatabaseSync, id: string) {
  db.prepare(
    "INSERT INTO session(id,project_id,slug,directory,title,version,time_created,time_updated) VALUES(?,?,?,?,?,?,?,?)",
  ).run(id, "project", id, "/fixture", "历史正文", "old", 1, 2);
}
function message(db: DatabaseSync, session: string, id: string, data: unknown, sequence = 1) {
  db.prepare(
    "INSERT INTO message(id,session_id,time_created,time_updated,data,sequence) VALUES(?,?,?,?,?,?)",
  ).run(id, session, 10, 12, JSON.stringify(data), sequence);
}
function entry(db: DatabaseSync, session: string, data: unknown) {
  db.prepare(
    "INSERT INTO session_entry(id,session_id,type,time_created,time_updated,data) VALUES(?,?,?,?,?,?)",
  ).run(
    `${session}:runtime-model-selection`,
    session,
    "runtime/model_selection",
    1,
    2,
    JSON.stringify(data),
  );
}
function snapshot(db: DatabaseSync) {
  return Object.fromEntries(
    ["session", "message", "part", "session_entry", "schema_migration"].map((table) => [
      table,
      db.prepare(`SELECT * FROM ${table} ORDER BY id`).all(),
    ]),
  );
}
function seedSelections(db: DatabaseSync) {
  const models = [
    undefined,
    null,
    {},
    legacy,
    { ...legacy, label: "标签", unknown: { body: "保留" } },
    { providerID: null },
    { providerID: 3, modelID: "x" },
    { providerID: " p ", modelID: " m ", variant: " " },
    { providerId: "new", modelId: "new" },
  ];
  for (const [i, model] of models.entries()) {
    const session = `session-${i}`;
    seedSession(db, session);
    message(db, session, `user-${i}`, { role: "user", model, unknown: ["正文", 1] });
    message(
      db,
      session,
      `assistant-${i}`,
      { role: "assistant", ...legacy, providerId: "existing", reasoningLevel: "low" },
      2,
    );
    for (const [j, toModel] of models.entries()) {
      const data = {
        type: "timeline",
        timelineType: "model_change",
        fromModel: model,
        toModel,
        fromModelSelection: { existing: true },
        unknown: { text: "正文", file: "attachment://ref" },
      };
      db.prepare(
        "INSERT INTO part(id,message_id,session_id,time_created,time_updated,data) VALUES(?,?,?,?,?,?)",
      ).run(`part-${i}-${j}`, `user-${i}`, session, 11, 13, JSON.stringify(data));
    }
    for (const [j, type] of ["subtask", "text", "tool"].entries()) {
      db.prepare(
        "INSERT INTO part(id,message_id,session_id,time_created,time_updated,data) VALUES(?,?,?,?,?,?)",
      ).run(
        `sub-${i}-${j}`,
        `user-${i}`,
        session,
        11,
        13,
        JSON.stringify({ type, model, text: "不可删除", modelSelection: null }),
      );
    }
  }
  seedSession(db, "explicit-null");
  message(db, "explicit-null", "null-old", { role: "user", model: legacy });
  // sequence/time_created 相同：必须按 rowid 选最后明确来源，不越过 null。
  message(db, "explicit-null", "null-new", { role: "user", modelSelection: null });
  seedSession(db, "entry");
  entry(db, "entry", { providerId: "custom", modelId: "x", thoughtLevel: "max", unknown: true });
  seedSession(db, "bad");
  message(db, "bad", "bad-json", {});
  db.exec("UPDATE message SET data='{' WHERE id='bad-json'");
  db.prepare(
    "INSERT INTO part(id,message_id,session_id,time_created,time_updated,data) VALUES(?,?,?,?,?,?)",
  ).run("bad-part", "bad-json", "bad", 1, 2, "{");
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const db of databases.splice(0)) db.close();
});

describe("Todo144：启动 runner 保持冻结迁移合同", () => {
  it.each(["sync", "async"])(
    "%s 启动执行原迁移：所有行、JSON、旧字段、时间与账本一致",
    async (mode) => {
      vi.spyOn(Date, "now").mockReturnValue(APPLIED_AT);
      const oldDb = createFixture();
      const nextDb = createFixture();
      for (const db of [oldDb, nextDb]) seedSelections(db);
      applyFrozen(oldDb);
      if (mode === "async") await runSqliteSessionMigrationsAsync(nextDb, ":memory:");
      else await runSqliteSessionMigrations(nextDb, ":memory:");
      expect(snapshot(nextDb)).toEqual(snapshot(oldDb));
      expect(nextDb.prepare("SELECT count(*) AS n FROM part").get()?.n).toBe(109);
    },
  );

  it("已迁移的原账本可反复读取；用户清空新选择后不重迁", async () => {
    const db = createFixture();
    seedSelections(db);
    applyFrozen(db);
    // 清空选择是当前原生 writer 的用户操作；旧连接只允许读取升级后的库。
    db.function("zcode_portable_context_version", { deterministic: true }, () => 4);
    db.exec("UPDATE session_entry SET data=json_set(data,'$.modelSelection',NULL)");
    const before = snapshot(db);
    await runSqliteSessionMigrations(db, ":memory:");
    applyFrozen(db);
    expect(snapshot(db)).toEqual(before);
  });

  it("0029 保留旧连接只读，六表写入必须声明 v4 能力", () => {
    const db = createFixture();
    seedSelections(db);
    applyFrozen(db);
    const before = snapshot(db);
    expect(db.prepare("SELECT count(*) AS n FROM session").get()?.n).toBeGreaterThan(0);
    expect(
      db
        .prepare(
          "SELECT count(*) AS n FROM sqlite_master WHERE type='trigger' AND name LIKE 'portable_context_%'",
        )
        .get()?.n,
    ).toBe(18);
    for (const table of ["session", "message", "part", "session_input", "session_entry", "todo"]) {
      const column = String(db.prepare(`PRAGMA table_info(${table})`).get()!.name);
      for (const sql of [
        `INSERT INTO ${table} DEFAULT VALUES`,
        `UPDATE ${table} SET ${column}=${column}`,
        `DELETE FROM ${table}`,
      ])
        expect(() => db.exec(sql)).toThrow(/zcode_portable_context_version/);
    }
    db.function("zcode_portable_context_version", { deterministic: true }, () => 3);
    expect(() => db.exec("UPDATE session SET title='must-not-write'")).toThrow(
      /portable context writer required/,
    );
    expect(snapshot(db)).toEqual(before);
    db.function("zcode_portable_context_version", { deterministic: true }, () => 4);
    expect(() => db.exec("UPDATE session SET title=title")).not.toThrow();
    expect(snapshot(db)).toEqual(before);
  });

  it("checksum 不符仍失败并回滚，不篡改账本", async () => {
    const db = createFixture();
    applyFrozen(db);
    db.prepare("UPDATE schema_migration SET checksum='changed' WHERE id=?").run(SELECTION);
    const before = snapshot(db);
    await expect(runSqliteSessionMigrations(db, ":memory:")).rejects.toThrow(/checksum mismatch/);
    expect(snapshot(db)).toEqual(before);
  });

  it("原 SQL 遇到 trigger 拒绝写入时整笔回滚，重试可恢复", async () => {
    const db = createFixture();
    seedSelections(db);
    db.exec(
      "CREATE TRIGGER reject_part BEFORE UPDATE ON part BEGIN SELECT RAISE(ABORT,'fixture failure'); END",
    );
    const before = snapshot(db);
    await expect(runSqliteSessionMigrations(db, ":memory:")).rejects.toThrow(/migration/);
    expect(snapshot(db)).toEqual(before);
    expect(db.isTransaction).toBe(false);
    db.exec("DROP TRIGGER reject_part");
    await runSqliteSessionMigrations(db, ":memory:");
    expect(db.prepare("SELECT 1 FROM schema_migration WHERE id=?").get(REASONING)).toBeDefined();
  });
});

it("开发分支 continuation 旧编号保留原记录与待恢复操作，新编号只接续记账", async () => {
  const db = createFixture();
  applyFrozen(db);
  db.exec(`UPDATE schema_migration SET id='0023_session_continuation' WHERE id='0028_session_continuation';
    INSERT INTO session_continuation(session_id,operation,state,generation,staged_json)
    VALUES('synthetic-session','exact-operation','staged',7,'{"preserved":true}');`);
  const old = db
    .prepare("SELECT * FROM schema_migration WHERE id='0023_session_continuation'")
    .get();
  const pending = db.prepare("SELECT * FROM session_continuation").all();
  expect((await runSqliteSessionMigrations(db, ":memory:")).applied).toEqual([]);
  expect(
    db.prepare("SELECT * FROM schema_migration WHERE id='0023_session_continuation'").get(),
  ).toEqual(old);
  expect(
    db.prepare("SELECT * FROM schema_migration WHERE id='0028_session_continuation'").get(),
  ).toEqual({ ...old, id: "0028_session_continuation" });
  expect(db.prepare("SELECT * FROM session_continuation").all()).toEqual(pending);
  db.exec("UPDATE schema_migration SET checksum='corrupt' WHERE id='0023_session_continuation'");
  const ledger = db.prepare("SELECT * FROM schema_migration ORDER BY id").all();
  await expect(runSqliteSessionMigrations(db, ":memory:")).rejects.toMatchObject({
    kind: "checksum_mismatch",
    migrationId: "0023_session_continuation",
  });
  expect(db.prepare("SELECT * FROM schema_migration ORDER BY id").all()).toEqual(ledger);
  expect(db.prepare("SELECT * FROM session_continuation").all()).toEqual(pending);
});

it("升级已装有原 0025/0026 的工作区，只执行缺失的官方迁移，保留会话与交接回执", async () => {
  const db = createFixture();
  applyFrozen(db, "0025");
  seedSession(db, "legacy");
  for (const migration of SQLITE_MIGRATIONS.filter((item) => item.id >= "0028")) {
    db.exec(migration.sql);
    db.prepare("INSERT INTO schema_migration VALUES(?,?,?,?)").run(
      migration.previousIds!.at(-1)!,
      checksum(migration.sql),
      migration.appVersion,
      APPLIED_AT,
    );
  }
  db.exec(
    "INSERT INTO session_continuation(session_id,operation,state,generation) VALUES('legacy','handoff','staged',7)",
  );
  const ledger = db.prepare("SELECT * FROM schema_migration ORDER BY id").all();
  const pending = db.prepare("SELECT * FROM session_continuation").all();
  expect((await runSqliteSessionMigrations(db, ":memory:")).applied).toEqual([
    "0025_session_permanent_deletion",
    "0026_dwf_run_parent_session_index",
    "0027_session_owner_project_path",
  ]);
  const rows = db.prepare("SELECT * FROM schema_migration ORDER BY id").all();
  expect(rows).toEqual(expect.arrayContaining(ledger));
  expect(db.prepare("SELECT * FROM session_continuation").all()).toEqual(pending);
  expect(
    db.prepare("SELECT title, owner_project_path FROM session WHERE id='legacy'").get(),
  ).toEqual({
    title: "历史正文",
    owner_project_path: null,
  });
  expect((await runSqliteSessionMigrations(db, ":memory:")).applied).toEqual([]);
  expect(() => db.exec("UPDATE session SET title=title")).toThrow(/zcode_portable_context_version/);
  db.exec("UPDATE schema_migration SET checksum='corrupt' WHERE id='0026_portable_context_writer'");
  await expect(runSqliteSessionMigrations(db, ":memory:")).rejects.toMatchObject({
    kind: "checksum_mismatch",
    migrationId: "0026_portable_context_writer",
  });
  expect(db.prepare("SELECT * FROM session_continuation").all()).toEqual(pending);
});
