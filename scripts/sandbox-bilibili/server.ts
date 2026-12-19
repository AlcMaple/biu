// 本地「假 B 站」：沙盒里 BFF 和同步服务的所有外部请求都被改投到这里（见 web-server/sandbox-upstream.ts），
// 路径形如 /__host/<真实域名>/<真实路径>。按真实接口形状回数据，B 站之外的页面和状态机都是真代码。
// 设计见 docs/ideas/008-本地沙盒测试.md；由 scripts/sandbox.mjs 用 tsx 启动。
import { randomBytes } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import { pathToFileURL } from "node:url";

import type { ReviewStats } from "../../shared/sandbox";

import { reviewSongs, reviewVideos } from "../../biu-align-server/src/lib/review-catalog";
import {
  SANDBOX_AUDIO_SECONDS,
  SANDBOX_IDENTITIES,
  type SandboxFault,
  type SandboxIdentityId,
  type SandboxUpstreamState,
} from "../../shared/sandbox";
import { DEMO_FAV_MEDIA, DEMO_USER, DEMO_VIDEOS, offlineDemoResponse } from "../../src/common/offline-demo-fixtures";
import { sendSandboxAudio } from "./audio";
import { loadSandboxLocalSongs, sendSandboxLocalSong, type SandboxLocalSong } from "./local-songs";
import { sandboxNeteaseLyrics, sandboxNeteaseSearch } from "./lyrics";

const HOST_PREFIX = "/__host/";
const CONTROL_PREFIX = "/__sandbox/";

type SandboxVideo = (typeof DEMO_VIDEOS)[number];
type SandboxCatalog = { videos: SandboxVideo[]; localSongs?: SandboxLocalSong[]; mediaKey?: string };

function makeCatalog(localSongs?: SandboxLocalSong[]): SandboxCatalog {
  if (!localSongs) return { videos: DEMO_VIDEOS };
  return {
    localSongs,
    mediaKey: randomBytes(24).toString("hex"),
    videos: localSongs.map((song, index) => {
      const seconds = Math.round(song.duration);
      return {
        ...DEMO_VIDEOS[index],
        aid: song.aid,
        bvid: song.bvid,
        title: song.title,
        author: song.artist,
        durationSec: seconds,
        duration: `${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}`,
      };
    }),
  };
}

function visibleFolderAids(folder: Folder, catalog: SandboxCatalog) {
  if (!catalog.localSongs) return folder.aids;
  return folder.aids.flatMap(aid => {
    const current = catalog.videos.find(video => video.aid === aid);
    if (current) return [current.aid];
    const index = DEMO_VIDEOS.findIndex(video => video.aid === aid);
    return index >= 0 && catalog.videos[index] ? [catalog.videos[index].aid] : [];
  });
}

// ---------- 账号 ----------
// mid 是假的（900xxx），和真实 B 站无关；管理员 mid 要和 scripts/sandbox.mjs 的 ADMIN_MIDS 一致
interface Account {
  id: SandboxIdentityId;
  label: string;
  mid: number;
  vip: boolean;
}
const ACCOUNTS: Account[] = SANDBOX_IDENTITIES.filter(i => i.mid).map(i => ({
  id: i.id,
  label: i.label,
  mid: Number(i.mid),
  // B 用来看非会员（无法选高音质等）的分支
  vip: i.id !== "userB",
}));

// SESSDATA 编进 mid，假服务重启后 BFF 里落盘的会话仍然认得；退出登录的 token 进黑名单
const revoked = new Set<string>();
const sessdataFor = (mid: number) => `sandbox_${mid}_${randomBytes(8).toString("hex")}`;
function accountFromCookie(cookie: string | undefined): Account | undefined {
  const value = cookie
    ?.split(";")
    .map(part => part.trim())
    .find(part => part.startsWith("SESSDATA="))
    ?.slice("SESSDATA=".length);
  if (!value || revoked.has(value)) return undefined;
  const mid = Number(value.match(/^sandbox_(\d+)_/)?.[1]);
  return ACCOUNTS.find(a => a.mid === mid);
}

