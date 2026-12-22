import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ZCODE_RUNTIME_ENV_KEY } from "@zcode/shared";
import { ZCodeAgentProcessManager } from "../src/zcode-agent/zcodeAgentProcessManager.js";

const createdDirs: string[] = [];
afterEach(() => {
  for (const dir of createdDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it.for([
  {
    name: "未声明 ZCODE_RUNTIME_ENV 时默认以 production 启动 agent 子进程且不传 NODE_ENV",
    nodeEnv: "development",
    runtimeEnv: undefined,
    expectedRuntimeEnv: "production",
  },
  {
    name: "显式 ZCODE_RUNTIME_ENV=development 时保留 agent 子进程开发态",
    nodeEnv: undefined,
    runtimeEnv: "development",
    expectedRuntimeEnv: "development",
  },
])("$name", async ({ nodeEnv, runtimeEnv, expectedRuntimeEnv }, { signal }) => {
  const workspacePath = mkdtempSync(join(tmpdir(), "zcode-agent-node-env-"));
  createdDirs.push(workspacePath);
  vi.stubEnv("ZCODE_SERVER_AUTH_TOKEN", "synthetic-instance-token");
  vi.stubEnv("ZCODE_SERVER_AUTH_TOKEN_SHA256", "a".repeat(64));
  vi.stubEnv("ZCODE_APPLICATION_HOST_TOKEN", "synthetic-host-admission-only");
  vi.stubEnv("NODE_ENV", nodeEnv);
  vi.stubEnv(ZCODE_RUNTIME_ENV_KEY, runtimeEnv);
  const manager = new ZCodeAgentProcessManager({
    commandResolver: () => ({
      command: process.execPath,
      args: [
        "-e",
        `
require("node:readline").createInterface({ input: process.stdin }).on("line", line => {
  const request = JSON.parse(line);
  process.stdout.write(JSON.stringify({ id: request.id, result: {
    nodeEnv: process.env.NODE_ENV || "<empty>",
    runtimeEnv: process.env.ZCODE_RUNTIME_ENV || "<empty>",
    hasServerCredential: Boolean(process.env.ZCODE_SERVER_AUTH_TOKEN || process.env.ZCODE_SERVER_AUTH_TOKEN_SHA256),
    hasApplicationHostCredential: Boolean(process.env.ZCODE_APPLICATION_HOST_TOKEN),
  } }) + "\\n");
});
`,
      ],
      cwd: workspacePath,
    }),
  });

  try {
    const client = await manager.getClient({ workspacePath });
    // 修复原因：文件轮询即使延长到 5 秒仍会在慢启动时失败；由 Worker 响应
    // 确认真实环境已读取，测试整体截止通过 signal 取消请求，不按启动耗时断言。
    await expect(client.request("workspace/readState", {}, undefined, { signal })).resolves.toEqual(
      {
        nodeEnv: "<empty>",
        runtimeEnv: expectedRuntimeEnv,
        hasServerCredential: false,
        hasApplicationHostCredential: false,
      },
    );
  } finally {
    await manager.disposeAllAndWait();
    vi.unstubAllEnvs();
  }
});
