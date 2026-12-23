import {
  createMessageId,
  createPartId,
  SESSION_ENTRY_MODEL_SELECTION,
  selectActiveConversationBranch,
  textCheckpointSchema,
  type ProjectId,
  type SessionId,
} from "@zcode/contracts";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { checkpoint, events, logger } from "../checks/sync-fixture.mjs";
import { createSqliteSessionStore } from "../src/storage/session-store.js";

const roots: string[] = [];
afterEach(async () => {
  events.length = 0;
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it.each(["build", "guarded", "edit", "yolo", "auto"])(
  "syncs settled %s history without restoring source grants or local environment",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "checkpoint-permission-"));
    roots.push(root);
    const source = await createSqliteSessionStore({ dbPath: join(root, "source.sqlite"), logger });
    const targetPath = join(root, "target.sqlite");
    const target = await createSqliteSessionStore({ dbPath: targetPath });
    let targetClosed = false;
    const cp = checkpoint();
    const sessionID = cp.session.id as SessionId;
    try {
      await source.importTextCheckpoint({
        checkpoint: cp,
        target: { directory: root, projectID: "source" },
      });
      const messages = await source.messages({ sessionID });
      const user = messages[0]!;
      const intent = {
        sourceCommandId: "command",
        queueItemId: "queue_command",
        clientId: "client",
        kind: "sendText",
        text: "SYNTHETIC_PRIVATE_PROMPT",
        attachments: [],
        modelSelection: cp.modelSelection,
        mode: mode === "auto" ? "build" : mode,
        planEnabled: true,
        delivery: { requested: "startNow", admitted: "startNow" },
        order: { admissionSeq: 1 },
        steer: { state: "notRequested" },
        dispatch: { state: "drained" },
        admittedAt: 1,
      };
      await source.saveMessage({
        ...user.info,
        anchor: { sourceCommandId: "command" },
        metadata: { conversationInputIntent: intent },
      });
      await source.saveSessionInput({
        id: intent.queueItemId,
        sessionID,
        kind: "prompt",
        delivery: "startNow",
        payload: { text: intent.text, conversationInputIntent: intent },
      });
      await source.markSessionInputPromoted({
        id: intent.queueItemId,
        sessionID,
        promotedMessageID: user.info.id,
      });
      for (const type of [
        "runtime/bash_shell_selection",
        "runtime/permission_full_access",
        "runtime/workspace_checkpoint",
      ]) {
        await source.saveSessionEntry({
          id: type,
          sessionID,
          type,
          time: { created: 1, updated: 2 },
          data: { localOnly: "SYNTHETIC_PRIVATE_LOCAL_STATE" },
        });
      }
      await source.saveSessionEntry({
        id: "execution",
        sessionID,
        type: "runtime/execution_state",
        time: { created: 1, updated: 2 },
        data: { mode, planEnabled: true },
      });
      await source.savePart({
        id: "tool-read",
        sessionID,
        messageID: messages[1]!.info.id,
        type: "tool",
        tool: "read_file",
        callID: "read-call",
        metadata: {},
        state: {
          status: "completed",
          input: { file: "synthetic.txt" },
          output: "public result",
          title: "Read",
          metadata: {
            schemaVersion: 1,
            readFileState: { content: "SYNTHETIC_PRIVATE_LOCAL_STATE", path: "/source-only" },
          },
          time: { start: 1, end: 2 },
        },
      });
      const before = {
        session: await source.getSession(sessionID),
        messages: await source.messages({ sessionID }),
        entries: await source.sessionEntries({ sessionID }),
        inputs: await source.listSessionInputs({ sessionID }),
      };
      const exported = await source.exportTextCheckpoint({ sessionID });
      expect(exported.execution?.data).toEqual({
        mode: mode === "guarded" ? "guarded" : "build",
        planEnabled: true,
      });
      expect(exported.inputs[0]?.payload.conversationInputIntent).toEqual(intent);
      expect(exported.messages[0]?.info.metadata).toEqual({ conversationInputIntent: intent });
      expect(JSON.stringify(exported)).not.toContain("SYNTHETIC_PRIVATE_LOCAL_STATE");
      await target.importTextCheckpoint({
        checkpoint: exported,
        target: { directory: root, projectID: "target" },
      });
      expect(await target.exportTextCheckpoint({ sessionID })).toEqual(exported);
      expect((await target.getSession(sessionID))?.permission).toBeUndefined();
      expect(await target.sessionEntries({ sessionID })).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({ type: "runtime/permission_full_access" }),
        ]),
      );
      expect(await target.listSessionInputs({ sessionID, status: "admitted" })).toEqual([]);
      expect(exported.messages[1]?.parts).toContainEqual(
        expect.objectContaining({
          type: "tool",
          state: expect.objectContaining({
            output: "public result",
            metadata: { schemaVersion: 1 },
          }),
        }),
      );
      // 同 ID 的继续恢复也须清除目标原有放行，不能只验证空库首次导入。
      await target.saveSessionEntry({
        id: "target-grant",
        sessionID,
        type: "runtime/permission_full_access",
        time: { created: 1, updated: 2 },
        data: {},
      });
      await target.saveSessionEntry({
        id: "execution",
        sessionID,
        type: "runtime/execution_state",
        time: { created: 1, updated: 2 },
        data: { mode: "yolo", planEnabled: true },
      });
      const operation = randomUUID();
      const targetIdentity = { directory: root, projectID: "target" };
      await target.controlContinuation(
        { kind: "close", session: sessionID, operation },
        targetIdentity,
      );
      await target.controlContinuation(
        {
          kind: "stage",
          session: sessionID,
          operation,
          branchMode: "primary",
          management: { titleOverride: null, archived: false, deleted: false, pinned: false },
          dataBase64: Buffer.from(JSON.stringify(exported)).toString("base64"),
        },
        targetIdentity,
      );
      await target.controlContinuation(
        { kind: "apply", session: sessionID, operation },
        targetIdentity,
      );
      expect(
        await target.sessionEntries({ sessionID, type: "runtime/permission_full_access" }),
      ).toEqual([]);
      expect(await target.exportTextCheckpoint({ sessionID })).toEqual(exported);
      expect({
        session: await source.getSession(sessionID),
        messages: await source.messages({ sessionID }),
        entries: await source.sessionEntries({ sessionID }),
        inputs: await source.listSessionInputs({ sessionID }),
      }).toEqual(before);
      expect(events).toContainEqual(
        expect.objectContaining({
          event: "session.text_checkpoint",
          status: "completed",
          localOnlyEntryCount: 3,
        }),
      );
      expect(JSON.stringify(events)).not.toMatch(/SYNTHETIC_PRIVATE/);
      target.close();
      targetClosed = true;
      const reopened = await createSqliteSessionStore({ dbPath: targetPath });
      try {
        expect(await reopened.exportTextCheckpoint({ sessionID })).toEqual(exported);
        expect(
          (await reopened.sessionEntries({ sessionID, type: "runtime/execution_state" }))[0]?.data,
        ).toEqual(exported.execution?.data);
      } finally {
        reopened.close();
      }
    } finally {
      source.close();
      if (!targetClosed) target.close();
    }
  },
);

