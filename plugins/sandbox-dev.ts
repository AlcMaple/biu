import type { RequestHandler } from "@rsbuild/core";

import { SANDBOX_CONTROL_ROOT } from "../shared/sandbox";

// 本地沙盒的 dev 中间件（只在 BIU_TARGET=sandbox 时挂载，由 scripts/sandbox.mjs 启动）：
// 把页面里沙盒菜单的操作转给本机假 B 站的控制面。只认固定路径、固定目标，不是通用代理
const ROUTES: Record<string, string[]> = {
  review: ["GET", "POST"],
  music: ["GET", "POST"],
  approve: ["POST"],
  state: ["GET", "POST"],
};

export function createSandboxMiddleware(): RequestHandler {
  const origin = process.env.BIU_SANDBOX_UPSTREAM_ORIGIN;
  if (!origin) throw new Error("沙盒要用 `pnpm sandbox` 启动：它会一起起假 B 站、同步和对齐服务");

  return (request, response, next) => {
    const url = new URL(request.url ?? "/", "http://sandbox.local");
    if (!url.pathname.startsWith(`${SANDBOX_CONTROL_ROOT}/`)) return next();
    const name = url.pathname.slice(SANDBOX_CONTROL_ROOT.length + 1);
    const method = request.method ?? "GET";
    if (!ROUTES[name]?.includes(method)) {
      response.statusCode = 404;
      response.end();
      return;
    }
    const musicKey = process.env.BIU_SANDBOX_MUSIC_KEY;
    if (name === "music") {
      const host = request.headers.host;
      const port = request.socket.localPort;
      const local = host === "localhost:" + port || host === "127.0.0.1:" + port;
      const sameOrigin = request.headers.origin === "http://" + host;
      if (
        !musicKey ||
        !local ||
        (method === "POST" && (!sameOrigin || request.headers["content-type"] !== "application/json"))
      ) {
        response.writeHead(403, { "Cache-Control": "no-store" });
        response.end();
        return;
      }
    }
    void (async () => {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (name === "music" && size > 128) {
          response.writeHead(413, { "Cache-Control": "no-store" });
          response.end();
          return;
        }
        chunks.push(chunk as Buffer);
      }
      if (name === "review" && method === "POST") {
        if (
          request.headers["sec-fetch-site"] === "cross-site" ||
          !request.headers["content-type"]?.startsWith("application/json")
        ) {
          response.statusCode = 403;
          response.end();
          return;
        }
        const origin = process.env.BIU_ALIGN_INTERNAL_ORIGIN;
        if (!origin || !/^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) throw Error("缺少本机对齐沙盒");
        const reset = await fetch(origin + "/__sandbox/review-reset", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: "{}",
          redirect: "error",
        });
        await reset.body?.cancel();
        if (!reset.ok) throw Error("重置核验缓存失败");
      }
      const upstream = await fetch(new URL(`/__sandbox/${name}`, origin), {
        method,
        redirect: "error",
        headers: {
          "Content-Type": "application/json",
          ...(name === "music" && musicKey ? { "x-biu-music-key": musicKey } : {}),
        },
        body: method === "POST" ? Buffer.concat(chunks) : undefined,
      });
      response.statusCode = upstream.status;
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      response.setHeader("Cache-Control", "no-store");
      response.end(Buffer.from(await upstream.arrayBuffer()));
    })().catch(error => {
      response.statusCode = 502;
      response.setHeader("Content-Type", "application/json; charset=utf-8");
      response.end(JSON.stringify({ ok: false, message: `连不上本机假 B 站：${String(error)}` }));
    });
  };
}
