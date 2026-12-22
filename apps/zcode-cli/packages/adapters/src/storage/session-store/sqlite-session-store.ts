import { randomUUID } from "node:crypto";
import type {
  SessionId,
  SessionDeletionInspectOptions,
  ForkFromSourceInput,
  ForkCommitBundle,
  MessageCommitBundle,
  MessageWithParts,
  SessionInfo,
  SessionRevert,
  SessionGoal,
} from "@zcode/contracts";
import * as sessionRepository from "./repositories/sessions.js";
import * as messageRepository from "./repositories/messages.js";
import * as sessionInputRepository from "./repositories/session-inputs.js";
import * as sessionEntryRepository from "./repositories/session-entries.js";
import { assertForkBundleChildLocal, forkChildSessionId } from "./fork-bundle-validation.js";
import { clearSessionTarget, cloneSessionTargetForFork } from "../session-target.js";
import type { MigrationResult } from "@zcode/shared/sqlite-migrations";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { SqliteSessionStoreApi } from "./sqlite-session-api.js";
import * as implementation0 from "./sqlite-session-checkpoints.js";
import * as implementation10 from "./sqlite-session-diagnostics.js";
import * as continuation from "./sqlite-session-continuation.js";
import * as implementation1 from "./sqlite-session-forks.js";
import * as implementation5 from "./sqlite-session-inputs.js";
import * as implementation4 from "./sqlite-session-messages.js";
import * as implementation3 from "./sqlite-session-metadata.js";
import * as implementation8 from "./sqlite-session-permissions.js";
import * as implementation2 from "./sqlite-session-shared-context.js";
import * as implementation6 from "./sqlite-session-targets.js";
import * as implementation7 from "./sqlite-session-usage.js";
import * as implementation9 from "./sqlite-session-workflows.js";
import { DatabaseSync } from "node:sqlite";
import type { InputHistoryStorePort } from "@zcode/contracts";
import type { LocalSettingStorePort } from "@zcode/contracts";
import type { ScriptWorkflowStorePort } from "@zcode/contracts";
import type { SessionStorePort } from "@zcode/contracts";
import type { UsageStorePort } from "@zcode/contracts";
import type { JournalStorePort } from "@zcode/dynamic-workflow";
import { SqliteSessionMigrationError } from "./errors.js";
import { DEFAULT_SQLITE_STARTUP_LOCK_TIMEOUT_MS } from "./migration-runner.js";
import { runSqliteSessionMigrationsAsync } from "./migration-runner.js";
import type { AsyncSqliteMigrationOptions } from "./migration-runner.js";
import type { ForkCommitFaultStage } from "./options.js";
import type { SqliteSessionStoreOptions } from "./options.js";
import { getDefaultSessionDbPath } from "./paths.js";
import { maybeThrowStorageFsFault } from "../fs-fault-injection.js";

// 端口留在领域包 @zcode/dynamic-workflow，这里只做类型引用：adapters 运行时不依赖它。

export { getDefaultSessionDbPath };

