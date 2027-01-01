import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";

import {
  checkRemoteUpdateVersion,
  putFile,
  replaceRemoteFile,
  runSftpSession,
  withRemotePublishLock,
} from "../dev_tools/update-sftp.js";
import { UPDATE_ENVELOPE_MAX_BYTES } from "../shared/update-signing.js";

it("reports acknowledged bytes, low upload speed and time remaining without logging every chunk", async () => {
  const clock = vi.spyOn(performance, "now").mockReturnValue(0);
  const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  const summary = vi.spyOn(console, "log").mockImplementation(() => {});
  const fastPut = vi.fn((_local, _remote, { step }, done) => {
    step(1024, 1024, 1024 ** 2);
    clock.mockReturnValue(10_000);
    step(256 * 1024, 255 * 1024, 1024 ** 2);
    clock.mockReturnValue(40_000);
    step(1024 ** 2, 768 * 1024, 1024 ** 2);
    done(null);
  });
  try {
    await putFile({ fastPut }, "installer", "temporary", true);
    expect(output.mock.calls.map(([line]) => String(line)).filter(line => line.includes("%"))).toEqual([
      expect.stringContaining("25%  0.3 / 1.0 MiB  均速 25.6 KiB/s  预计剩余 30 秒"),
    ]);
    expect(summary).toHaveBeenCalledWith(expect.stringContaining("已传 1.0 MiB，用时 40.0 秒，均速 25.6 KiB/s"));
  } finally {
    clock.mockRestore();
    output.mockRestore();
    summary.mockRestore();
  }
});

describe("atomic SFTP metadata replacement", () => {
  it("replaces an existing destination through the POSIX extension", async () => {
    const files = new Map([
      ["staged", "new"],
      ["latest", "old"],
    ]);
    const sftp = {
      ext_openssh_rename: vi.fn((from: string, to: string, done: (error?: Error) => void) => {
        files.set(to, files.get(from)!);
        files.delete(from);
        done();
      }),
      rename: vi.fn(),
      unlink: vi.fn(),
    };
    await replaceRemoteFile(sftp, "staged", "latest");
    expect(files.get("latest")).toBe("new");
    expect(files.has("staged")).toBe(false);
    expect(sftp.rename).not.toHaveBeenCalled();
    expect(sftp.unlink).not.toHaveBeenCalled();
  });
  it("fails without deleting metadata when the extension is unsupported", async () => {
    const sftp = {
      ext_openssh_rename: () => {
        throw new Error("unsupported");
      },
      unlink: vi.fn(),
    };
    await expect(replaceRemoteFile(sftp, "staged", "latest")).rejects.toThrow("未删除原有更新清单");
    expect(sftp.unlink).not.toHaveBeenCalled();
  });
  it("propagates a server failure without deleting metadata", async () => {
    const error = new Error("permission denied");
    const sftp = { ext_openssh_rename: (_from: string, _to: string, done: (error: Error) => void) => done(error) };
    await expect(replaceRemoteFile(sftp, "staged", "latest")).rejects.toMatchObject({ cause: error });
  });
});

describe("self-hosted release preflight", () => {
  const missing = Object.assign(new Error("No such file"), { code: 2 });

  function readServerFiles(
    files: Record<string, string>,
    close: (handle: Buffer, done: (error: Error | null) => void) => void = (_handle, done) => done(null),
  ) {
    return {
      open(filename: string, _flags: string, done: (error: Error | null, handle?: Buffer) => void) {
        if (!(filename in files)) {
          done(missing);
          return;
        }
        done(null, Buffer.from(filename));
      },
      read(
        handle: Buffer,
        buffer: Buffer,
        offset: number,
        length: number,
        position: number,
        done: (error: null, bytes: number) => void,
      ) {
        const contents = Buffer.from(files[handle.toString()]);
        done(null, contents.copy(buffer, offset, position, position + length));
      },
      close,
    };
  }

  it("accepts a first release and orders versions numerically", async () => {
    await expect(checkRemoteUpdateVersion(readServerFiles({}), "/updates/", ["win"], "2.8.0")).resolves.toBeUndefined();
    const sftp = readServerFiles({ "/updates/latest.yml": 'version: "2.9.0"\n' });
    await expect(checkRemoteUpdateVersion(sftp, "/updates/", ["win"], "2.10.0")).resolves.toBeUndefined();
  });

  it("protects an existing installer by blocking its version and older versions", async () => {
    const sftp = readServerFiles({ "/updates/latest.yml": "version: 2.8.0\n" });
    for (const version of ["2.7.0", "2.8.0", "2.8.0-beta.1"]) {
      await expect(checkRemoteUpdateVersion(sftp, "/updates/", ["win"], version)).rejects.toThrow(/已使用 2.8.0/);
    }
  });

  it("rejects a damaged signed manifest in either architecture", async () => {
    const sftp = readServerFiles({ "/updates/latest-arm64.json": "{}" });
    await expect(checkRemoteUpdateVersion(sftp, "/updates/", ["win"], "2.8.0")).rejects.toThrow(/更新清单无效/);
  });

  it("waits for the remote handle to close before finishing the preflight", async () => {
    let closed = false;
    const sftp = readServerFiles({ "/updates/latest.yml": "version: 2.7.0\n" }, (_handle, done) => {
      setImmediate(() => {
        closed = true;
        done(null);
      });
    });
    await checkRemoteUpdateVersion(sftp, "/updates/", ["win"], "2.8.0");
    expect(closed).toBe(true);
  });

  it("closes a manifest handle when the byte limit is exceeded", async () => {
    const close = vi.fn((_handle, done) => done(null));
    const sftp = readServerFiles({ "/updates/latest.yml": "x".repeat(UPDATE_ENVELOPE_MAX_BYTES + 1) }, close);
    await expect(checkRemoteUpdateVersion(sftp, "/updates/", ["win"], "2.8.0")).rejects.toThrow(/响应过大/);
    expect(close).toHaveBeenCalledTimes(1);
  });
});

