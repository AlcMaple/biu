import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { expect, it, vi } from "vitest";

it("桌面双入口独立输出，预加载桥能向主进程请求版本", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "biu-bundle-"));
  vi.doMock("../shared/path", () => ({ ELECTRON_OUT_DIR: dir, ICONS_DST_DIR: path.join(dir, "icons") }));
  vi.doMock("../plugins/desktop-update-config", () => ({ getDesktopUpdateBuildConfig: () => null }));
  try {
    const { buildElectronConfig } = await import("../plugins/electron-config-build");
    await buildElectronConfig();
    const main = await readFile(path.join(dir, "main.mjs"), "utf8");
    expect(main).not.toMatch(/__BIU_DESKTOP_UPDATE__|from ["']@shared\//);
    const preload = await readFile(path.join(dir, "preload.cjs"), "utf8");
    const invoke = vi.fn().mockResolvedValue("test-version");
    const exposeInMainWorld = vi.fn();
    runInNewContext(preload, {
      process: { platform: process.platform, versions: process.versions },
      require: (name: string) => {
        expect(name).toBe("electron");
        return { contextBridge: { exposeInMainWorld }, ipcRenderer: { invoke } };
      },
    });
    expect(exposeInMainWorld).toHaveBeenCalledWith("electron", expect.any(Object));
    expect(await exposeInMainWorld.mock.calls[0][1].getAppVersion()).toBe("test-version");
    expect(invoke).toHaveBeenCalledWith("app:get-version");
  } finally {
    vi.doUnmock("../shared/path");
    vi.doUnmock("../plugins/desktop-update-config");
    await rm(dir, { recursive: true, force: true });
  }
});