function userOf(account: Account) {
  return {
    ...DEMO_USER,
    mid: account.mid,
    uname: `沙盒${account.label}`,
    vipStatus: account.vip ? 1 : 0,
    vipType: account.vip ? 2 : 0,
    vip_label: { ...DEMO_USER.vip_label, text: account.vip ? "年度大会员" : "" },
    wallet: { ...DEMO_USER.wallet, mid: account.mid },
  };
}

// ---------- 收藏夹（按账号分开，存在内存里；重启假服务恢复初始状态） ----------
interface Folder {
  id: number;
  title: string;
  aids: number[];
}
const allAids = DEMO_VIDEOS.map(v => v.aid);
const folders = new Map<number, Folder[]>([
  [
    900001,
    [
      { id: 101, title: "默认收藏夹", aids: allAids },
      { id: 102, title: "A 的通勤歌单", aids: allAids.slice(0, 5) },
    ],
  ],
  [900002, [{ id: 501, title: "默认收藏夹", aids: allAids.slice(8) }]],
  [900009, [{ id: 901, title: "默认收藏夹", aids: allAids.slice(0, 6) }]],
]);
const folderOf = (id: number) => [...folders.values()].flat().find(f => f.id === id);
const ownerOf = (id: number) => [...folders.entries()].find(([, list]) => list.some(f => f.id === id))?.[0];

// ---------- 故障开关 ----------
// match 是对「域名+路径」的子串匹配；kind 对应真实里出现过的几种失败（见 AGENTS.md 网络请求一节）
const review: ReviewStats = { search: 0, detail: 0, detect: 0, fault: "normal" };
const state: SandboxUpstreamState = {
  faults: [] as SandboxFault[],
  // playurl 主地址给 PCDN（mcdn），模拟「能拿到流但播不动」
  pcdn: false,
  // fav/resource/list 的 cnt_info.play 全给 0，模拟收藏夹接口播放量为 0 的事故
  zeroPlay: false,
};
// 二维码：auth_code → 被哪个账号确认
const qrcodes = new Map<string, { account?: Account; expiresAt: number }>();

// ---------- 工具 ----------
const base = (data: unknown) => ({ code: 0, message: "0", ttl: 1, data });
function sendJson(response: ServerResponse, status: number, payload: unknown, headers: Record<string, string> = {}) {
  const body = Buffer.from(JSON.stringify(payload));
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.length),
    "Cache-Control": "no-store",
    ...headers,
  });
  response.end(body);
}
async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}
function formOrJson(raw: string, contentType: string | undefined): Record<string, string> {
  if (!raw) return {};
  if (contentType?.includes("json")) return JSON.parse(raw) as Record<string, string>;
  return Object.fromEntries(new URLSearchParams(raw));
}

// ---------- B 站接口 ----------
const mediaOf = (aid: number, catalog: SandboxCatalog) => {
  const index = catalog.videos.findIndex(video => video.aid === aid);
  const video = catalog.videos[index];
  const original = catalog.localSongs ? DEMO_FAV_MEDIA[index] : DEMO_FAV_MEDIA.find(m => m.id === aid);
  if (!original || !video) throw new Error("沙盒歌曲不存在");
  const media = catalog.localSongs
    ? {
        ...original,
        id: video.aid,
        bvid: video.bvid,
        bv_id: video.bvid,
        title: video.title,
        intro: video.title,
        duration: video.durationSec,
        upper: { ...original.upper, name: video.author },
      }
    : original;
  return state.zeroPlay ? { ...media, cnt_info: { ...media.cnt_info, play: 0 } } : media;
};
function folderInfo(folder: Folder, mid: number, catalog: SandboxCatalog) {
  const user = userOf(ACCOUNTS.find(a => a.mid === mid)!);
  const aids = visibleFolderAids(folder, catalog);
  return {
    id: folder.id,
    fid: folder.id,
    mid,
    attr: folder.id % 100 === 1 ? 0 : 22,
    title: folder.title,
    cover: catalog.videos.find(v => v.aid === aids[0])?.pic ?? "",
    upper: {
      mid,
      name: user.uname,
      face: user.face,
      followed: false,
      vip_type: user.vipType,
      vip_statue: user.vipStatus,
    },
    cover_type: 2,
    cnt_info: { collect: 0, play: 0, thumb_up: 0, share: 0 },
    type: 11,
    intro: "",
    ctime: 0,
    mtime: 0,
    state: 0,
    fav_state: 0,
    like_state: 0,
    media_count: aids.length,
  };
}

