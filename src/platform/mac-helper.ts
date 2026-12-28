import { canUseHelper, helperSite, type Pair, saveHelperPair } from "./mac-helper-store";

const endpoint = "http://127.0.0.1:38491/v1";
const algorithm = { name: "ECDSA", namedCurve: "P-256" };
const signing = { name: "ECDSA", hash: "SHA-256" };
const bytes = (s: string) => new TextEncoder().encode(s);
const encode = (b: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(b)));
const decode = (s: string) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
const messages: Record<string, string> = {
  permission: "未获得系统录音权限，请在 Mac 隐私设置中允许 Biu Mac 识曲助手录制系统音频。",
  quiet: "没有收到系统声音，请检查音乐播放和助手的系统录音权限。",
  busy: "助手正在配对或另一页面正在识曲，请先结束。",
  device: "输出设备已切换或中断，请重新识别。",
  audio: "系统音频格式异常，请检查输出设备后重试。",
  timeout: "助手连接超时，本次识曲已停止。",
  stopped: "已从菜单栏停止识曲。",
  rejected: "本次连接已取消或配对码已过期，请从菜单栏重新连接。",
  fingerprint: "助手未能生成音频指纹，请更新助手后重试。",
  keychain: "请解锁 Mac 钥匙串并重新连接助手。",
  identity: "配对已失效或助手版本不匹配，请从菜单栏重新连接。",
  unavailable: "未连上 Biu Mac 识曲助手，请打开助手并允许浏览器访问本机。",
  storage: "浏览器未能保存配对，请允许此网站使用本机存储后重新连接。",
  gesture: "请回到 Biu 网页，点击「系统音频」开始识曲。",
};

export class HelperError extends Error {
  constructor(readonly code: string) {
    super(messages[code] ?? messages.unavailable);
  }
}

export function helperMessage(e: unknown) {
  return e instanceof HelperError ? e.message : messages.unavailable;
}

type Reply = { kind: string; data: Record<string, unknown> };
type Ticket = { id: string; nonce: string; seq: number };
function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

async function verify(line: string, ticket: Ticket, i: number, key: CryptoKey): Promise<Reply> {
  try {
    if (line.length > 65536) throw new HelperError("identity");
    const raw = JSON.parse(line);
    if (
      !object(raw) ||
      typeof raw.payload !== "string" ||
      typeof raw.signature !== "string" ||
      !(await crypto.subtle.verify(signing, key, decode(raw.signature), bytes(raw.payload)))
    )
      throw new HelperError("identity");
    const response = JSON.parse(raw.payload);
    if (
      object(response) &&
      response.origin === helperSite &&
      response.v === 1 &&
      response.id === ticket.id &&
      response.nonce === ticket.nonce &&
      response.seq === ticket.seq &&
      response.i === i &&
      typeof response.kind === "string" &&
      object(response.data)
    )
      return { kind: response.kind, data: response.data };
  } catch {
    throw new HelperError("identity");
  }
  throw new HelperError("identity");
}

async function request(
  pair: Pair,
  id: string,
  action: string,
  seq: number,
  signal: AbortSignal,
  extra: Record<string, string> = {},
) {
  if (!canUseHelper()) throw new HelperError("unavailable");
  const ticket = { id, seq, nonce: crypto.randomUUID() };
  const payload = JSON.stringify({ v: 1, origin: helperSite, ...ticket, action, time: Date.now(), ...extra });
  const signature = encode(await crypto.subtle.sign(signing, pair.privateKey, bytes(payload)));
  signal.throwIfAborted();
  const response = await fetch(endpoint, {
    method: "POST",
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
    referrerPolicy: "no-referrer",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ payload, signature }),
    signal,
    keepalive: action === "stop",
  });
  if (!response.ok || !response.body) throw new HelperError("identity");
  return { ticket, stream: response.body };
}

async function* events(pair: Pair, req: Awaited<ReturnType<typeof request>>) {
  const reader = req.stream.getReader();
  let data = "",
    index = 0;
  const decoder = new TextDecoder();
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      data += decoder.decode(chunk.value, { stream: true });
      let split = data.indexOf("\n");
      while (split !== -1) {
        if (++index > 50) throw new HelperError("identity");
        const line = data.slice(0, split);
        data = data.slice(split + 1);
        yield await verify(line, req.ticket, index - 1, pair.server);
        split = data.indexOf("\n");
      }
      if (data.length > 65536) throw new HelperError("identity");
    }
    if (data.length || !index) throw new HelperError("identity");
  } finally {
    if (req.stream.locked) reader.releaseLock();
  }
}

async function command(
  pair: Pair,
  id: string,
  action: string,
  seq: number,
  signal: AbortSignal,
  fields: Record<string, string> = {},
) {
  const req = await request(pair, id, action, seq, signal, fields);
  for await (const event of events(pair, req)) {
    return event;
  }
  throw new HelperError("identity");
}

