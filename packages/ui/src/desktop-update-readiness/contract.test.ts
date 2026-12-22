// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { createElement, type ReactNode } from "react";
import { renderHook } from "@testing-library/react";
import { DesktopUpdateReadinessProvider, useDesktopUpdateBlocker } from "./index.js";

it("desktop readiness checks all mounted editor owners and releases the responder on unmount", () => {
  let check!: () => boolean;
  const dispose = vi.fn();
  const platform = {
    onUpdateReadinessCheck: (callback: () => boolean) => {
      check = callback;
      return dispose;
    },
  };
  let pending = false;
  const editor = renderHook(
    (dirty: boolean) => {
      useDesktopUpdateBlocker(() => dirty);
      useDesktopUpdateBlocker(() => pending);
    },
    {
      initialProps: false,
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(DesktopUpdateReadinessProvider, { platform, children }),
    },
  );
  expect(check()).toBe(true);
  editor.rerender(true);
  expect(check()).toBe(false);
  pending = true;
  editor.rerender(false);
  expect(check()).toBe(false);
  pending = false;
  expect(check()).toBe(true);
  editor.unmount();
  expect(dispose).toHaveBeenCalledOnce();
  expect(check()).toBe(false);
});