it("does not accept elevated checkpoint execution, arbitrary modes, or replayable inputs", () => {
  const cp = checkpoint();
  for (const mode of ["yolo", "edit", "auto", "unknown"]) {
    expect(
      textCheckpointSchema.safeParse({
        ...cp,
        version: 4,
        execution: {
          id: "execution",
          time: { created: 1, updated: 2 },
          data: { mode, planEnabled: false },
        },
      }).success,
    ).toBe(false);
  }
  expect(
    textCheckpointSchema.safeParse({
      ...cp,
      inputs: [
        {
          id: "pending",
          kind: "prompt",
          delivery: "startNow",
          payload: { text: "synthetic" },
          admittedSequence: 0,
          status: "admitted",
          time: { created: 1, updated: 2 },
        },
      ],
    }).success,
  ).toBe(false);
});

it.each(["entry", "execution", "tool-metadata"])(
  "still rejects unknown necessary %s state",
  async (kind) => {
    const root = await mkdtemp(join(tmpdir(), "checkpoint-unknown-"));
    roots.push(root);
    const store = await createSqliteSessionStore({ dbPath: join(root, "source.sqlite") });
    const cp = checkpoint();
    const sessionID = cp.session.id as SessionId;
    try {
      await store.importTextCheckpoint({
        checkpoint: cp,
        target: { directory: root, projectID: "source" },
      });
      if (kind === "tool-metadata") {
        await store.savePart({
          id: "tool-unknown",
          sessionID,
          messageID: cp.messages[1]!.info.id,
          type: "tool",
          tool: "read_file",
          callID: "call",
          metadata: { schemaVersion: 1, unknownNecessaryState: true },
          state: {
            status: "completed",
            input: {},
            output: "result",
            title: "Read",
            metadata: { schemaVersion: 1 },
            time: { start: 1, end: 2 },
          },
        });
      } else {
        await store.saveSessionEntry({
          id: "unknown",
          sessionID,
          type: kind === "entry" ? "future/required" : "runtime/execution_state",
          time: { created: 1, updated: 2 },
          data: { mode: "future", planEnabled: false },
        });
      }
      await expect(store.exportTextCheckpoint({ sessionID })).rejects.toMatchObject({
        code: "unsupported_state",
      });
    } finally {
      store.close();
    }
  },
);

