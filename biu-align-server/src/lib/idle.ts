import { randomUUID } from "node:crypto";

import { AlignError } from "./errors.js";

export class IdleTicket {
  readonly controller = new AbortController();
  promoted = false;
  confirmed = false;
  finished = false;
  private resolve!: () => void;
  readonly done = new Promise<void>(resolve => {
    this.resolve = resolve;
  });
  finish() {
    this.finished = true;
    this.resolve();
  }
  constructor(readonly valid: () => boolean) {}
  check() {
    if (this.controller.signal.aborted || (!this.promoted && !this.valid())) throw new AlignError("IDLE_INTERRUPTED");
  }
}

const TTL = 18_000;
type Lease = {
  mid: string;
  device: string;
  token: string;
  until: number;
  track?: string;
  searchVersion?: number;
  server?: AbortController;
  ticket?: IdleTicket;
};

// 服务端预处理与客户端本地文件搜索共用一个位置；播放心跳过期后按实际截止时间唤醒。
export class IdleGate {
  private listeners = new Map<string, number>();
  private waiting = new Map<string, number>();
  private lease?: Lease;
  private following?: { track: string; ticket: IdleTicket };
  private timer?: NodeJS.Timeout;
  constructor(
    private busy: () => boolean,
    private now = Date.now,
  ) {}

  onChange?: () => void;
  private expiryTimer?: NodeJS.Timeout;
  private scheduleExpiry() {
    clearTimeout(this.expiryTimer);
    if (!this.listeners.size) return;
    const next = Math.min(...this.listeners.values());
    this.expiryTimer = setTimeout(
      () => {
        this.expire();
        this.scheduleExpiry();
        this.onChange?.();
      },
      Math.max(1, next - this.now()),
    ).unref();
  }

  reserve(mid: string) {
    this.expire();
    if (this.lease || this.busy() || this.listeners.size) return;
    const server = new AbortController();
    const lease: Lease = { mid, device: "server", token: randomUUID(), until: Infinity, server };
    this.lease = lease;
    const check = () => {
      if (this.lease !== lease || this.busy() || this.listeners.size) throw new AlignError("IDLE_INTERRUPTED");
    };
    return {
      signal: server.signal,
      check,
      search: (track: string, v: number) => {
        check();
        lease.track = track;
        lease.searchVersion = v;
      },
      ticket: (track: string) => {
        check();
        return this.ticket(mid, lease.token, track)!;
      },
      release: () => {
        if (this.lease === lease) this.dropLease();
      },
    };
  }

  play(device: string, track?: string) {
    this.expire();
    if (!track) {
      this.listeners.delete(device);
      this.scheduleExpiry();
      this.onChange?.();
      return;
    }
    if (this.listeners.size >= 10000 && !this.listeners.has(device)) throw new AlignError("RATE_LIMITED");
    this.listeners.set(device, this.now() + TTL);
    this.scheduleExpiry();
    if (this.following?.track !== track) this.stopFollowing();
    const active = this.lease;
    if (active?.searchVersion && active.track === track && !active.ticket) return;
    if (active?.ticket && active.track === track) {
      // 播放事件只知道歌曲，提交任务时才能核对歌词哈希；不同版本仍须让路。
      active.ticket.promoted = true;
      this.following = { track, ticket: active.ticket };
    }
    this.dropLease();
  }

  private stopFollowing() {
    const ticket = this.following?.ticket;
    if (ticket && !ticket.confirmed && !ticket.finished) ticket.controller.abort();
    this.following = undefined;
  }

  interrupt() {
    this.stopFollowing();
    this.dropLease();
  }

  private dropLease() {
    clearTimeout(this.timer);
    const active = this.lease;
    this.lease = undefined;
    active?.server?.abort();
    if (active) this.onChange?.();
    if (active?.ticket && !active.ticket.promoted) active.ticket.controller.abort();
  }

  private expire() {
    const now = this.now();
    for (const [key, until] of this.listeners) if (until <= now) this.listeners.delete(key);
    for (const [key, until] of this.waiting) if (until <= now) this.waiting.delete(key);
    if (this.lease && this.lease.until <= now) this.interrupt();
  }

  searching(track: string) {
    this.expire();
    return this.lease?.track === track ? this.lease.searchVersion : undefined;
  }

  request(mid: string, device: string, token?: string, release = false, search?: { track: string; v: number }) {
    this.expire();
    const current = this.lease;
    if (token) {
      if (!current || current.mid !== mid || current.device !== device || token !== current.token) return {};
      const joined = search && search.track === current.track && search.v === current.searchVersion;
      if (
        release ||
        this.busy() ||
        (this.listeners.size && !joined) ||
        (search && current.track && current.track !== search.track)
      ) {
        this.interrupt();
        return {};
      }
    } else {
      if (!current || current.mid !== mid) this.waiting.set(mid, this.now() + TTL);
      if (current || this.busy() || this.listeners.size || this.waiting.keys().next().value !== mid) return {};
      this.waiting.delete(mid);
      this.lease = { mid, device, token: randomUUID(), until: 0 };
    }
    const lease = this.lease!;
    if (search) lease.track = search.track;
    lease.searchVersion = search?.v;
    lease.until = this.now() + TTL;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.interrupt(), TTL).unref();
    return { token: lease.token };
  }

  ticket(mid: string, token: unknown, track: string) {
    if (token === undefined) return;
    this.expire();
    const lease = this.lease;
    if (
      !lease ||
      lease.mid !== mid ||
      lease.token !== token ||
      this.busy() ||
      this.listeners.size ||
      (lease.track && lease.track !== track)
    )
      throw new AlignError("IDLE_INTERRUPTED");
    if (lease.ticket && !lease.ticket.finished) throw new AlignError("IDLE_INTERRUPTED");
    lease.searchVersion = undefined;
    lease.track = track;
    const ticket = new IdleTicket(() => this.lease === lease && lease.until > this.now() && !this.busy());
    lease.ticket = ticket;
    return ticket;
  }
}
