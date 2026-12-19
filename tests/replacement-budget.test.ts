import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it, vi } from "vitest";

import { detectInvalidLocalFavItems } from "@/common/utils/fav";
import { autoReplaceFolder } from "@/common/utils/replace-invalid";
import { useLocalFavItemsStore } from "@/store/local-fav-items";
import { usePlaylistSession } from "@/store/playlist-session";
const fixture = vi.hoisted(() => ({ base: "" }));
vi.mock("@/platform", () => ({
  default: {
    getStore: vi.fn(),
    setStore: vi.fn(),
    alignRequest: async (req: AlignRequest) => {
      const r = await fetch(fixture.base + req.path, { method: req.method, body: JSON.stringify(req.body) });
      return { status: r.status, data: await r.json() };
    },
  },
}));
vi.mock("@/service/request", () => ({
  apiRequest: {
    get: async (path: string, { params }: { params: Record<string, string> }) =>
      (await fetch(fixture.base + path + "?" + new URLSearchParams(params))).json(),
  },
}));
it("101 资源开关前后原检测各三次，推荐按批只访问本服务，同账号并发检测复用", async () => {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    const u = new URL(req.url!, fixture.base);
    paths.push(u.pathname);
    if (u.pathname === "/replacements/lookup") {
      let body = "";
      req.on("data", bytes => {
        body += bytes;
      });
      req.on("end", () => res.end(JSON.stringify((JSON.parse(body) as { groups: string[][] }).groups.map(() => []))));
    } else
      res.end(
        JSON.stringify({
          code: 0,
          data: u.searchParams
            .get("resources")
            ?.split(",")
            .map(r => ({ id: Number(r.split(":")[0]), type: 2, attr: 1 })),
        }),
      );
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  if (!addr || typeof addr === "string") throw Error();
  fixture.base = "http://127.0.0.1:" + addr.port;
  try {
    const items = Array.from({ length: 101 }, (_, i) => ({
      rid: i + 1,
      bvid: "BV1xx411" + String(1111 + i).replaceAll("0", "Z"),
      type: 2,
      title: "周杰伦《晴天》",
      fav_time: 2,
      duration: 260,
    }));
    for (const mid of [1, 2]) {
      paths.length = 0;
      usePlaylistSession.setState({ mid, ready: true });
      const [result] = await Promise.all([detectInvalidLocalFavItems(items), detectInvalidLocalFavItems(items)]);
      expect(result.invalid.size).toBe(101);
      if (mid === 2) {
        useLocalFavItemsStore.setState({ folderItems: { 1: items }, replaceLogs: {} });
        useLocalFavItemsStore.getState().updateInvalidFlags(1, result.invalid, result.checked);
        await autoReplaceFolder(1);
        await autoReplaceFolder(1);
      }
      expect(paths.filter(p => p === "/x/v3/fav/resource/infos")).toHaveLength(3);
      expect(paths.filter(p => p === "/replacements/lookup")).toHaveLength(mid === 2 ? 3 : 0);
      expect(paths.length).toBe(mid === 2 ? 6 : 3);
    }
  } finally {
    server.close();
  }
});