async function saveAnnouncement(
  store: Awaited<ReturnType<typeof createSqliteSessionStore>>,
  sessionID: SessionId,
  kind: string,
  marker: string,
) {
  const messageID = createMessageId();
  const source = kind === "hook-context" ? "hook_context" : "date";
  const metadata = { source, visibility: "model-only", runtimeMessage: { source } };
  await store.saveMessage({
    id: messageID,
    sessionID,
    role: "user",
    agent: "zcode-agent",
    synthetic: true,
    visibility: "model-only",
    time: { created: 3 },
    metadata: {
      ...metadata,
      ...(kind === "permission-metadata" ? { permission: "unexpected" } : {}),
      ...(kind === "fake-fork"
        ? { forkOrigin: { sessionId: "not-a-parent", messageId: "not-an-origin" } }
        : {}),
    },
    anchor: kind === "input-anchor" ? { origin: "synthetic", sourceCommandId: "keep" } : undefined,
    semantics: {
      origin: "agent_runtime",
      kind: "system_reminder",
      source,
      uiVisibility: kind === "visible-message" ? "visible" : "hidden",
      providerVisibility: "visible",
      transcriptVisibility: "hidden",
    },
  });
  await store.savePart({
    type: "text",
    id: createPartId(),
    sessionID,
    messageID,
    synthetic: true,
    text: marker,
    metadata: kind === "conflicting-source" ? { ...metadata, source: "model" } : metadata,
    time: { start: 3, end: 3 },
  });
  if (kind === "additional-part") {
    await store.savePart({
      type: "text",
      id: createPartId(),
      sessionID,
      messageID,
      text: "must not be dropped",
    });
  }
  return messageID;
}

