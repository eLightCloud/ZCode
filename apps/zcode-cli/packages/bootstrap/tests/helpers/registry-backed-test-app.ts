import { afterEach } from "vitest";
import type { ZCodeApp } from "../../src/app/types.js";
import {
  createRegistryBackedTestApp as createApp,
  type RegistryBackedTestAppOptions,
} from "./registry-backed-test-app-factory.js";

export {
  createTestProviderRegistry,
  type RegistryBackedTestModelExecution,
  type RegistryBackedTestModelExecutor,
} from "./registry-backed-test-app-factory.js";

// 独立进程没有 Vitest suite，由 worker 自己关闭 App；只有测试套件在这里注册清理。
const openedApps: ZCodeApp[] = [];

afterEach(async () => {
  // 仅关闭数据库会留下 App 的配置 watcher，后续用例持续累积监听和读取；按 App 所有权回收。
  for (const app of openedApps.splice(0)) await app.close?.();
});

export async function createRegistryBackedTestApp(
  options: RegistryBackedTestAppOptions = {},
): Promise<ZCodeApp> {
  const app = await createApp(options);
  openedApps.push(app);
  return app;
}