export class SqliteSessionStore
  implements
    SessionStorePort,
    InputHistoryStorePort,
    LocalSettingStorePort,
    ScriptWorkflowStorePort,
    UsageStorePort
{
  // 类型声明无实例字段；实现由下方唯一安装器登记在同一 owner 原型。
  declare exportTextCheckpoint: SqliteSessionStoreApi["exportTextCheckpoint"];
  declare controlContinuation: SqliteSessionStoreApi["controlContinuation"];
  declare importTextCheckpoint: SqliteSessionStoreApi["importTextCheckpoint"];
  declare createForkedSessionWithMetadata: SqliteSessionStoreApi["createForkedSessionWithMetadata"];
  declare commitSharedContextImportBundle: SqliteSessionStoreApi["commitSharedContextImportBundle"];
  declare transitionSharedContextImport: SqliteSessionStoreApi["transitionSharedContextImport"];
  declare createSession: SqliteSessionStoreApi["createSession"];
  declare softDeleteSession: SqliteSessionStoreApi["softDeleteSession"];
  declare updateSession: SqliteSessionStoreApi["updateSession"];
  declare getSession: SqliteSessionStoreApi["getSession"];
  declare listSessions: SqliteSessionStoreApi["listSessions"];
  declare claimLegacySessionWorkspace: SqliteSessionStoreApi["claimLegacySessionWorkspace"];
  declare repairLegacyRemoteSessionWorkspace: SqliteSessionStoreApi["repairLegacyRemoteSessionWorkspace"];
  declare repairRemoteSessionPaths: SqliteSessionStoreApi["repairRemoteSessionPaths"];
  declare setRevert: SqliteSessionStoreApi["setRevert"];
  declare clearRevert: SqliteSessionStoreApi["clearRevert"];
  declare saveMessage: SqliteSessionStoreApi["saveMessage"];
  declare removeMessage: SqliteSessionStoreApi["removeMessage"];
  declare savePart: SqliteSessionStoreApi["savePart"];
  declare removePart: SqliteSessionStoreApi["removePart"];
  declare messageWithParts: SqliteSessionStoreApi["messageWithParts"];
  declare messages: SqliteSessionStoreApi["messages"];
  declare saveSessionEntry: SqliteSessionStoreApi["saveSessionEntry"];
  declare sessionEntries: SqliteSessionStoreApi["sessionEntries"];
  declare saveSessionInput: SqliteSessionStoreApi["saveSessionInput"];
  declare updateSessionInputs: SqliteSessionStoreApi["updateSessionInputs"];
  declare promoteSessionInput: SqliteSessionStoreApi["promoteSessionInput"];
  declare markSessionInputPromoted: SqliteSessionStoreApi["markSessionInputPromoted"];
  declare settleSessionInput: SqliteSessionStoreApi["settleSessionInput"];
  declare listSessionInputs: SqliteSessionStoreApi["listSessionInputs"];
  declare getSessionInputById: SqliteSessionStoreApi["getSessionInputById"];
  declare recordInputHistory: SqliteSessionStoreApi["recordInputHistory"];
  declare recallPreviousInputHistory: SqliteSessionStoreApi["recallPreviousInputHistory"];
  declare readTodos: SqliteSessionStoreApi["readTodos"];
  declare updateTodos: SqliteSessionStoreApi["updateTodos"];
  declare readTarget: SqliteSessionStoreApi["readTarget"];
  declare setTarget: SqliteSessionStoreApi["setTarget"];
  declare cloneTargetForFork: SqliteSessionStoreApi["cloneTargetForFork"];
  declare createTarget: SqliteSessionStoreApi["createTarget"];
  declare updateTargetStatus: SqliteSessionStoreApi["updateTargetStatus"];
  declare startTargetRun: SqliteSessionStoreApi["startTargetRun"];
  declare heartbeatTargetRun: SqliteSessionStoreApi["heartbeatTargetRun"];
  declare finishTargetRun: SqliteSessionStoreApi["finishTargetRun"];
  declare recoverInterruptedTargetRun: SqliteSessionStoreApi["recoverInterruptedTargetRun"];
  declare accountTargetUsage: SqliteSessionStoreApi["accountTargetUsage"];
  declare updateTargetSummaryTitle: SqliteSessionStoreApi["updateTargetSummaryTitle"];
  declare clearTarget: SqliteSessionStoreApi["clearTarget"];
  declare recordModelUsage: SqliteSessionStoreApi["recordModelUsage"];
  declare upsertTurnUsage: SqliteSessionStoreApi["upsertTurnUsage"];
  declare upsertToolUsage: SqliteSessionStoreApi["upsertToolUsage"];
  declare queryAppUsage: SqliteSessionStoreApi["queryAppUsage"];
  declare queryTaskUsage: SqliteSessionStoreApi["queryTaskUsage"];
  declare commitPermissionFullAccess: SqliteSessionStoreApi["commitPermissionFullAccess"];
  declare getProjectPermission: SqliteSessionStoreApi["getProjectPermission"];
  declare saveProjectPermission: SqliteSessionStoreApi["saveProjectPermission"];
  declare getProjectPermissionMode: SqliteSessionStoreApi["getProjectPermissionMode"];
  declare saveProjectPermissionMode: SqliteSessionStoreApi["saveProjectPermissionMode"];
  declare upsertScriptWorkflowDefinition: SqliteSessionStoreApi["upsertScriptWorkflowDefinition"];
  declare createScriptWorkflowRun: SqliteSessionStoreApi["createScriptWorkflowRun"];
  declare updateScriptWorkflowRun: SqliteSessionStoreApi["updateScriptWorkflowRun"];
  declare getScriptWorkflowRun: SqliteSessionStoreApi["getScriptWorkflowRun"];
  declare listScriptWorkflowRuns: SqliteSessionStoreApi["listScriptWorkflowRuns"];
  declare createScriptWorkflowActivity: SqliteSessionStoreApi["createScriptWorkflowActivity"];
  declare updateScriptWorkflowActivity: SqliteSessionStoreApi["updateScriptWorkflowActivity"];
  declare findCachedScriptWorkflowActivity: SqliteSessionStoreApi["findCachedScriptWorkflowActivity"];
  declare listScriptWorkflowActivities: SqliteSessionStoreApi["listScriptWorkflowActivities"];
  declare appendScriptWorkflowEvent: SqliteSessionStoreApi["appendScriptWorkflowEvent"];
  declare listScriptWorkflowEvents: SqliteSessionStoreApi["listScriptWorkflowEvents"];
  declare createSessionTaskLink: SqliteSessionStoreApi["createSessionTaskLink"];
  declare workflowJournalStore: SqliteSessionStoreApi["workflowJournalStore"];
  declare debugMigrationIds: SqliteSessionStoreApi["debugMigrationIds"];
  declare debugCounts: SqliteSessionStoreApi["debugCounts"];

  private readonly db: DatabaseSync;
  private readonly dbPath: string;
  private readonly forkCommitFaultAt?: ForkCommitFaultStage;
  private readonly checkpointLogger?: SqliteSessionStoreOptions["logger"];
  private dwfJournalStore?: JournalStorePort;

  private constructor(
    db: DatabaseSync,
    dbPath: string,
    options: SqliteSessionStoreOptions,
    readonly migrationResult: MigrationResult,
  ) {
    this.db = db;
    this.dbPath = dbPath;
    this.forkCommitFaultAt = options.forkCommitFaultAt;
    this.checkpointLogger = options.logger;
  }

  static async open(
    options: SqliteSessionStoreOptions = {},
    migrationOptions?: AsyncSqliteMigrationOptions,
  ): Promise<SqliteSessionStore> {
    const dbPath = options.dbPath ?? getDefaultSessionDbPath();
    const startupLockTimeoutMs =
      options.startupLockTimeoutMs ?? DEFAULT_SQLITE_STARTUP_LOCK_TIMEOUT_MS;
    let db: DatabaseSync;
    try {
      if (dbPath !== ":memory:") {
        maybeThrowStorageFsFault({ operation: "mkdir", path: dirname(dbPath) });
        await mkdir(dirname(dbPath), { recursive: true });
      }
      maybeThrowStorageFsFault({ operation: "sqliteOpen", path: dbPath });
      db = new DatabaseSync(dbPath, { timeout: startupLockTimeoutMs });
    } catch (error) {
      throw new SqliteSessionMigrationError(`Failed to open SQLite session database at ${dbPath}`, {
        cause: error,
        dbPath,
        kind: "open_failed",
      });
    }
    try {
      db.function("zcode_portable_context_version", { deterministic: true }, () => 4);
      const migration = await runSqliteSessionMigrationsAsync(
        db,
        dbPath,
        migrationOptions ?? { lockWaitTimeoutMs: startupLockTimeoutMs },
      );
      return new SqliteSessionStore(db, dbPath, options, migration);
    } catch (error) {
      try {
        db.close();
      } catch {
        /* 关闭失败不能覆盖迁移错误。 */
      }
      throw error;
    }
  }

  static async openStartup(
    options: SqliteSessionStoreOptions = {},
    migrationOptions: AsyncSqliteMigrationOptions = {},
  ) {
    return SqliteSessionStore.open(options, migrationOptions);
  }

  private readonly runtimeOwnerId = `${process.pid}:${randomUUID()}`;

  async assertSessionNotDeleting(id: SessionId): Promise<void> {
    if (this.db.prepare("select 1 from session_purge where session_id=?").get(id))
      throw new Error("session-data.deleting");
  }
  async registerSessionRuntime(id: SessionId): Promise<void> {
    this.db
      .prepare(
        "insert or ignore into session_runtime_presence(session_id,owner_id,process_id) values(?,?,?)",
      )
      .run(id, this.runtimeOwnerId, process.pid);
  }
  async unregisterSessionRuntime(id: SessionId): Promise<void> {
    this.db
      .prepare("delete from session_runtime_presence where session_id=? and owner_id=?")
      .run(id, this.runtimeOwnerId);
  }
  async inspectSessionDeletion(id: SessionId, options?: SessionDeletionInspectOptions) {
    return sessionRepository.inspectSessionDeletion(this.db, id, this.runtimeOwnerId, options);
  }
  async inspectSessionDeletions(
    targets: ReadonlyArray<{ sessionId: SessionId } & SessionDeletionInspectOptions>,
  ) {
    return sessionRepository.inspectSessionDeletions(
      this.db,
      targets.map(({ sessionId, scanArtifactReferences }) => ({
        root: sessionId,
        scanArtifactReferences,
      })),
      this.runtimeOwnerId,
    );
  }
  async beginSessionDeletion(
    id: SessionId,
    revision: string,
    operationId: string,
    retained: Array<{ sessionId: SessionId; artifactId: string }>,
    options?: SessionDeletionInspectOptions,
  ): Promise<void> {
    sessionRepository.beginSessionDeletion(
      this.db,
      id,
      this.runtimeOwnerId,
      revision,
      operationId,
      retained,
      options,
    );
  }
  async completeSessionDeletion(id: SessionId): Promise<void> {
    sessionRepository.completeSessionDeletion(this.db, id);
  }

  getDatabasePath(): string {
    return this.dbPath;
  }

  close(): void {
    this.db
      .prepare("delete from session_runtime_presence where owner_id=?")
      .run(this.runtimeOwnerId);
    this.db.close();
  }

  private throwBeforeWrite(): void {
    maybeThrowStorageFsFault({ operation: "sqliteRun", path: this.dbPath });
  }

  private maybeThrowForkCommitFault(stage: ForkCommitFaultStage): void {
    if (this.forkCommitFaultAt === stage) {
      throw new Error(`injected fork commit fault: ${stage}`);
    }
  }

  async commitForkFromSource(input: ForkFromSourceInput): Promise<SessionInfo> {
    this.throwBeforeWrite();
    this.db.exec("begin immediate");
    try {
      const session = sessionRepository.getSession(this.db, input.sessionID);
      if (!session) throw new Error(`Session not found: ${input.sessionID}`);
      const source = messageRepository.forkSourceMetadata(this.db, input.sessionID);
      // 保留比较基准，不能让规划器修改输入后把变更误判成“未改动”。正文不进入此快照。
      const bundle = input.build({ session, messages: structuredClone(source) });
      if (bundle && typeof (bundle as unknown as { then?: unknown }).then === "function") {
        throw new Error("Fork source builder must be synchronous");
      }
      if (bundle.child.parentID !== input.sessionID) throw new Error("Fork source parent mismatch");
      const child = this.writeForkBundle(bundle, source);
      this.db.exec("commit");
      return child;
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }
  }

  async commitForkBundle(bundle: ForkCommitBundle): Promise<SessionInfo> {
    // DatabaseSync 事务属于整个连接：BEGIN 到提交/回滚之间不能 await，
    // 否则其他会话的成功写入会被 fork 回滚误删，重启后无法再打开。
    this.throwBeforeWrite();
    this.db.exec("begin immediate");
    try {
      const child = this.writeForkBundle(bundle);
      this.db.exec("commit");
      return child;
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }
  }

  private writeForkBundle(bundle: ForkCommitBundle, source?: MessageWithParts[]): SessionInfo {
    const { child, commandFact, initialInput } = bundle;
    if (
      !child.parentID ||
      String(child.parentID) !== commandFact.parentSessionId ||
      (initialInput && String(initialInput.sessionID) !== String(child.id)) ||
      commandFact.ack.commandId !== commandFact.sourceCommandId
    ) {
      throw new Error("Fork commit bundle identity is invalid");
    }
    const entryId = `v4_command_fact:child:${commandFact.parentSessionId}:${commandFact.sourceCommandId}`;
    const existing = sessionEntryRepository
      .sessionEntries(this.db, {
        sessionID: child.parentID,
        type: "v4/command_fact",
      })
      .find((entry) => entry.id === entryId);
    if (existing) {
      const existingChildId = forkChildSessionId(existing);
      const existingChild = existingChildId
        ? sessionRepository.getSession(this.db, existingChildId)
        : null;
      if (!existingChild) throw new Error(`Fork bundle command fact is corrupt: ${entryId}`);
      return existingChild;
    }

    assertForkBundleChildLocal(bundle);
    const persistedChild = sessionRepository.createSession(this.db, child);
    this.maybeThrowForkCommitFault("afterChild");
    if (source) {
      messageRepository.copyForkMessages(this.db, bundle, source);
    } else {
      for (const message of bundle.messages) {
        const messageSource = bundle.copySources?.messages[message.info.id];
        messageRepository.saveMessage(
          this.db,
          message.info,
          messageSource ? { sessionID: child.parentID, id: messageSource } : undefined,
        );
        for (const part of message.parts) {
          const partSource = bundle.copySources?.parts[part.id];
          messageRepository.savePart(
            this.db,
            part,
            partSource ? { sessionID: child.parentID, id: partSource } : undefined,
          );
        }
      }
    }
    this.maybeThrowForkCommitFault("afterMessages");
    if (bundle.goal) {
      cloneSessionTargetForFork(this.db, {
        source: bundle.goal.source,
        sessionID: child.id,
        status: bundle.goal.status,
      });
    }
    this.maybeThrowForkCommitFault("afterGoal");
    for (const entry of bundle.entries) {
      sessionEntryRepository.saveSessionEntry(this.db, entry);
    }
    this.maybeThrowForkCommitFault("afterEntries");
    if (initialInput) {
      sessionInputRepository.saveSessionInput(this.db, initialInput);
    }
    this.maybeThrowForkCommitFault("afterInput");
    const now = Date.now();
    sessionEntryRepository.saveSessionEntry(this.db, {
      id: entryId,
      sessionID: child.parentID,
      type: "v4/command_fact",
      time: { created: now, updated: now },
      data: {
        source: "child",
        ack: commandFact.ack,
        metadata: commandFact.metadata,
      },
    });
    this.maybeThrowForkCommitFault("afterCommandFact");
    this.maybeThrowForkCommitFault("beforeCommit");
    return persistedChild;
  }

  async commitMessageBundle(bundle: MessageCommitBundle): Promise<void> {
    this.throwBeforeWrite();
    const sessionID = String(bundle.sessionID);
    for (const message of bundle.messages) {
      if (
        String(message.info.sessionID) !== sessionID ||
        message.parts.some(
          (part) =>
            String(part.sessionID) !== sessionID ||
            String(part.messageID) !== String(message.info.id),
        )
      ) {
        throw new Error("Message bundle record does not belong to the bundle session");
      }
    }
    this.db.exec("begin immediate");
    try {
      for (const message of bundle.messages) {
        messageRepository.saveMessage(this.db, message.info);
        for (const part of message.parts) {
          messageRepository.savePart(this.db, part);
        }
      }
      this.db.exec("commit");
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }
  }

  async listOwnedSessionTrees(sessionIDs: SessionId[]): Promise<Map<SessionId, SessionId[]>> {
    return sessionRepository.listOwnedSessionTrees(this.db, sessionIDs);
  }

  async listArtifactReferrers(sessionIDs: SessionId[]): Promise<Map<SessionId, SessionId[]>> {
    return sessionRepository.listArtifactReferrers(this.db, sessionIDs);
  }

  async purgeSessions(sessionIDs: SessionId[]): Promise<void> {
    this.throwBeforeWrite();
    sessionRepository.purgeSessions(this.db, sessionIDs);
  }

  async commitConversationRewind(input: {
    sessionID: SessionId;
    revert: SessionRevert;
    restoreGoal: SessionGoal | null;
  }): Promise<SessionGoal | null> {
    this.throwBeforeWrite();
    this.db.exec("begin immediate");
    try {
      sessionRepository.updateSession(this.db, { id: input.sessionID, revert: input.revert });
      const source = input.restoreGoal;
      if (source && source.sessionID !== input.sessionID)
        throw new Error("Goal snapshot belongs to another session");
      const target = source
        ? cloneSessionTargetForFork(this.db, {
            sessionID: input.sessionID,
            source,
            status: source.status === "active" ? "paused" : source.status,
          })
        : null;
      if (!source) clearSessionTarget(this.db, { sessionID: input.sessionID });
      this.db.exec("commit");
      return target;
    } catch (error) {
      this.db.exec("rollback");
      throw error;
    }
  }

  /**
   * dynamic-workflow 执行引擎的 durable journal（dwf_* 表）。端口是同步的，所以这里返回
   * 端口对象本身而不是逐方法转发——引擎持有它、按自己的节奏读写。
   */
}

// 与 owner 共享原型和 this；保持方法不可枚举，clone/继承沿原路径工作。
for (const methods of [
  implementation0,
  implementation1,
  implementation2,
  implementation3,
  implementation4,
  implementation5,
  implementation6,
  implementation7,
  implementation8,
  implementation9,
  implementation10,
  continuation,
]) {
  for (const [name, value] of Object.entries(methods)) {
    Object.defineProperty(SqliteSessionStore.prototype, name, {
      value,
      writable: true,
      configurable: true,
    });
  }
}

export function createSqliteSessionStore(
  options: SqliteSessionStoreOptions = {},
): Promise<SqliteSessionStore> {
  return SqliteSessionStore.open(options);
}

export function openStartupSqliteSessionStore(
  options: SqliteSessionStoreOptions = {},
): Promise<SqliteSessionStore> {
  return SqliteSessionStore.open(options);
}