it.each([
  "text-snapshot",
  "cleared-snapshot",
  "snapshot-with-tool",
  "snapshot-with-attachment",
  "snapshot-with-extra-state",
  "noncanonical-snapshot-id",
  "visible-message",
  "input-anchor",
  "permission-metadata",
  "fake-fork",
  "conflicting-source",
  "hook-context",
  "additional-part",
])("exports only regenerable local announcements and system caches: %s", async (kind) => {
  const root = await mkdtemp(join(tmpdir(), "checkpoint-projections-"));
  roots.push(root);
  const store = await createSqliteSessionStore({ dbPath: join(root, "db.sqlite"), logger });
  const cp = checkpoint();
  const sessionID = cp.session.id as SessionId;
  const marker = "SYNTHETIC_LOCAL_ONLY_CONTENT";
  try {
    await store.importTextCheckpoint({
      checkpoint: cp,
      target: { directory: root, projectID: "source" },
    });
    const baseline = await store.exportTextCheckpoint({ sessionID });
    const snapshot = {
      model: cp.modelSelection,
      system: [
        {
          role: "system",
          content: kind === "snapshot-with-attachment" ? [{ type: "file", name: marker }] : marker,
          ...(kind === "snapshot-with-tool" ? { toolCalls: [{ id: "not-local" }] } : {}),
        },
      ],
      ...(kind === "snapshot-with-extra-state" ? { pendingApproval: true } : {}),
    };
    await store.saveSessionEntry({
      id: kind === "noncanonical-snapshot-id" ? "unknown" : `${sessionID}:runtime-prompt-snapshot`,
      sessionID,
      type: "runtime/prompt_snapshot",
      time: { created: 3, updated: 3 },
      data: kind === "cleared-snapshot" ? { cleared: true } : snapshot,
    });
    await saveAnnouncement(store, sessionID, kind, marker);
    const original = await store.messages({ sessionID });
    if (kind === "text-snapshot" || kind === "cleared-snapshot") {
      // 新增公告也会更新会话时间，导出须保留数据库中的准确时间。
      const session = await store.getSession(sessionID);
      baseline.session.time.updated = session!.time.updated;
      expect(await store.exportTextCheckpoint({ sessionID })).toEqual(baseline);
      expect(events).toContainEqual(
        expect.objectContaining({
          phase: "projection",
          localOnlyEntryCount: 1,
          localAnnouncementCount: 1,
        }),
      );
    } else {
      await expect(store.exportTextCheckpoint({ sessionID })).rejects.toMatchObject({
        code: "unsupported_state",
      });
    }
    expect(await store.messages({ sessionID })).toEqual(original);
    expect(await store.sessionEntries({ sessionID, type: "runtime/prompt_snapshot" })).toHaveLength(
      1,
    );
    expect(JSON.stringify(events)).not.toContain(marker);
  } finally {
    store.close();
  }
});

