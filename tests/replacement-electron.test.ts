// @vitest-environment node
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it, vi } from "vitest";
const app = vi.hoisted(() => ({ base: "" }));
vi.mock("electron", () => ({
  session: { defaultSession: { cookies: { get: async () => [{ value: "fixture" }] } } },
  BrowserWindow: {},
  dialog: {},
  ipcMain: {},
}));
vi.mock("../electron/store", () => ({ appSettingsStore: { get: () => ({ alignServerUrl: app.base }) } }));
import { alignRequest } from "../electron/ipc/lyrics-align";
it("桌面冷凭据不换证，热凭据只转发一次，过期和跳转不跟随", async () => {
  const paths: string[] = [];
  let status = 401;
  const server = createServer((req, res) => {
    paths.push(req.url!);
    res.writeHead(status, { Location: "/should-not-follow" });
    res.end("{}");
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw Error();
  app.base = "http://127.0.0.1:" + address.port;
  const post = (path: string) => alignRequest({ path, method: "POST", body: { groups: [] } });
  try {
    vi.stubEnv("BIU_ALIGN_TOKEN", "");
    expect((await post("/replacements/lookup")).status).toBe(401);
    expect((await post("/replacements/verify?bad=1")).status).toBe(400);
    expect(paths).toEqual([]);
    vi.stubEnv("BIU_ALIGN_TOKEN", "fixture");
    expect((await post("/replacements/lookup")).status).toBe(401);
    status = 302;
    expect((await post("/replacements/verify")).status).toBe(302);
    expect(paths).toEqual(["/replacements/lookup", "/replacements/verify"]);
  } finally {
    server.close();
    vi.unstubAllEnvs();
  }
});
