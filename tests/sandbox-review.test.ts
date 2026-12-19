import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

import { confirmReplacement, findAnother, selectManual, undoReplacement } from "@/common/utils/replace-invalid";
import { seedReview, reviewControl } from "@/components/sandbox-identity/review-data";
import { getReplacementParts, searchVideoPage } from "@/service/lyrics-align";
import { useLocalFavItemsStore as store } from "@/store/local-fav-items";
import { usePlaylistSession } from "@/store/playlist-session";

import { reviewFolderId as id, reviewVideo } from "../biu-align-server/src/lib/review-catalog";
import { createSandboxBilibiliServer } from "../scripts/sandbox-bilibili/server";

const align = vi.hoisted(() => vi.fn<(req: AlignRequest) => Promise<AlignResponse>>());
vi.mock("@/platform", () => ({ default: { getStore: vi.fn(), setStore: vi.fn(), alignRequest: align } }));
vi.mock("@/store/favorite", async () => {
  const { create } = await import("zustand");
  type F = { id: number; title: string; isLocal: boolean };
  return {
    useFavoritesStore: create<{ createdFavorites: F[]; addCreatedFavorite: (f: F) => void }>(set => ({
      createdFavorites: [],
      addCreatedFavorite: f => set({ createdFavorites: [f] }),
    })),
  };
});
it("十场景真实索引、假 B 站出站、手动确认和隔离重置", async () => {
  const server = createSandboxBilibiliServer().listen(0, "127.0.0.1");
  const dir = await mkdtemp(join(tmpdir(), "biu-sandbox-check-"));
  const argv = process.argv;
  try {
    if (!server.listening) await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw Error();
    const origin = "http://127.0.0.1:" + address.port;
    vi.stubEnv("JWT_SECRET", "test-only");
    vi.stubEnv("NODE_ENV", "development");
    process.argv = [...argv, "--mock"];
    const { AlignmentCache } = await import("../biu-align-server/src/lib/alignment-cache");
    const { SubmissionStore } = await import("../biu-align-server/src/lib/submissions");
    const { createReviewSandbox } = await import("../biu-align-server/src/lib/review-sandbox");
    const submissions = new SubmissionStore(dir),
      cache = new AlignmentCache(dir, "mock");
    await expect(createReviewSandbox("https://example.invalid", submissions, cache)).rejects.toThrow();
    const service = await createReviewSandbox(origin, submissions, cache);
    const send = globalThis.fetch;
    vi.stubGlobal("fetch", (path: string, init: RequestInit) => {
      if (path === "/__biu_sandbox/review") {
        if (init.method === "POST") service.reset();
        return send(origin + "/__sandbox/review", init);
      }
      if (!path.startsWith(origin + "/__host/")) throw Error("沙盒外请求 " + path);
      return send(path, init);
    });
    align.mockImplementation(async req => {
      const body = req.body as { groups: string[][]; keyword: string; page: number; bvid: string; cid: string };
      const mid = "900001";
      if (req.path === "/me") return { status: 200, data: { mid } };
      if (req.path === "/replacements/lookup") return { status: 200, data: await service.lookup(body.groups) };
      if (req.path === "/replacements/parts") return { status: 200, data: await service.parts(mid, body) };
      if (req.path === "/replacements/verify") return { status: 200, data: await service.verify(mid, body) };
      if (req.path === "/replacements/search")
        return { status: 200, data: await service.search(mid, body.keyword, body.page) };
      throw Error(req.path);
    });
    usePlaylistSession.setState({ mid: 900001, ready: true });
    const other = [{ type: 2, rid: 3, title: "不动这首", fav_time: 5 }];
    store.setState({ folderItems: { 1: other }, replaceLogs: {} });
    await seedReview();
    const logs = () => store.getState().replaceLogs[id];
    const entry = (i: number) => logs().find(l => l.id === String(reviewVideo(i, 0).aid))!;
    const items = () => store.getState().folderItems[id];
    expect(logs()).toHaveLength(10);
    expect(logs().filter(l => l.proposal)).toHaveLength(7);
    const before = items();
    expect(entry(2).proposal?.title).toContain("青花瓷");
    await findAnother(id, entry(2));
    expect(entry(2).proposal?.title).toContain("稻香");
    await findAnother(id, entry(1));
    expect(entry(1).proposal?.title).toContain("高清版");
    await findAnother(id, entry(4));
    expect(entry(4).proposal?.title).toContain("青花瓷");
    await expect(confirmReplacement(id, entry(8))).rejects.toThrow();
    expect(items()).toBe(before);
    expect(await reviewControl()).toMatchObject({ search: 0, detail: 0 });
    await reviewControl({ fault: "timeout" });
    await expect(confirmReplacement(id, entry(0))).rejects.toMatchObject({ code: "CHECK_UNKNOWN" });
    expect(await reviewControl()).toMatchObject({ detail: 1, fault: "normal" });
    await reviewControl({ fault: "429" });
    await expect(confirmReplacement(id, entry(0))).rejects.toThrow();
    expect(items()).toBe(before);
    expect(await confirmReplacement(id, entry(0))).toBe(true);
    expect(undoReplacement(id, entry(0))).toBe(true);
    expect(undoReplacement(id, entry(5))).toBe(true);
    expect(await confirmReplacement(id, entry(6))).toBe(true);
    expect(undoReplacement(id, entry(6))).toBe(true);
    expect(items()[6].bvid).toBe(reviewVideo(6, 0).bvid);
    await expect(confirmReplacement(id, entry(7))).rejects.toThrow();
    expect(entry(7).proposal).toBeUndefined();
    expect(await confirmReplacement(id, entry(9))).toBe(true);
    expect(items()[9]).toMatchObject({ page: 2, cid: String(reviewVideo(9, 1).cid) });
    const result = await searchVideoPage("夜曲", 1);
    const v = result.list[0];
    expect(selectManual(id, entry(3).original, { ...v, duration: 60, ownerName: v.author }, entry(3))).toBe(true);
    expect(items()[3].invalid).toBe(true);
    await reviewControl({ fault: "removed" });
    await expect(confirmReplacement(id, entry(3))).rejects.toThrow();
    expect(items()[3].invalid).toBe(true);
    expect(await reviewControl()).toMatchObject({ detail: 7, search: 1, fault: "normal" });
    await seedReview();
    expect(items()).toEqual(
      expect.arrayContaining([expect.objectContaining({ title: "周杰伦《夜曲》", invalid: true })]),
    );
    expect(store.getState().folderItems[1]).toBe(other);
    expect(await reviewControl()).toMatchObject({ detail: 0, search: 0 });
    const [album] = (await searchVideoPage("安静", 1)).list;
    const [op, ed] = await getReplacementParts(album);
    expect(op.partTitle).toContain("OP");
    expect(ed.partTitle).toContain("ED");
    expect(selectManual(id, entry(9).original, op, entry(9))).toBe(true);
    expect(await confirmReplacement(id, entry(9))).toBe(true);
    expect(items()[9]).toMatchObject({ rid: op.cid, cid: op.cid, page: 1, duration: 60, partTitle: "OP · 安静" });
    expect(items().some(i => i.cid === ed.cid)).toBe(false);
    expect(await reviewControl()).toMatchObject({ detail: 1, search: 1 });
    store.getState().addItem(id, other[0]);
    await expect(seedReview()).rejects.toThrow("非演示");
  } finally {
    process.argv = argv;
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    server.close();
    await rm(dir, { recursive: true, force: true });
  }
});
