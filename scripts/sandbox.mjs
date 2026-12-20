// 本地沙盒：不用 B 站账号测整条链路（设计见 docs/ideas/008-本地沙盒测试.md）。
// 一起起四个进程：假 B 站 + 真同步服务 + mock 模式的对齐服务 + BIU_TARGET=sandbox 的 Web dev（内含真 BFF）；任一退出就全部退出。
// 用法：pnpm sandbox            启动
//       pnpm sandbox --reset    先清空同步、对齐服务的沙盒数据再启动
//       pnpm sandbox --help     多套沙箱并行时的端口、数据目录参数
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { prepareMusic } from "./sandbox-music.mjs";
import { checkSandboxPorts, parseSandboxOptions, sandboxHelp, sandboxWebOrigin } from "./sandbox-options.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const isWindows = process.platform === "win32";
// 和 shared/sandbox.ts 里「管理员」身份的 mid 一致（这里是纯 JS，读不了那份 TS）。
// 管理员和线上一样靠服务端 ADMIN_MIDS 认出来，不在页面里短路
const ADMIN_MID = "900009";

let options;
try {
  options = parseSandboxOptions(process.argv.slice(2));
  if (options.help) {
    console.log(sandboxHelp);
    process.exit(0);
  }
  await checkSandboxPorts(options);
  options.musicManifest = await prepareMusic(options);
} catch (error) {
  console.error(`[sandbox] ${error.message}`);
  process.exit(1);
}
const { port, bilibiliPort: BILIBILI_PORT, syncPort: SYNC_PORT, alignPort: ALIGN_PORT, dataRoot: DATA_ROOT } = options;
const BILIBILI_ORIGIN = `http://127.0.0.1:${BILIBILI_PORT}`;

if (options.reset) {
  rmSync(DATA_ROOT, { recursive: true, force: true });
  console.log(`[sandbox] 已清空 ${DATA_ROOT}`);
}

// 同步服务签 token、对齐服务验 token，线上两者共用一个密钥；这里每次启动随机生成
const musicKey = randomBytes(32).toString("hex");
const jwtSecret = randomBytes(32).toString("hex");

const children = [];
let closing = false;
const shutdown = code => {
  if (closing) return;
  closing = true;
  for (const child of children) {
    if (child.exitCode !== null) continue;
    // 各子进程独立成组，只结束本次启动的 pnpm/tsx/rsbuild 后代，不按端口杀其他沙箱。
    if (!isWindows && child.pid) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch (error) {
        if (error.code !== "ESRCH") console.error(`[sandbox] 关闭子进程失败：${error.code}`);
      }
    } else child.kill();
  }
  process.exit(code);
};

function run(name, command, args, options) {
  const child = spawn(isWindows ? `${command}.cmd` : command, args, {
    stdio: "inherit",
    shell: isWindows,
    detached: !isWindows,
    ...options,
  });
  child.on("error", error => {
    console.error(`[sandbox] ${name} 启动失败：${error.code}`);
    shutdown(1);
  });
  child.on("exit", code => {
    console.log(`[sandbox] ${name} 已退出（${code ?? "signal"}），关闭沙盒`);
    shutdown(code ?? 1);
  });
  children.push(child);
}

const baseEnv = { ...process.env, NODE_ENV: "development", BIU_SANDBOX_UPSTREAM_ORIGIN: BILIBILI_ORIGIN };

// 借同步服务装好的 tsx 跑假 B 站，cwd 用仓库根目录，tsconfig 的路径别名才认得
run("假 B 站", join(ROOT, "biu-sync-server", "node_modules", ".bin", "tsx"), ["scripts/sandbox-bilibili/server.ts"], {
  cwd: ROOT,
  env: {
    ...baseEnv,
    PORT: String(BILIBILI_PORT),
    BIU_SANDBOX_MUSIC_KEY: musicKey,
    BIU_SANDBOX_DATA_ROOT: DATA_ROOT,
    BIU_SANDBOX_MUSIC_MANIFEST: options.musicManifest ?? "",
  },
});

run("同步服务", "npx", ["tsx", "src/index.ts"], {
  cwd: join(ROOT, "biu-sync-server"),
  env: { ...baseEnv, PORT: String(SYNC_PORT), JWT_SECRET: jwtSecret, DATA_DIR: join(DATA_ROOT, "sync-data") },
});

run("对齐服务", "pnpm", ["exec", "tsx", "src/index.ts", "--mock"], {
  cwd: join(ROOT, "biu-align-server"),
  env: {
    ...baseEnv,
    PORT: String(ALIGN_PORT),
    JWT_SECRET: jwtSecret,
    ADMIN_MIDS: ADMIN_MID,
    DATA_DIR: join(DATA_ROOT, "align-data"),
    WORK_DIR: join(DATA_ROOT, "align-work"),
    MOCK_DELAY_MS: process.env.MOCK_DELAY_MS ?? "3000",
  },
});

run("Web", "pnpm", ["exec", "rsbuild", "dev", "--host", "127.0.0.1", "--port", String(port)], {
  cwd: ROOT,
  env: {
    ...baseEnv,
    BIU_TARGET: "sandbox",
    BIU_SANDBOX_MUSIC_KEY: musicKey,
    BIU_SYNC_INTERNAL_ORIGIN: `http://127.0.0.1:${SYNC_PORT}`,
    BIU_ALIGN_INTERNAL_ORIGIN: `http://127.0.0.1:${ALIGN_PORT}`,
  },
});

console.log("[sandbox] 点击页面顶部「沙盒」→「沙盒音乐库」即可更换音源，选择自动保存");
console.log(`[sandbox] 打开 ${sandboxWebOrigin(port)} ，顶栏中间「沙盒」菜单切换身份、开关故障`);
console.log(
  `[sandbox] 假 B 站 ${BILIBILI_ORIGIN}；同步 http://127.0.0.1:${SYNC_PORT}；对齐 http://127.0.0.1:${ALIGN_PORT}；服务数据 ${DATA_ROOT}`,
);
process.on("SIGINT", () => shutdown(0));
process.on("SIGTERM", () => shutdown(0));