describe("SFTP 发布中断", () => {
  const owner = { id: "1".repeat(36), pid: process.pid };
  const lock = "biu-desktop-publish.lock";
  const status = (error: NodeJS.ErrnoException | null) =>
    error?.code === "ENOENT" ? Object.assign(new Error("No such file"), { code: 2 }) : error;
  const sftp = {
    mkdir: fs.mkdir,
    rename: fs.rename,
    rmdir: fs.rmdir,
    unlink: (file: string, done: (error: Error | null) => void) => fs.unlink(file, error => done(status(error))),
    readdir: (dir: string, done: (error: Error | null, files?: { filename: string }[]) => void) =>
      fs.readdir(dir, (error, names) =>
        done(
          status(error),
          names?.map(filename => ({ filename })),
        ),
      ),
  };

  function setup() {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "biu-publish-"));
    const cleanup = () => fs.rmSync(directory, { recursive: true, force: true });
    return { directory, cleanup };
  }

  it.each(["error", "end", "close"])("rejects a stuck upload on SSH %s", async event => {
    const client = new EventEmitter();
    const result = runSftpSession(client, () => putFile({ fastPut: vi.fn() }, "source", "target"));
    client.emit(event, new Error("lost"));
    await expect(result).rejects.toThrow(/SFTP 连接中断/);
  });

  it("rejects when just the SFTP channel closes", async () => {
    const channel = new EventEmitter();
    const result = runSftpSession(new EventEmitter(), (watch: (stream: EventEmitter) => void) => {
      watch(channel);
      return new Promise(() => {});
    });
    channel.emit("close");
    await expect(result).rejects.toThrow(/SFTP 连接中断/);
  });

  it("blocks concurrent publishers and releases the lock on failure", async () => {
    const { directory, cleanup } = setup();
    const upload = vi.fn();
    try {
      await expect(
        withRemotePublishLock(
          sftp,
          directory,
          async () => {
            await expect(withRemotePublishLock(sftp, directory, upload, owner)).rejects.toThrow(/无法锁定/);
            expect(upload).not.toHaveBeenCalled();
            throw new Error("network lost");
          },
          owner,
        ),
      ).rejects.toThrow("network lost");
      await withRemotePublishLock(sftp, directory, upload, owner);
      expect(upload).toHaveBeenCalledTimes(1);
      expect(fs.readdirSync(directory)).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it("reclaims only the dead local task and its partial upload on the next run", async () => {
    const { directory, cleanup } = setup();
    const token = `job-${owner.id}-2147483646-${"2".repeat(36)}`;
    try {
      fs.mkdirSync(path.join(directory, lock, token), { recursive: true });
      fs.writeFileSync(path.join(directory, token + ".tmp"), "partial");
      fs.writeFileSync(path.join(directory, "other.tmp"), "keep");
      fs.writeFileSync(path.join(directory, "latest.yml"), "old");
      await withRemotePublishLock(
        sftp,
        directory,
        async (temp: string) => {
          expect(fs.existsSync(path.join(directory, token + ".tmp"))).toBe(false);
          fs.writeFileSync(temp, "new");
        },
        owner,
      );
      expect(fs.readdirSync(directory).sort()).toEqual(["latest.yml", "other.tmp"]);
      expect(fs.readFileSync(path.join(directory, "latest.yml"), "utf8")).toBe("old");
    } finally {
      cleanup();
    }
  });

  it.each(["", "unknown", `job-${"3".repeat(36)}-2147483646-${"2".repeat(36)}`])(
    "preserves unknown and foreign locks (%s)",
    async token => {
      const { directory, cleanup } = setup();
      try {
        const marker = path.join(directory, lock, token);
        fs.mkdirSync(marker, { recursive: true });
        await expect(withRemotePublishLock(sftp, directory, vi.fn(), owner)).rejects.toThrow(/无法锁定/);
        expect(fs.existsSync(marker)).toBe(true);
      } finally {
        cleanup();
      }
    },
  );
});
