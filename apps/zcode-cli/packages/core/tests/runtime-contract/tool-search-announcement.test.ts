import { expect, it } from "vitest";
import type { RuntimeAttachmentEntry } from "../../src/agent/message-history.js";
import { buildProviderRequestMessages } from "../../src/runtime/helpers/provider-request-messages.js";

it.each([true, false])(
  "drops an empty status-only attachment from provider messages (MCS: %s)",
  (mcs) => {
    const entry: RuntimeAttachmentEntry = {
      kind: "attachment",
      content: "",
      metadata: {
        source: "tool_search_announcement",
        toolSearchMcpDelta: { mcp: { pending: [], failed: [] } },
      },
    };
    const result = buildProviderRequestMessages({
      entries: [{ message: { role: "user", content: "hi" } }, entry],
      useMidConversationSystem: mcs,
      foldRemindersIntoToolResults: true,
    });
    expect(JSON.stringify(result.messages)).not.toContain("system-reminder");
  },
);
