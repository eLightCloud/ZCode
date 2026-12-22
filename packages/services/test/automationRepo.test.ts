import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AutomationRepo } from "../src/session/automationRepo.js";
import type { ZCodeAutomationCreateParams } from "@zcode/shared";
const NOW = 1_700_000_000_000;
const MINUTE = 60_000;

function makeParams(
  overrides: Partial<ZCodeAutomationCreateParams> = {},
): ZCodeAutomationCreateParams {
  return {
    title: "每日巡检",
    cronExpr: "0 9 * * *",
    prompt: "检查昨天的错误日志并汇总",
    workspacePath: "/tmp/ws",
    recurring: true,
    ...overrides,
  };
}

// 修复原因：此前测试用 setDataBaseDir(tempDir) 把全局 _dataBaseDir 重定向到临时目录，
// 但 vitest threads 池并发跑测试文件时，全局值会被其它文件的 setDataBaseDir 互相覆盖，
// 导致 repo 与裸 SQL 操作在并发窗口内写进真实库 ~/.zcode/v2（/tmp/ws 系列脏数据即因此产生）。
// 改为依赖注入：每个 describe 持有独立 tempDir，repo 通过构造参数接收 dbPath，
// 裸 SQL 用同一 dbPath，彻底脱离全局单例。
function buildTempDbPath(tempDir: string): string {
  return join(tempDir, "tasks-index.sqlite");
}

describe("AutomationRepo 调度状态机", () => {
  let tempDir: string | null = null;
  let dbPath: string;
  let repo: AutomationRepo;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "zcode-automation-repo-"));
    dbPath = buildTempDbPath(tempDir);
    repo = new AutomationRepo(dbPath);
  });

  afterEach(() => {
    repo.close();
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true });
      tempDir = null;
    }
  });

  it("升级旧库时用历史 run_count 初始化定时派发计数", async () => {
    const created = await repo.create(makeParams({ recurring: false, maxRuns: 3 }), {
      nextRunAt: NOW,
    });
    await repo.markDispatched(created.automationId, {
      dispatchedAt: NOW,
      nextRunAt: NOW + MINUTE,
    });
    await repo.markDispatched(created.automationId, {
      dispatchedAt: NOW + MINUTE,
      nextRunAt: NOW + 2 * MINUTE,
    });
    repo.close();

    const db = new DatabaseSync(dbPath);
    db.exec("ALTER TABLE automations DROP COLUMN scheduled_run_count");
    // 模拟真正的旧 schema：新 continuation 屏障表也必须移除，否则只有账本回退。
    db.exec(
      "DELETE FROM tasks_schema_migration; DROP TRIGGER task_purge_insert_guard; DROP TRIGGER task_purge_restore_guard; DROP TABLE task_purge; DROP TABLE conversation_workspace_purpose; DROP TABLE conversation_index_barriers; DROP TRIGGER conversation_index_actions_fenced",
    );
    db.close();

    repo = new AutomationRepo(dbPath);
    expect(await repo.getScheduledRunCount(created.automationId)).toBe(2);

    await repo.markDispatched(created.automationId, {
      dispatchedAt: NOW + 2 * MINUTE,
      nextRunAt: NOW + 3 * MINUTE,
    });
    await expect(repo.get(created.automationId)).resolves.toMatchObject({
      runCount: 3,
      lifecycleStatus: "completed",
      enabled: false,
    });
  });
});
