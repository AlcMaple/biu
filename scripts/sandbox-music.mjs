import { execFile, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir } from "node:os";
import { basename, extname, join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const bundled = join(import.meta.dirname, "sandbox-bilibili", "music");
const supported = /\.(m4a|mp3|flac|wav)$/i;

async function choose(folder) {
  const electron = createRequire(import.meta.url)("electron");
  const picker = join(import.meta.dirname, "sandbox-picker.cjs");
  const { stdout: output } = await run(electron, [picker, folder ? "folder" : "files"], { encoding: "utf8" });
  const files = JSON.parse(output);
  if (!files.length) return null;
  return files;
}

function expand(paths) {
  const files = [];
  for (const path of paths) {
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      const names = readdirSync(path, { withFileTypes: true })
        .filter(entry => entry.isFile() && !entry.name.startsWith(".") && supported.test(entry.name))
        .map(entry => entry.name)
        .sort();
      files.push(...names.map(name => join(path, name)));
    } else if (stat.isFile() && supported.test(path)) files.push(path);
    else throw new Error("请选择 M4A、MP3、FLAC、WAV 文件或包含歌曲的文件夹");
  }
  if (!files.length) throw new Error("所选目录没有支持的音频文件，原音乐库未更改");
  return [...new Set(files)];
}

function save(path, value) {
  const temp = path + "." + randomUUID();
  writeFileSync(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
  renameSync(temp, path);
}

// 部分 WAV 的 INFO 标签写入了 UTF-8，直接按 RIFF 默认编码读取会损坏中文。
function wavTags(file) {
  try {
    const output = execFileSync(
      "ffprobe",
      ["-v", "error", "-f", "wav", "-show_entries", "format_tags=title,artist", "-of", "json", file],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    return JSON.parse(output).format?.tags ?? {};
  } catch {
    console.warn("[sandbox] WAV 标签复核失败，将使用文件名和未知歌手");
    return { title: "", artist: "" };
  }
}

async function transcode(input, cache, key) {
  const output = join(cache, key + ".m4a");
  if (existsSync(output)) return output;
  const temp = join(cache, randomUUID() + ".m4a");
  try {
    await run(
      "ffmpeg",
      [
        "-nostdin",
        "-v",
        "error",
        "-protocol_whitelist",
        "file",
        "-format_whitelist",
        "mp3,flac,wav,mov",
        "-i",
        input,
        "-map",
        "0:a:0",
        "-map_metadata",
        "-1",
        "-vn",
        "-c:a",
        "aac",
        "-b:a",
        "192k",
        "-movflags",
        "+faststart",
        temp,
      ],
      { windowsHide: true },
    );
    renameSync(temp, output);
    return output;
  } catch (error) {
    rmSync(temp, { force: true });
    throw new Error(error.code === "ENOENT" ? "转换非 AAC 歌曲需要安装 FFmpeg" : "音频转换失败，请检查文件");
  }
}

export async function stageMusic(options, home = homedir()) {
  const id = createHash("sha256").update(options.dataRoot).digest("hex").slice(0, 20);
  const cache = join(home, ".config", "biu", "sandbox-music", id);
  const selection = join(cache, "selection.json");
  const pick = options.musicMode === "pick-music" || options.musicMode === "pick-folder";
  const requested = pick ? await choose(options.musicMode === "pick-folder") : options.musicPaths;
  if (pick && !requested) return null;
  const restore = options.musicMode === "builtin";
  const saved = !restore && !requested && existsSync(selection) ? JSON.parse(readFileSync(selection, "utf8")) : null;
  const paths = requested
    ? expand(requested)
    : (saved ?? ["01.m4a", "02.m4a", "03.m4a"].map(name => join(bundled, name)));
  const { parseFile } = await import("music-metadata");
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  const songs = [];
  const seen = new Set();
  for (const [index, path] of paths.entries()) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat?.isFile()) throw new Error(`第 ${index + 1} 首歌曲已移动，请重新选择或用 --builtin 恢复内置曲目`);
    const key = createHash("sha256")
      .update(JSON.stringify([path, stat.size, stat.mtimeMs, stat.ctimeMs]))
      .digest("hex");
    const metadata = await parseFile(path, { duration: true });
    const { common, format } = metadata;
    if (!Number.isFinite(format.duration) || format.duration <= 0 || format.hasVideo) {
      throw new Error(`第 ${index + 1} 个文件不是可播放的纯音频`);
    }
    const extension = extname(path).toLowerCase();
    const tags = extension === ".wav" ? wavTags(path) : {};
    const file = extension === ".m4a" && format.codec === "MPEG-4/AAC" ? path : await transcode(path, cache, key);
    const digest = createHash("sha256").update(readFileSync(file)).digest("hex");
    if (seen.has(digest)) continue;
    seen.add(digest);
    const pic = common.picture?.find(p => /^image\/(jpeg|png|webp)$/.test(p.format) && p.data.length <= 512 * 1024);
    songs.push({
      file,
      title: (tags.title ?? common.title)?.trim() || basename(path, extname(path)),
      artist: (tags.artist ?? common.artist)?.trim() || common.albumartist?.trim() || "未知歌手",
      duration: format.duration,
      cover: pic && `data:${pic.format};base64,${Buffer.from(pic.data).toString("base64")}`,
    });
  }
  if (!songs.length) throw new Error("音乐库为空，请使用 --builtin 恢复内置曲目");
  const manifest = join(cache, "library-" + options.bilibiliPort + ".json");
  save(manifest, { songs, source: requested || saved ? "custom" : "builtin" });
  return {
    manifest,
    source: requested || saved ? "custom" : "builtin",
    count: songs.length,
    commit() {
      // 不把后来放进同目录的其他文件自动加入沙盒。
      if (requested) save(selection, paths);
      if (restore) rmSync(selection, { force: true });
    },
  };
}

export async function prepareMusic(options, home = homedir()) {
  if (options.musicManifest) return options.musicManifest;
  if (options.musicMode === "synthetic") return "";
  const staged = await stageMusic(options, home);
  if (!staged) throw new Error("已取消选择，原音乐库未更改");
  staged.commit();
  console.log(`[sandbox] ${staged.source === "custom" ? "自选" : "内置"}音乐库：${staged.count} 首`);
  return staged.manifest;
}
