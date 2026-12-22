import type { SqliteMigration } from "./migration-contract.js";
import { migrations as execution } from "./migration-execution.js";
import { migrations as inputs } from "./migration-input-ledger.js";
import { migrations as journal } from "./migration-journal.js";
import { migrations as baseline } from "./migration-session-baseline.js";
import { migrations as usage } from "./migration-usage.js";
import { migrations as workflow } from "./migration-workflow-runtime.js";
import { SESSION_CONTINUATION_MIGRATION_SQL } from "./migrations/0023-session-continuation.js";
export type { SqliteMigration } from "./migration-contract.js";

// 历史迁移只分组存放；ID、执行顺序和 SQL 保持不变，不重跑已提交迁移。
export const SQLITE_MIGRATIONS: readonly SqliteMigration[] = [
  ...baseline,
  ...workflow,
  ...usage,
  ...execution,
  ...inputs,
  ...journal,
  {
    id: "0025_session_permanent_deletion",
    appVersion: "0.17.1",
    touchedTables: ["session_purge", "session_runtime_presence"],
    apply(db) {
      // 结构已存在但迁移未记账时，只补缺失对象，保留删除凭据和现有触发器。
      // 原 SQL 已发布且参与 checksum，守卫仅用于执行，避免已升级数据库校验失败。
      db.exec(this.sql.replaceAll(/create (table|index|trigger) /g, "create $1 if not exists "));
    },
    sql: `
      create table session_purge (
        session_id text primary key,
        root_id text not null,
        operation_id text not null,
        retained_artifacts text not null,
        workspace_path text not null,
        workspace_identity text,
        state text not null check(state in ('deleting', 'deleted'))
      );
      create index session_purge_root_idx on session_purge(root_id);
      create table session_runtime_presence (
        session_id text not null,
        owner_id text not null,
        process_id integer not null,
        primary key(session_id, owner_id)
      );
      create trigger session_purge_insert_guard before insert on session
      when exists(select 1 from session_purge where session_id=new.id)
      begin select raise(abort, 'session-data.deleting'); end;
      create trigger session_purge_child_guard before insert on session
      when exists(select 1 from session_purge where session_id=new.parent_id)
      begin select raise(abort, 'session-data.deleting'); end;
      create trigger session_purge_update_guard before update on session
      when exists(select 1 from session_purge where session_id=new.id or (new.parent_id is not old.parent_id and session_id=new.parent_id))
      begin select raise(abort, 'session-data.deleting'); end;
      ${["insert", "update"]
        .map(
          (action) => `
        create trigger session_purge_link_${action} before ${action} on session_task_link
        when ${action === "update" ? "(new.parent_session_id is not old.parent_session_id or new.child_session_id is not old.child_session_id) and new.parent_session_id is not null and" : ""} exists(select 1 from session_purge where session_id=new.parent_session_id or session_id=new.child_session_id)
        begin select raise(abort, 'session-data.deleting'); end;
      `,
        )
        .join("\n")}
      create trigger session_purge_runtime_guard before insert on session_runtime_presence
      when exists(select 1 from session_purge where session_id=new.session_id)
      begin select raise(abort, 'session-data.deleting'); end;
      ${[
        "message",
        "part",
        "session_input",
        "session_entry",
        "todo",
        "model_usage",
        "session_target",
        "turn_usage",
        "tool_usage",
        "input_history",
      ]
        .flatMap((table) =>
          ["insert", "update"].map(
            (action) => `
        create trigger session_purge_${table}_${action} before ${action} on ${table}
        when exists(select 1 from session_purge where session_id=new.session_id)
        begin select raise(abort, 'session-data.deleting'); end;
      `,
          ),
        )
        .join("\n")}
      ${["dwf_run", "workflow_run"]
        .flatMap((table) =>
          ["insert", "update"].map(
            (action) => `
        create trigger session_purge_owner_${table}_${action} before ${action} on ${table}
        when new.parent_session_id is not null and exists(select 1 from session_purge where session_id=new.parent_session_id)
        begin select raise(abort, 'session-data.deleting'); end;
      `,
          ),
        )
        .join("\n")}
      ${[
        ["dwf_run", "args_json"],
        ["dwf_run", "result_json"],
        ["dwf_run", "failure_json"],
        ["workflow_run", "args_json"],
        ["workflow_run", "stats_json"],
        ["workflow_run", "failure_json"],
        ["dwf_node", "input_json"],
        ["dwf_node", "result_json"],
        ["dwf_node", "error_json"],
        ["dwf_event", "payload_json"],
        ["dwf_actor", "persona_json"],
        ["workflow_activity", "prompt"],
        ["workflow_activity", "opts_json"],
        ["workflow_activity", "result_json"],
        ["workflow_activity", "error_json"],
        ["workflow_event", "payload_json"],
        ["part", "data"],
        ["message", "data"],
        ["session_entry", "data"],
        ["session_input", "payload"],
        ["session", "revert"],
        ["input_history", "attachments"],
      ]
        .flatMap(([table, column]) =>
          ["insert", "update"].map(
            (action) => `
        create trigger session_purge_reference_${table}_${column}_${action} before ${action}${action === "update" ? ` of ${column}` : ""} on ${table}
        when exists(select 1 from session_purge where state='deleting'
          and instr(new.${column}, 'zcode-artifact://' || session_id || '/')>0)
        begin select raise(abort, 'session-data.deleting'); end;
      `,
          ),
        )
        .join("\n")}
    `,
  },
  {
    id: "0026_dwf_run_parent_session_index",
    appVersion: "0.17.3",
    touchedTables: ["dwf_run"],
    // 完整活动历史按父会话查询；缺少索引会同步扫描其他会话的 run 和 actor。
    // 追加迁移而不修改已发布 SQL，保留现有数据及 checksum。
    sql: `create index if not exists dwf_run_parent_session_idx on dwf_run(parent_session_id);`,
  },
  {
    id: "0027_session_owner_project_path",
    appVersion: "0.17.3",
    touchedTables: ["session", "session_purge"],
    sql: `alter table session add column owner_project_path text;
          alter table session_purge add column owner_project_path text;`,
  },
  {
    appVersion: "0.16.9",
    id: "0028_session_continuation",
    previousIds: ["0023_session_continuation", "0025_session_continuation"],
    touchedTables: ["session_continuation", "session_continuation_receipt"],
    sql: SESSION_CONTINUATION_MIGRATION_SQL,
  },
  {
    appVersion: "0.17.0",
    id: "0029_portable_context_writer",
    previousIds: ["0026_portable_context_writer"],
    touchedTables: ["session", "message", "part", "session_input", "session_entry", "todo"],
    // 旧迁移器忽略未知 ID。升级后的完整上下文必须由支持 v4 的 writer 修改；
    // 旧连接缺少能力函数便明确拒写。只读仍可用，回退使用独立升级前快照。
    sql: `alter table session add column last_outcome_input_id text;
      alter table session add column last_outcome_at integer;
      ${["session", "message", "part", "session_input", "session_entry", "todo"]
        .flatMap((table) =>
          ["insert", "update", "delete"].map(
            (action) =>
              `create trigger portable_context_${table}_${action} before ${action} on ${table} begin select case when zcode_portable_context_version()<4 then raise(abort,'portable context writer required') end; end;`,
          ),
        )
        .join("\n")}`,
  },
];