// 播放地址用真实形状的 UPOS 域名：BFF 的媒体放行名单、token 改写都照真实流程走，出站时才改投回本机
const sandboxMediaPath = (song: number, mediaKey?: string) =>
  `/upgcxcode/sandbox/${mediaKey ? `${mediaKey}/` : ""}${song}.m4s`;
const uposUrl = (song: number, mediaKey?: string) =>
  `https://upos-sz-mirrorcos.bilivideo.com${sandboxMediaPath(song, mediaKey)}?deadline=${Math.floor(Date.now() / 1000) + 86_400}&os=cos`;
const pcdnUrl = (song: number, mediaKey?: string) =>
  `https://xy1x2x3x4xy.mcdn.bilivideo.cn:4483${sandboxMediaPath(song, mediaKey)}?deadline=${Math.floor(Date.now() / 1000) + 86_400}`;

function videoOf(params: URLSearchParams, catalog: SandboxCatalog) {
  const bvid = params.get("bvid");
  const aid = Number(params.get("aid") ?? params.get("avid"));
  return (
    catalog.videos.find(v => v.bvid === bvid || v.aid === aid) ?? (catalog.localSongs ? undefined : DEMO_VIDEOS[0])
  );
}

const omittedDemoVideo = Symbol("omitted-demo-video");

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

function localizeDemoResponse(value: unknown, catalog: SandboxCatalog): unknown {
  if (Array.isArray(value)) {
    return value.map(item => localizeDemoResponse(item, catalog)).filter(item => item !== omittedDemoVideo);
  }
  if (!value || typeof value !== "object") return value;
  const input = value as Record<string, unknown>;
  const related = asRecord(input.related_archive);
  const history = asRecord(input.history);
  const basic = asRecord(input.basic);
  const modules = asRecord(input.modules);
  const dynamic = asRecord(modules?.module_dynamic);
  const major = asRecord(dynamic?.major);
  const archive = asRecord(major?.archive);
  const index = DEMO_VIDEOS.findIndex(
    video =>
      [input.bvid, input.bv_id, related?.bvid, history?.bvid, archive?.bvid].includes(video.bvid) ||
      [input.aid, input.music_id, input.id, input.oid, input.rid_str, basic?.rid_str].some(
        id => id !== undefined && String(id) === String(video.aid),
      ),
  );
  if (index >= catalog.videos.length) return omittedDemoVideo;
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(input)) {
    const converted = localizeDemoResponse(item, catalog);
    if (converted !== omittedDemoVideo) output[key] = converted;
  }
  if (index < 0) return output;
  const original = DEMO_VIDEOS[index];
  const video = catalog.videos[index];
  for (const key of ["bvid", "bv_id"]) if (output[key] === original.bvid) output[key] = video.bvid;
  for (const key of ["aid", "id", "music_id", "oid", "rid_str"]) {
    if (String(output[key]) === String(original.aid)) {
      output[key] = typeof output[key] === "string" ? String(video.aid) : video.aid;
    }
  }
  if ("cid" in output) {
    output.cid = typeof output.cid === "string" ? String(video.aid + 10) : video.aid + 10;
  }
  for (const key of ["title", "music_title", "archive_title"]) if (key in output) output[key] = video.title;
  if (output.name === original.title) output.name = video.title;
  if ("duration" in output) output.duration = typeof output.duration === "string" ? video.duration : video.durationSec;
  if ("durationSec" in output) output.durationSec = video.durationSec;
  if ("duration_text" in output) output.duration_text = video.duration;
  if (typeof output.author === "string") output.author = video.author;
  for (const key of ["author", "upper", "owner"]) {
    const person = output[key];
    if (person && typeof person === "object" && "name" in person) {
      output[key] = { ...person, name: video.author };
    }
  }
  if (typeof output.username === "string") output.username = video.author;
  if (typeof output.author_name === "string") output.author_name = video.author;
  if (typeof output.intro === "string") output.intro = video.title;
  if (typeof output.link === "string") output.link = `https://www.bilibili.com/video/${video.bvid}`;
  if (typeof output.uri === "string") output.uri = `https://www.bilibili.com/video/${video.bvid}`;
  if (typeof output.id_str === "string" && output.id_str === `demo-dyn-${original.aid}`) {
    output.id_str = `sandbox-local-${video.aid}`;
  }
  const localizedModules = asRecord(output.modules);
  const moduleAuthor = asRecord(localizedModules?.module_author);
  if (localizedModules && moduleAuthor) localizedModules.module_author = { ...moduleAuthor, name: video.author };
  return output;
}