it("removes only verified announcement IDs from the retained rewind prefix", async () => {
  const root = await mkdtemp(join(tmpdir(), "checkpoint-rewind-"));
  roots.push(root);
  const store = await createSqliteSessionStore({ dbPath: join(root, "db.sqlite") });
  const cp = checkpoint();
  const sessionID = cp.session.id as SessionId;
  const ref = { sessionID };
  try {
    await store.createSession({
      id: sessionID,
      projectID: "source" as ProjectId,
      directory: root,
      slug: "rewind",
      title: "Rewind",
      version: "1",
    });
    await store.saveSessionEntry({
      ...ref,
      id: cp.modelSelectionEntryId,
      type: SESSION_ENTRY_MODEL_SELECTION,
      time: { created: 1, updated: 1 },
      data: cp.modelSelection,
    });
    const turn = async (command: string) => {
      const user = createMessageId();
      const reply = createMessageId();
      await store.saveMessage({
        ...ref,
        id: user,
        role: "user",
        agent: "build",
        time: { created: 2 },
        anchor: { origin: "realUser", sourceCommandId: command },
      });
      await store.savePart({
        ...ref,
        id: createPartId(),
        messageID: user,
        type: "text",
        text: command,
      });
      if (command === "first") await saveAnnouncement(store, sessionID, "date", "LOCAL_DATE");
      const assistant = cp.messages[1]!.info;
      if (assistant.role !== "assistant") throw new Error("Missing fixture reply");
      await store.saveMessage({ ...ref, ...assistant, id: reply, parentID: user });
      await store.savePart({
        ...ref,
        id: createPartId(),
        messageID: reply,
        type: "text",
        text: "ok",
      });
      return { user, reply };
    };
    const first = await turn("first");
    const prefix = (await store.messages(ref)).map(({ info }) => info.id);
    const notice = prefix[1]!;
    const old = await turn("old");
    const revert = {
      kind: "conversation_rewind" as const,
      scope: "conversation" as const,
      keptMessageIDs: prefix,
      messageID: first.reply,
      targetMessageID: old.user,
      branchCutAfterMessageID: old.reply,
      branchGeneration: 1,
    };
    await store.setRevert({ ...ref, revert });
    const replacement = await turn("replacement");
    await store.updateSession({
      id: sessionID,
      lastOutcome: "completed",
      lastOutcomeInputId: "replacement",
      lastOutcomeAt: 10,
    });
    const before = await store.messages(ref);
    const exported = await store.exportTextCheckpoint(ref);
    const retained = [first.user, first.reply];
    const projected = exported.session.revert!;
    expect(projected).toEqual({ ...revert, keptMessageIDs: retained });
    expect(exported.messages.map(({ info }) => info.id)).toEqual([
      ...retained,
      old.user,
      old.reply,
      replacement.user,
      replacement.reply,
    ]);
    const target = await createSqliteSessionStore({ dbPath: join(root, "target.sqlite") });
    try {
      await target.importTextCheckpoint({
        checkpoint: exported,
        target: { projectID: "target" as ProjectId, directory: root },
      });
      const restored = (await target.getSession(sessionID))!.revert!;
      expect(
        selectActiveConversationBranch(await target.messages(ref), {
          rewindTargetMessageId: restored.targetMessageID,
          branchCutAfterMessageId: restored.branchCutAfterMessageID,
          rewindKeptMessageIds: restored.keptMessageIDs,
        }).map(({ info }) => info.id),
      ).toEqual([...retained, replacement.user, replacement.reply]);
    } finally {
      target.close();
    }
    expect((await store.getSession(sessionID))?.revert).toEqual(revert);
    expect(await store.messages(ref)).toEqual(before);

    await store.setRevert({ ...ref, revert: { ...revert, keptMessageIDs: [notice] } });
    expect((await store.exportTextCheckpoint(ref)).session.revert?.keptMessageIDs).toEqual([]);
    for (const invalid of [
      { keptMessageIDs: [...prefix, createMessageId()] },
      { keptMessageIDs: [[notice]] as never },
      { keptMessageIDs: notice as never },
      { messageID: notice },
      { targetMessageID: notice },
      { createdMessageID: notice },
      { branchCutAfterMessageID: notice },
    ]) {
      await store.setRevert({ ...ref, revert: { ...revert, ...invalid } });
      await expect(store.exportTextCheckpoint(ref)).rejects.toMatchObject({
        code: "unsupported_state",
      });
    }
    await store.setRevert({ ...ref, revert });
    await store.updateSession({ id: sessionID, lastOutcomeInputId: "rewind-command" });
    await expect(store.exportTextCheckpoint(ref)).rejects.toMatchObject({
      code: "unsupported_state",
    });
  } finally {
    store.close();
  }
});

it("keeps real inputs whose source label coincides with an announcement", async () => {
  const root = await mkdtemp(join(tmpdir(), "checkpoint-source-label-"));
  roots.push(root);
  const store = await createSqliteSessionStore({ dbPath: join(root, "db.sqlite") });
  const cp = checkpoint();
  const sessionID = cp.session.id as SessionId;
  try {
    await store.importTextCheckpoint({
      checkpoint: cp,
      target: { directory: root, projectID: "source" },
    });
    const [input] = await store.messages({ sessionID });
    await store.saveMessage({
      ...input!.info,
      semantics: {
        origin: "real_user",
        kind: "user_prompt",
        source: "model",
        uiVisibility: "visible",
        providerVisibility: "visible",
        transcriptVisibility: "visible",
      },
    });
    const exported = await store.exportTextCheckpoint({ sessionID });
    expect(exported.messages[0]).toMatchObject({
      info: { id: input!.info.id, semantics: { kind: "user_prompt", source: "model" } },
      parts: cp.messages[0]!.parts,
    });
  } finally {
    store.close();
  }
});
