import { getUserSessionSignal } from "@/store/user";

interface PlaybackRequest<T> {
  controller: AbortController;
  session: AbortSignal;
  result: Promise<T>;
  waiters: number;
}

const canceled = () => new DOMException("播放地址请求已取消", "AbortError");

export function createPlaybackRequests<T>() {
  const requests = new Map<string, PlaybackRequest<T>>();

  return (key: string, signal: AbortSignal, load: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    if (signal.aborted) return Promise.reject(canceled());
    const session = getUserSessionSignal();
    let request = requests.get(key);
    if (request?.session !== session) {
      const controller = new AbortController();
      request = { controller, session, result: load(controller.signal), waiters: 0 };
      requests.set(key, request);
      const pending = request;
      const clear = () => {
        if (requests.get(key) === pending) requests.delete(key);
      };
      void pending.result.then(clear, clear);
    }

    const pending = request;
    pending.waiters += 1;
    return new Promise((resolve, reject) => {
      let waiting = true;
      const release = () => {
        if (!waiting) return false;
        waiting = false;
        signal.removeEventListener("abort", abort);
        session.removeEventListener("abort", abort);
        pending.waiters -= 1;
        return true;
      };
      const abort = () => {
        if (!release()) return;
        // 切走只撤回这次播放的等待，仍有预取等待者时保留请求。
        if (pending.waiters === 0) {
          if (requests.get(key) === pending) requests.delete(key);
          pending.controller.abort();
        }
        reject(canceled());
      };
      signal.addEventListener("abort", abort, { once: true });
      session.addEventListener("abort", abort, { once: true });
      if (signal.aborted || session.aborted) abort();
      void pending.result.then(
        source => {
          if (release()) resolve(source);
        },
        error => {
          if (release()) reject(error);
        },
      );
    });
  };
}
