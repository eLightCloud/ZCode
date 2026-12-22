/** 工作流重试与配额恢复共用可撤销计时器，不让后台等待阻塞 CLI 退出。 */
export const defaultSchedule = (callback: () => void, delayMs: number): (() => void) => {
  const timer = setTimeout(callback, delayMs);
  if (typeof timer === "object" && timer !== null && "unref" in timer) timer.unref();
  return () => clearTimeout(timer);
};