export function readInvite() {
  if (!canUseHelper() || !location.hash.startsWith("#biu-mac-pair=")) return;
  const fragment = location.hash.slice("#biu-mac-pair=".length);
  history.replaceState(null, "", location.pathname + location.search);
  return fragment;
}

export async function connectHelper(invite: string, showCode: (s: string) => void, signal: AbortSignal) {
  const parts = /^([\da-f-]{36})\.([A-Za-z0-9+/]{87}=)$/i.exec(invite);
  if (!parts) throw new HelperError("rejected");
  const [, id, serverKey] = parts;
  const server = await crypto.subtle.importKey("raw", decode(serverKey), algorithm, false, ["verify"]);
  const keys = await crypto.subtle.generateKey(algorithm, false, ["sign", "verify"]);
  const client = encode(await crypto.subtle.exportKey("raw", keys.publicKey));
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes(id + "." + client)));
  const code = [...digest.slice(0, 3)]
    .map(x => x.toString(16).padStart(2, "0"))
    .join("")
    .toUpperCase();
  signal.throwIfAborted();
  showCode(code);
  const pair = { server, privateKey: keys.privateKey };
  const reply = await command(pair, id, "pair", 0, AbortSignal.any([signal, AbortSignal.timeout(120000)]), { client });
  if (reply.kind !== "paired" || reply.data.code !== code) throw new HelperError(reply.kind);
  signal.throwIfAborted();
  try {
    await saveHelperPair(pair);
  } catch {
    throw new HelperError("storage");
  }
}

export type HelperEvent =
  | { kind: "listening"; elapsed: number; level: number; silent: boolean }
  | { kind: "fingerprint"; elapsed: number; audioFP: string }
  | { kind: "matching" | "done" };

export class HelperSession {
  private readonly controller = new AbortController();
  private readonly id = crypto.randomUUID();
  private challenge?: string;
  private seq = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private done = false;

  constructor(private readonly pair: Pair) {}

  private send(action: string, timeout: number) {
    const signal = AbortSignal.timeout(timeout);
    return command(
      this.pair,
      this.id,
      action,
      ++this.seq,
      action === "stop" ? signal : AbortSignal.any([this.controller.signal, signal]),
      this.challenge ? { challenge: this.challenge } : {},
    );
  }

  private pulse = async () => {
    if (this.controller.signal.aborted || this.done) return;
    try {
      if ((await this.send("renew", 1500)).kind !== "ok") throw new HelperError("timeout");
      if (!this.controller.signal.aborted && !this.done) this.timer = setTimeout(this.pulse, 650);
    } catch {
      if (!this.done) this.controller.abort(new HelperError("timeout"));
    }
  };

  async start(receive: (event: HelperEvent) => void) {
    if (!navigator.userActivation?.isActive || document.visibilityState !== "visible" || !document.hasFocus())
      throw new HelperError("gesture");
    try {
      const ready = await this.send("prepare", 8000);
      if (ready.kind !== "ready" || typeof ready.data.challenge !== "string") throw new HelperError(ready.kind);
      this.controller.signal.throwIfAborted();
      this.challenge = ready.data.challenge;
      const signal = AbortSignal.any([this.controller.signal, AbortSignal.timeout(86000)]);
      const req = await request(this.pair, this.id, "start", ++this.seq, signal, { challenge: this.challenge });
      let previous = 0;
      for await (const { kind, data } of events(this.pair, req)) {
        signal.throwIfAborted();
        if (kind === "waiting" && !this.timer) {
          this.timer = setTimeout(this.pulse, 650);
        } else if (
          kind === "listening" &&
          typeof data.elapsed === "number" &&
          typeof data.level === "number" &&
          typeof data.silent === "boolean"
        ) {
          receive({ kind, elapsed: data.elapsed, level: data.level, silent: data.silent });
        } else if (
          kind === "fingerprint" &&
          typeof data.elapsed === "number" &&
          [3, 6, 9, 12, 15].includes(data.elapsed) &&
          data.elapsed > previous &&
          typeof data.audioFP === "string" &&
          data.audioFP.length <= 32768 &&
          /^[A-Za-z0-9+/]+=*$/.test(data.audioFP)
        ) {
          previous = data.elapsed;
          receive({ kind, elapsed: data.elapsed, audioFP: data.audioFP });
        } else if (kind === "matching") {
          receive({ kind });
        } else if (kind === "done") {
          this.done = true;
          receive({ kind });
          return;
        } else {
          throw new HelperError(kind);
        }
      }
      throw new HelperError("unavailable");
    } catch (error) {
      throw this.controller.signal.reason ?? error;
    } finally {
      this.close();
    }
  }

  close() {
    clearTimeout(this.timer);
    if (this.challenge && !this.done) {
      void this.send("stop", 1600).catch(() => console.warn("[mac-helper] 停止指令未确认，连接已中断"));
      this.challenge = undefined;
    }
    this.controller.abort();
  }
}