async function handleApi(
  path: string,
  params: URLSearchParams,
  request: IncomingMessage,
  response: ServerResponse,
  catalog: SandboxCatalog,
) {
  const account = accountFromCookie(request.headers.cookie);
  const method = request.method ?? "GET";
  const body = method === "POST" ? formOrJson(await readBody(request), request.headers["content-type"]) : {};

  if (path === "/x/web-interface/nav") {
    if (!account)
      return sendJson(response, 200, {
        code: -101,
        message: "账号未登录",
        ttl: 1,
        data: { isLogin: false, wbi_img: DEMO_USER.wbi_img },
      });
    return sendJson(response, 200, base(userOf(account)));
  }

  if (catalog.localSongs && path.includes("wbi/search/type") && params.get("search_type") !== "bili_user") {
    const keywords = (params.get("keyword") ?? "").toLowerCase().trim().split(/\s+/).filter(Boolean);
    const result = catalog.videos.filter(video => {
      const text = `${video.title} ${video.author}`.toLowerCase();
      return keywords.every(keyword => text.includes(keyword));
    });
    return sendJson(
      response,
      200,
      base({
        seid: "sandbox-local",
        page: 1,
        pagesize: 20,
        numResults: result.length,
        numPages: result.length ? 1 : 0,
        result,
        suggest_keyword: "",
      }),
    );
  }
  if (catalog.localSongs && path.includes("main/suggest")) {
    return sendJson(response, 200, {
      code: 0,
      result: { tag: catalog.videos.map(video => ({ value: video.title, name: video.title })) },
    });
  }

  if (path.startsWith("/x/v3/fav/")) {
    const needLogin = path.includes("/resource/deal") || path.includes("/folder/created/list-all");
    if (needLogin && !account) return sendJson(response, 200, { code: -101, message: "账号未登录", ttl: 1 });

    if (path.includes("folder/created/list")) {
      const upMid = Number(params.get("up_mid")) || account?.mid || 0;
      const list = (folders.get(upMid) ?? []).map(f => folderInfo(f, upMid, catalog));
      const rid = Number(params.get("rid"));
      const withState = rid
        ? list.map(f => ({ ...f, fav_state: visibleFolderAids(folderOf(f.id)!, catalog).includes(rid) ? 1 : 0 }))
        : list;
      return sendJson(response, 200, base({ count: list.length, list: withState, has_more: false }));
    }
    if (path.includes("folder/collected/list")) return sendJson(response, 200, base({ count: 0, list: [] }));
    if (path.includes("folder/info")) {
      const folder = folderOf(Number(params.get("media_id")));
      if (!folder) return sendJson(response, 200, { code: -404, message: "啥都木有", ttl: 1 });
      return sendJson(response, 200, base(folderInfo(folder, ownerOf(folder.id)!, catalog)));
    }
    if (path.includes("resource/list")) {
      const folder = folderOf(Number(params.get("media_id")));
      if (!folder) return sendJson(response, 200, { code: -404, message: "啥都木有", ttl: 1 });
      const ps = Number(params.get("ps")) || 20;
      const pn = Number(params.get("pn")) || 1;
      const aids = visibleFolderAids(folder, catalog);
      const page = aids.slice((pn - 1) * ps, pn * ps);
      return sendJson(
        response,
        200,
        base({
          info: folderInfo(folder, ownerOf(folder.id)!, catalog),
          medias: page.map(aid => mediaOf(aid, catalog)),
          has_more: pn * ps < aids.length,
          ttl: Math.floor(Date.now() / 1000),
        }),
      );
    }
    if (path.includes("resource/ids")) {
      const folder = folderOf(Number(params.get("media_id")));
      const aids = folder ? visibleFolderAids(folder, catalog) : [];
      const ids = aids.map(aid => mediaOf(aid, catalog)).map(m => ({ id: m.id, type: 2, bv_id: m.bvid, bvid: m.bvid }));
      return sendJson(response, 200, base(ids));
    }
    if (path.includes("resource/deal")) {
      const rid = Number(body.rid);
      if (catalog.localSongs && !catalog.videos.some(video => video.aid === rid)) {
        return sendJson(response, 404, { code: -404, message: "沙盒歌曲不存在", ttl: 1 });
      }
      const own = folders.get(account!.mid) ?? [];
      const split = (value?: string) => (value ? value.split(",").map(Number) : []);
      for (const id of split(body.add_media_ids)) {
        const folder = own.find(f => f.id === id);
        if (folder && !visibleFolderAids(folder, catalog).includes(rid)) folder.aids.unshift(rid);
      }
      for (const id of split(body.del_media_ids)) {
        const folder = own.find(f => f.id === id);
        if (folder) {
          folder.aids = folder.aids.filter(aid => visibleFolderAids({ ...folder, aids: [aid] }, catalog)[0] !== rid);
        }
      }
      return sendJson(response, 200, base({ prompt: false }));
    }
  }

  if (path.includes("player/pagelist") || path.includes("web-interface/view")) {
    const fixture = reviewVideos.find(v => v.bvid === params.get("bvid") || v.aid === Number(params.get("aid")));
    if (fixture)
      return sendJson(
        response,
        200,
        base(path.includes("pagelist") ? fixture.pages : { ...fixture, stat: { view: 100 }, pic: "" }),
      );
    const item = videoOf(params, catalog);
    if (!item) return sendJson(response, 404, { code: -404, message: "沙盒歌曲不存在", ttl: 1 });
    const duration = catalog.localSongs ? item.durationSec : SANDBOX_AUDIO_SECONDS;
    const pages = [{ cid: item.aid + 10, page: 1, part: "正片", duration, first_frame: item.pic }];
    if (path.includes("player/pagelist")) return sendJson(response, 200, base(pages));
    return sendJson(
      response,
      200,
      base({
        aid: item.aid,
        bvid: item.bvid,
        title: item.title,
        pic: item.pic,
        duration,
        owner: { mid: item.mid, name: item.author, face: item.pic },
        stat: { view: item.play },
        pages,
      }),
    );
  }

  if (path.includes("player/wbi/playurl") || path === "/x/player/playurl") {
    const review = reviewVideos.find(
      v => v.bvid === params.get("bvid") && v.pages.some(p => String(p.cid) === params.get("cid")),
    );
    const item = review ?? videoOf(params, catalog);
    if (!item) return sendJson(response, 404, { code: -404, message: "沙盒歌曲不存在", ttl: 1 });
    const localSong = review ? undefined : catalog.localSongs?.find(song => song.aid === item.aid);
    const duration = localSong?.duration ?? SANDBOX_AUDIO_SECONDS;
    const variant = review
      ? (review.song + review.version + review.pages.findIndex(p => String(p.cid) === params.get("cid"))) % 3
      : item.aid;
    const mediaKey = review ? "review" : catalog.mediaKey;
    const upos = uposUrl(variant, mediaKey);
    const primary = state.pcdn ? pcdnUrl(variant, mediaKey) : upos;
    const backup = state.pcdn ? [upos] : [];
    return sendJson(
      response,
      200,
      base({
        quality: 64,
        format: "mp4",
        timelength: Math.round(duration * 1000),
        dash: {
          duration,
          video: [],
          audio: [
            {
              id: 30280,
              baseUrl: primary,
              base_url: primary,
              backupUrl: backup,
              backup_url: backup,
              bandwidth: 352_800,
              mimeType: localSong?.mime ?? "audio/wav",
              mime_type: localSong?.mime ?? "audio/wav",
              codecs: localSong?.codec ?? "pcm_s16le",
            },
          ],
        },
      }),
    );
  }

  // 本机模式要同步替换列表引用，避免展示一首歌却播放另一首。
  const result = offlineDemoResponse({ url: path, method, params: Object.fromEntries(params), data: body });
  return sendJson(response, 200, catalog.localSongs ? localizeDemoResponse(result, catalog) : result);
}

