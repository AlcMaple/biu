import { logger } from "@rsbuild/core";
import fs from "node:fs/promises";
import path from "node:path";
import { build, watch, type BuildOptions } from "rolldown";

import { ELECTRON_OUT_DIR, ICONS_DST_DIR } from "../shared/path";
import { getDesktopUpdateBuildConfig } from "./desktop-update-config";

const ICONS_SRC_DIR = path.resolve(process.cwd(), "electron/icons");

function entryOptions(name: "main" | "preload"): BuildOptions {
  const main = name === "main";
  return {
    input: path.resolve("electron", name + ".ts"),
    platform: "node",
    // 第三方包由 electron-builder 随应用分发，项目别名仍需经 tsconfig 解析。
    external: id => !path.isAbsolute(id) && !/^(\.|@shared\/|@\/)/.test(id),
    transform: {
      target: "node18",
      define: main ? { __BIU_DESKTOP_UPDATE__: JSON.stringify(getDesktopUpdateBuildConfig()) } : {},
    },
    output: {
      dir: ELECTRON_OUT_DIR,
      // 沙盒预加载脚本必须是 CJS，否则渲染进程拿不到 window.electron。
      format: main ? "esm" : "cjs",
      entryFileNames: main ? "main.mjs" : "preload.cjs",
    },
  };
}

export async function buildElectronConfig(mode: "development" | "production" = "production") {
  const entries = [entryOptions("main"), entryOptions("preload")];

  async function ensureDir(dir: string) {
    await fs.mkdir(dir, { recursive: true }).catch(() => void 0);
  }

  async function pathExists(p: string) {
    try {
      await fs.access(p);
      return true;
    } catch {
      return false;
    }
  }

  async function copyIconsForPlatform() {
    const srcExists = await pathExists(ICONS_SRC_DIR);
    if (!srcExists) {
      logger.warn(`[electron] icons source not found: ${ICONS_SRC_DIR}`);
      return;
    }
    await ensureDir(ICONS_DST_DIR);

    const platform = process.platform;
    const rootLogo = path.join(ICONS_SRC_DIR, "logo.png");
    if (await pathExists(rootLogo)) {
      try {
        await fs.copyFile(rootLogo, path.join(ICONS_DST_DIR, "logo.png"));
      } catch (err) {
        logger.warn(`[electron] failed to copy root logo.png: ${String(err)}`);
      }
    }

    const platformDir = platform === "win32" ? "win" : platform === "darwin" ? "macos" : null;
    if (platformDir) {
      const srcDir = path.join(ICONS_SRC_DIR, platformDir);
      const hasPlatformDir = await pathExists(srcDir);
      if (!hasPlatformDir) {
        logger.warn(`[electron] icons platform dir not found: ${srcDir}`);
        return;
      }
      try {
        await ensureDir(ICONS_DST_DIR);
        await fs.cp(srcDir, ICONS_DST_DIR, { recursive: true });
        logger.info(`[electron] copied icons dir '${platformDir}' → ${ICONS_DST_DIR}`);
      } catch (err) {
        logger.warn(`[electron] failed to copy icons dir '${platformDir}': ${String(err)}`);
      }
    }
  }

  if (mode === "production") {
    await build(entries);
    await copyIconsForPlatform();
    return;
  }

  const watcher = watch(entries);
  try {
    // END 在两个入口都写完后触发，避免 Electron 读到上一轮的 preload。
    await new Promise<void>((resolve, reject) => {
      watcher.on("event", async event => {
        if (event.code === "BUNDLE_END" || event.code === "ERROR") {
          try {
            await event.result.close();
          } catch (error) {
            logger.error("[electron] bundle cleanup failed:", error);
            reject(error);
          }
        }
        if (event.code === "ERROR") {
          logger.error("[electron] config build error:", event.error);
          reject(event.error);
        } else if (event.code === "END") {
          resolve();
        }
      });
    });
    await copyIconsForPlatform();
    return watcher;
  } catch (error) {
    await watcher.close();
    throw error;
  }
}
