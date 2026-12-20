import { createServer } from "node:net";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

const PORT_FLAGS = {
  "--port": "port",
  "--bilibili-port": "bilibiliPort",
  "--sync-port": "syncPort",
  "--align-port": "alignPort",
};

export const sandboxPorts = options => [options.port, options.bilibiliPort, options.syncPort, options.alignPort];

export function parseSandboxOptions(args, cwd = process.cwd(), home = homedir()) {
  const options = {
    port: 5679,
    bilibiliPort: 3010,
    syncPort: 3012,
    alignPort: 3013,
    // 放在用户目录而不是系统临时目录：重启电脑后沙盒里造的数据还在，只有 --reset 才清
    dataRoot: join(home, ".biu-sandbox"),
    musicManifest: undefined,
    reset: false,
    help: false,
  };
  const seen = new Set();
  for (let index = 0; index < args.length; index += 1) {
    const [flag, ...inline] = args[index].split("=");
    if (flag !== "--music" && seen.has(flag)) throw new Error(`重复参数：${flag}`);
    seen.add(flag);
    if (["--pick-music", "--pick-folder", "--builtin", "--synthetic"].includes(flag)) {
      if (inline.length || options.musicMode) throw new Error("音乐模式只能选择一种");
      options.musicMode = flag.slice(2);
      continue;
    }
    if (flag === "--reset" || flag === "--help" || flag === "-h") {
      if (inline.length) throw new Error(`${flag} 不接受参数值`);
      options[flag === "--reset" ? "reset" : "help"] = true;
      continue;
    }
    if (!(flag in PORT_FLAGS) && flag !== "--data-dir" && flag !== "--music-manifest" && flag !== "--music") {
      throw new Error(`未知参数：${flag}`);
    }
    const value = inline.length ? inline.join("=") : args[++index];
    if (!value || value.startsWith("--")) throw new Error(`${flag} 需要参数值`);
    if (flag === "--data-dir") {
      options.dataRoot = resolve(cwd, value);
    } else if (flag === "--music") {
      (options.musicPaths ??= []).push(resolve(cwd, value));
    } else if (flag === "--music-manifest") {
      options.musicManifest = resolve(cwd, value);
    } else {
      if (!/^\d+$/.test(value) || Number(value) < 1 || Number(value) > 65535) {
        throw new Error(`${flag} 需要 1–65535 的整数端口`);
      }
      options[PORT_FLAGS[flag]] = Number(value);
    }
  }
  if (new Set(sandboxPorts(options)).size !== 4) throw new Error("Web、假 B 站、同步、对齐服务需要四个不同端口");
  // 自定义目录可能含其他用途的文件，不让一个新增路径参数扩大旧清理命令的删除范围。
  if (options.reset && seen.has("--data-dir")) throw new Error("--reset 不与 --data-dir 同用；请换用新的专用沙箱目录");
  if (options.reset && options.musicManifest) throw new Error("--reset 不与 --music-manifest 同用");
  if ([options.musicMode, options.musicManifest, options.musicPaths].filter(Boolean).length > 1)
    throw new Error("请选择一种音乐来源");
  if (options.reset && (options.musicPaths || options.musicMode?.startsWith("pick")))
    throw new Error("选择音乐与重置数据请分开操作");
  return options;
}

export async function checkSandboxPorts(options) {
  for (const port of sandboxPorts(options)) {
    await new Promise((done, reject) => {
      const server = createServer();
      server.once("error", error => {
        reject(new Error(`沙箱端口 ${port} 暂不可用（${error.code ?? "监听失败"}），未启动子进程`));
      });
      server.listen(port, "127.0.0.1", () => server.close(error => (error ? reject(error) : done())));
    });
  }
}

export const sandboxWebOrigin = port => `http://${port === 5679 ? "localhost" : "127.0.0.1"}:${port}`;

export const sandboxHelp = `Biu 本地沙箱
用法：pnpm sandbox [--port <Web端口>] [--bilibili-port <假B站端口>] [--sync-port <同步端口>] [--align-port <对齐端口>] [--data-dir <服务数据目录>] [--music-manifest <本机歌曲清单>]
默认：Web 5679；假 B 站 3010；同步服务 3012；对齐服务 3013；数据 ~/.biu-sandbox；仅监听 127.0.0.1
--help, -h  显示帮助，不启动服务
--reset     清空默认沙箱的同步、对齐数据，不与 --data-dir 同用
同一角色续用原 Web 端口和数据目录；全新会话使用新的 Web 端口。
端口隔离浏览器本地存储，数据目录隔离同步、对齐服务数据。
默认播放内置三首器乐曲；自选后记住本机选择。
--pick-music 多选文件；--pick-folder 选择文件夹；--music <文件或目录> 可重复指定。
--builtin 恢复内置音乐；--synthetic 临时使用合成测试音；--music-manifest 仅本次使用旧版清单。
支持 AAC M4A；MP3、FLAC、WAV 等转换需要 FFmpeg。
同主机不同端口仍共享 Cookie；独立身份用不同 localhost 主机名或浏览器 profile，不等于生产账号隔离。`;