async function handlePassport(path: string, request: IncomingMessage, response: ServerResponse) {
  const body = formOrJson(await readBody(request), request.headers["content-type"]);

  if (path === "/x/passport-tv-login/qrcode/auth_code") {
    const authCode = randomBytes(16).toString("hex");
    qrcodes.set(authCode, { expiresAt: Date.now() + 180_000 });
    return sendJson(
      response,
      200,
      base({
        url: `http://${request.headers.host}${CONTROL_PREFIX}confirm?auth_code=${authCode}`,
        auth_code: authCode,
      }),
    );
  }
  if (path === "/x/passport-tv-login/qrcode/poll") {
    const entry = qrcodes.get(body.auth_code ?? "");
    if (!entry || entry.expiresAt < Date.now())
      return sendJson(response, 200, { code: 86038, message: "二维码已失效" });
    if (!entry.account) return sendJson(response, 200, { code: 86039, message: "二维码尚未确认" });
    qrcodes.delete(body.auth_code!);
    const { mid } = entry.account;
    const expires = Math.floor(Date.now() / 1000) + 180 * 86_400;
    return sendJson(
      response,
      200,
      base({
        mid,
        refresh_token: randomBytes(16).toString("hex"),
        cookie_info: {
          cookies: [
            { name: "SESSDATA", value: sessdataFor(mid), expires },
            { name: "bili_jct", value: randomBytes(16).toString("hex"), expires },
            { name: "DedeUserID", value: String(mid), expires },
          ],
        },
      }),
    );
  }
  if (path === "/x/passport-login/web/cookie/info") return sendJson(response, 200, base({ refresh: false }));
  if (path === "/login/exit/v2") {
    const sessdata = request.headers.cookie?.match(/SESSDATA=([^;]+)/)?.[1];
    if (sessdata) revoked.add(sessdata);
    return sendJson(response, 200, base({ redirectUrl: "https://www.bilibili.com" }));
  }
  // 短信登录要过极验验证码（第三方组件，前端直接加载它的脚本），本机造不出来：明确报错而不是空转
  if (path.startsWith("/x/passport-login/")) {
    return sendJson(response, 200, { code: -400, message: "沙盒不支持短信登录，请用扫码登录或沙盒菜单切换身份" });
  }
  return sendJson(response, 404, { code: -404, message: `假 B 站没有实现 ${path}` });
}

