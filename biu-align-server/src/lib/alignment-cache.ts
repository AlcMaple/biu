import { rm } from "node:fs/promises";
import path from "node:path";

import type { AlignErrorCode } from "./errors.js";
import type { Alignment } from "./result.js";

import { readJson, writeJsonAtomic } from "./json-file.js";
import { ALIGNER_VERSION } from "./result.js";

const MEMORY_ENTRIES = 200;

// 两级缓存：内存 LRU 挡住同一首歌被很多人同时打开，磁盘保证重启后不必重新花 2 min CPU。
// 键 = 投稿 + 分 P + 歌词哈希 + 算法版本；同一投稿换一份歌词就是另一条缓存
export class AlignmentCache {
  private memory = new Map<string, Alignment>();

  // mock 模式用单独的命名空间：同一个 DATA_DIR 切回真实模式时，假结果不会被当成真的返回
  constructor(
    private readonly dataDir: string,
    private readonly namespace = `v${ALIGNER_VERSION}`,
  ) {}

  private file(key: string) {
    return path.join(this.dataDir, "alignments", this.namespace, `${key}.json`);
  }

  async get(key: string): Promise<Alignment | undefined> {
    const hit = this.memory.get(key);
    if (hit) {
      this.memory.delete(key);
      this.memory.set(key, hit);
      return hit;
    }
    const disk = await readJson<Alignment>(this.file(key));
    if (disk) this.remember(key, disk);
    return disk;
  }

  async put(key: string, value: Alignment): Promise<void> {
    await writeJsonAtomic(this.file(key), value);
    this.remember(key, value);
  }

  private remember(key: string, value: Alignment) {
    this.memory.delete(key);
    this.memory.set(key, value);
    while (this.memory.size > MEMORY_ENTRIES) this.memory.delete(this.memory.keys().next().value!);
  }
}

export interface FailureRecord {
  code: AlignErrorCode;
  at: number;
  quality?: Alignment["quality"];
}

// 记住「这份歌词对这首歌就是对不上」和「被管理员下线」：前者换谁来跑都一样，后者不能被下一个听众自动对齐又顶回来。
// 只有管理员手动发布能清掉
export class FailureCache {
  constructor(
    private readonly dataDir: string,
    private readonly namespace = `v${ALIGNER_VERSION}`,
  ) {}

  private file(key: string) {
    return path.join(this.dataDir, "failures", this.namespace, `${key}.json`);
  }

  get(key: string) {
    return readJson<FailureRecord>(this.file(key));
  }

  put(key: string, code: AlignErrorCode, quality?: Alignment["quality"]) {
    return writeJsonAtomic(this.file(key), { code, at: Date.now(), quality } satisfies FailureRecord);
  }

  clear(key: string) {
    return rm(this.file(key), { force: true });
  }
}
