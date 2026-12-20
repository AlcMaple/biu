import { act, createElement } from "react";
import { createRoot } from "react-dom/client";

import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import { useDocumentScroll } from "@/common/hooks/use-document-scroll";

vi.mock("@/platform", () => ({ isWeb: true }));

describe("mobile viewport height chain", () => {
  it("binds Theme directly to the measured visible height instead of an auto-height provider wrapper", async () => {
    const source = await readFile(path.resolve(process.cwd(), "src/components/theme/index.tsx"), "utf8");

    expect(source).toContain('"h-[var(--app-h,100dvh)] w-full overflow-hidden"');
    expect(source).not.toContain('<main className="h-screen w-screen overflow-hidden">');
    expect(source).not.toContain('<main className="h-full w-full overflow-hidden">');
  });

  it("allows the mobile document to grow beyond the visible viewport", async () => {
    const css = await readFile(path.resolve(process.cwd(), "src/app.css"), "utf8");
    const rules = css.slice(css.indexOf(':root[data-scroll="document"]'));
    expect(rules.split("}")[0]).toContain(':root[data-scroll="document"] #root');
    expect(rules.split("}")[0]).toContain("height: auto;");
    expect(css).not.toContain("touch-action: none");
  });

  it("switches between document and inner scrolling on rotation without remounting", () => {
    let width = 390;
    const listeners = new Set<() => void>();
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.stubGlobal("matchMedia", (query: string) => ({
      get matches() {
        return width <= Number(query.match(/(\d+)px/)?.[1]);
      },
      addEventListener: (_event: string, listener: () => void) => listeners.add(listener),
    }));
    const host = document.createElement("div");
    const root = createRoot(host);
    function Probe() {
      return createElement("span", null, useDocumentScroll() ? "document" : "inner");
    }
    try {
      act(() => root.render(createElement(Probe)));
      expect(host.textContent).toBe("document");
      const original = host.firstChild;
      for (const next of [844, 768, 767, 390]) {
        width = next;
        act(() => listeners.forEach(listener => listener()));
        expect(host.textContent).toBe(next <= 767 ? "document" : "inner");
        expect(host.firstChild).toBe(original);
      }
    } finally {
      act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  });

  it("keeps safe areas and a non-scrolling, non-remounting shared layout", async () => {
    const [html, layout] = await Promise.all([
      readFile(path.resolve(process.cwd(), "src/index.html"), "utf8"),
      readFile(path.resolve(process.cwd(), "src/layout/index.tsx"), "utf8"),
    ]);

    expect(html).toContain("viewport-fit=cover");
    expect(layout).toContain("h-[calc(4rem+env(safe-area-inset-top))]");
    // 底部安全区经 --safe-bottom：浏览器标签页里是常量，避免 iOS 工具栏收放时 env() 逐帧抖动
    expect(layout).toContain("h-[calc(88px+var(--safe-bottom))]");
    expect(layout).not.toContain("env(safe-area-inset-bottom)");
    const css = await readFile(path.resolve(process.cwd(), "src/app.css"), "utf8");
    expect(css).toContain("--safe-bottom: env(safe-area-inset-bottom");
    expect(css).toMatch(/display-mode: browser[\s\S]*--safe-bottom: 10px/);
    expect(layout.match(/<Outlet\s*\/>/g)).toHaveLength(1);
    expect(layout).toContain('"min-h-0 overflow-hidden": !documentScroll');
  });
});