// ---------- 控制面（只在本机，给沙盒菜单和扫码确认页用） ----------
const confirmPage = (authCode: string) => `<!doctype html><meta charset="utf-8"><title>沙盒扫码确认</title>
<style>body{font:15px -apple-system,'PingFang SC',sans-serif;background:#17181a;color:#eee;display:grid;place-items:center;height:100vh;margin:0}
button{display:block;width:220px;margin:10px 0;padding:10px;border:0;border-radius:8px;background:#fb7299;color:#fff;font-size:15px;cursor:pointer}</style>
<div><p>用哪个沙盒账号确认这次登录？</p>
${ACCOUNTS.map(a => `<form method="post"><input type="hidden" name="auth_code" value="${authCode}"><input type="hidden" name="account" value="${a.id}"><button>${a.label}</button></form>`).join("")}
</div>`;

async function handleControl(
  path: string,
  params: URLSearchParams,
  request: IncomingMessage,
  response: ServerResponse,
) {
  if (path === "confirm") {
    const authCode = params.get("auth_code") ?? "";
    if (request.method === "POST") {
      const body = formOrJson(await readBody(request), request.headers["content-type"]);
      const ok = approve(body.auth_code ?? authCode, body.account as SandboxIdentityId);
      response.writeHead(ok ? 200 : 410, { "Content-Type": "text/html; charset=utf-8" });
      response.end(
        `<!doctype html><meta charset="utf-8"><p style="font:15px sans-serif">${ok ? "已确认，回到 Biu 页面即可" : "二维码已失效"}</p>`,
      );
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.end(confirmPage(authCode.replace(/[^0-9a-f]/g, "")));
    return;
  }
  if (path === "approve" && request.method === "POST") {
    const body = formOrJson(await readBody(request), "application/json");
    const ok = approve(body.authCode, body.account as SandboxIdentityId);
    return sendJson(response, ok ? 200 : 410, ok ? { ok } : { ok, message: "二维码已失效" });
  }
  if (path === "review") {
    if (request.method === "POST") {
      const payload = JSON.parse(await readBody(request)) as Partial<ReviewStats> & { clear?: boolean };
      if (payload.clear) Object.assign(review, { search: 0, detail: 0, detect: 0, fault: "normal" });
      if (payload.fault && ["normal", "removed", "429", "timeout"].includes(payload.fault))
        review.fault = payload.fault;
    }
    return sendJson(response, 200, review);
  }
  if (path === "state") {
    if (request.method === "POST") {
      const next = JSON.parse((await readBody(request)) || "{}") as Partial<SandboxUpstreamState>;
      if (Array.isArray(next.faults)) state.faults = next.faults.filter(f => f.match && f.kind);
      if (typeof next.pcdn === "boolean") state.pcdn = next.pcdn;
      if (typeof next.zeroPlay === "boolean") state.zeroPlay = next.zeroPlay;
    }
    return sendJson(response, 200, state);
  }
  return sendJson(response, 404, { message: "unknown sandbox control" });
}

function approve(authCode: string | undefined, accountId: SandboxIdentityId) {
  const entry = authCode ? qrcodes.get(authCode) : undefined;
  const account = ACCOUNTS.find(a => a.id === accountId);
  if (!entry || !account || entry.expiresAt < Date.now()) return false;
  entry.account = account;
  return true;
}

// ---------- 入口 ----------
async function applyFault(target: string, response: ServerResponse) {
  const fault = state.faults.find(f => target.includes(f.match));
  if (!fault) return false;
  switch (fault.kind) {
    case "412":
      // B 站风控拦截是 HTTP 412 + HTML 页面
      response.writeHead(412, { "Content-Type": "text/html; charset=utf-8" });
      response.end(
        "<html><body>The request was rejected because of the bilibili security control policy.</body></html>",
      );
      return true;
    case "429":
      sendJson(response, 429, { code: -509, message: "请求过于频繁，请稍后再试" }, { "Retry-After": "30" });
      return true;
    case "500":
      sendJson(response, 500, { code: -500, message: "服务器错误" });
      return true;
    case "timeout":
      // 不回任何东西，等 BFF 自己超时（30 s）
      return true;
    case "reset":
      response.socket?.destroy();
      return true;
  }
}

export const createSandboxBilibiliServer = (options: { musicManifest?: string } = {}) => {
  const manifest = options.musicManifest ?? process.env.BIU_SANDBOX_MUSIC_MANIFEST;
  const catalog = makeCatalog(manifest ? loadSandboxLocalSongs(manifest) : undefined);
  return http.createServer((request, response) => {
    void (async () => {
      if (catalog.localSongs) {
        const host = request.headers.host?.toLowerCase();
        const port = request.socket.localPort;
        if (!port || (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`)) {
          return sendJson(response, 403, { code: -403, message: "沙盒仅接受本机访问" });
        }
      }
      const url = new URL(request.url ?? "/", "http://sandbox.local");
      if (url.pathname.startsWith(CONTROL_PREFIX)) {
        return handleControl(url.pathname.slice(CONTROL_PREFIX.length), url.searchParams, request, response);
      }
      if (!url.pathname.startsWith(HOST_PREFIX)) return sendJson(response, 404, { message: "not a sandbox upstream" });
      const rest = url.pathname.slice(HOST_PREFIX.length);
      const slash = rest.indexOf("/");
      const host = slash < 0 ? rest : rest.slice(0, slash);
      const path = slash < 0 ? "/" : rest.slice(slash);
      if (request.headers["x-biu-review"] === "1") {
        if (path === "/x/web-interface/search/type") review.search++;
        else if (path === "/x/web-interface/view") review.detail++;
        else return sendJson(response, 404, { code: -404 });
        const fault = review.fault;
        if (fault !== "removed" || path === "/x/web-interface/view") review.fault = "normal";
        if (fault === "429") return sendJson(response, 429, { code: -412 });
        if (fault === "timeout") return;
        if (fault === "removed" && path === "/x/web-interface/view") return sendJson(response, 200, { code: 62002 });
        if (path === "/x/web-interface/search/type") {
          const kw = url.searchParams.get("keyword") ?? "";
          const page = Number(url.searchParams.get("page"));
          const result = reviewVideos
            .filter(
              v => v.version === (page === 1 ? 4 : 5) && (kw.includes(reviewSongs[v.song]) || v.title.includes(kw)),
            )
            .map(v => ({
              aid: v.aid,
              bvid: v.bvid,
              title: v.title,
              author: v.owner.name,
              duration: v.pages.length > 1 ? "1:55" : "1:00",
            }));
          return sendJson(response, 200, base({ result, numPages: 2 }));
        }
        const v = reviewVideos.find(v => v.bvid === url.searchParams.get("bvid"));
        if (!v || (v.song === 7 && v.version === 1)) return sendJson(response, 200, { code: 62002 });
        return sendJson(response, 200, base(v));
      }
      if (path === "/x/v3/fav/resource/infos") {
        const ids = (url.searchParams.get("resources") ?? "").split(",").map(t => Number(t.split(":")[0]));
        const selected = reviewVideos.filter(v => ids.includes(v.aid));
        if (selected.length) {
          review.detect++;
          return sendJson(
            response,
            200,
            base(
              selected.map(v => ({
                id: v.aid,
                type: 2,
                attr: v.version === 0 || (v.song === 6 && v.version === 1) ? 1 : 0,
                duration: v.duration,
              })),
            ),
          );
        }
      }
      if (await applyFault(`${host}${path}`, response)) return;

      if (host === "api.bilibili.com" || host === "www.bilibili.com" || host === "s.search.bilibili.com") {
        return handleApi(path, url.searchParams, request, response, catalog);
      }
      if (host === "passport.bilibili.com") return handlePassport(path, request, response);
      if (/^upos-[a-z0-9-]+\.bilivideo\.com$/.test(host)) {
        // 试听用的合成音与本机歌曲分开寻址，不能把分集序号当作本机文件标识。
        const preview = /^\/upgcxcode\/sandbox\/review\/([012])\.m4s$/.exec(path);
        if (preview) return sendSandboxAudio(Number(preview[1]), request.headers.range, response);
        if (catalog.localSongs) {
          const match = /^\/upgcxcode\/sandbox\/([a-f0-9]{48})\/(\d+)\.m4s$/.exec(path);
          if (!match || match[1] !== catalog.mediaKey) {
            return sendJson(response, 404, { code: -404, message: "沙盒歌曲不存在" });
          }
          const song = Number(match[2]);
          const localSong = catalog.localSongs.find(item => item.aid === song);
          if (!localSong) return sendJson(response, 404, { code: -404, message: "沙盒歌曲不存在" });
          return sendSandboxLocalSong(localSong, request.headers.range, request.method, response);
        }
        const song = Number(path.match(/\/(\d+)\.m4s$/)?.[1]) || 0;
        return sendSandboxAudio(song, request.headers.range, response);
      }
      // PCDN 节点：连上了但一直不出数据，和真实「卡死」一样
      if (host.endsWith(".mcdn.bilivideo.cn")) return;
      if (host === "interface.music.163.com") {
        if (catalog.localSongs) return sendJson(response, 200, { code: 200, result: { songs: [] } });
        if (path === "/api/search/get")
          return sendJson(response, 200, sandboxNeteaseSearch(url.searchParams.get("s") ?? ""));
        if (path === "/api/song/lyric")
          return sendJson(response, 200, sandboxNeteaseLyrics(Number(url.searchParams.get("id"))));
        return sendJson(response, 200, { code: 200, result: {} });
      }
      if (host === "lrclib.net") return sendJson(response, 200, []);
      sendJson(response, 404, { code: -404, message: `假 B 站没有实现 ${host}${path}` });
    })().catch(error => {
      console.error("[sandbox-bilibili]", error);
      if (!response.headersSent) sendJson(response, 500, { code: -500, message: String(error) });
    });
  });
};

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 3010);
  createSandboxBilibiliServer().listen(port, "127.0.0.1", () => {
    console.log(`[sandbox-bilibili] 假 B 站 http://127.0.0.1:${port}`);
  });
}
