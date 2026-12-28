type Action = "play" | "stop" | "read";

export function observeListeners(audio: HTMLAudioElement, element: HTMLElement, show: (count: number | null) => void) {
  const page = crypto.randomUUID();
  let timer: number | undefined;
  let timeout: number | undefined;
  let pending: AbortController | undefined;
  let disabled = false;
  let reported = false;
  let playing = false;
  let visible = false;
  let previous = audio.currentTime;
  let sampled = performance.now();
  let advanced = 0;
  let nextRead = 0;
  let nextPlay = 0;

  async function send(action: Action) {
    if (pending || disabled) return;
    const controller = new AbortController();
    pending = controller;
    timeout = window.setTimeout(() => controller.abort(), 2500);
    if (action !== "read") reported = action === "play";
    nextRead = Date.now() + 60000;
    if (action === "play") nextPlay = Date.now() + 30000;
    try {
      // 绕过业务拦截器，禁止跟随重定向到站外。
      const response = await fetch("/__biu_listeners", {
        method: action === "read" ? "GET" : "POST",
        headers: { "X-Biu-Listener": action, "X-Biu-Page": page },
        mode: "same-origin",
        redirect: "error",
        cache: "no-store",
        priority: "low",
        signal: controller.signal,
      });
      if (disabled) return;
      if (response.status === 429 || response.status >= 500) {
        disabled = true;
        clearTimeout(timer);
        show(null);
        return;
      }
      if (!response.ok) throw new Error("listener count unavailable");
      const data: unknown = await response.json();
      if (disabled) return;
      const count = data && typeof data === "object" && "count" in data ? data.count : null;
      show(typeof count === "number" && Number.isSafeInteger(count) && count >= 0 && count <= 10000 ? count : null);
    } catch {
      if (!disabled) show(null);
    } finally {
      clearTimeout(timeout);
      pending = undefined;
    }
  }

  function schedule() {
    clearTimeout(timer);
    if (disabled) return;
    if (playing) {
      timer = window.setTimeout(
        () => {
          if (Date.now() - advanced > 10000 || audio.paused || audio.ended || audio.seeking) {
            stop();
            return;
          }
          void send("play");
          nextPlay = Date.now() + 30000;
          schedule();
        },
        Math.max(1200, nextPlay - Date.now()),
      );
    } else if (reported) {
      timer = window.setTimeout(() => {
        if (!pending) void send("stop");
        else reported = false;
        nextPlay = 0;
        schedule();
      }, 1500);
    } else if (visible && !document.hidden) {
      timer = window.setTimeout(
        () => {
          void send("read");
          nextRead = Date.now() + 60000;
          schedule();
        },
        Math.max(500, nextRead - Date.now()),
      );
    }
  }

  function stop() {
    previous = audio.currentTime;
    sampled = performance.now();
    if (!playing) return;
    playing = false;
    schedule();
  }

  function progress() {
    const delta = audio.currentTime - previous;
    previous = audio.currentTime;
    const now = performance.now();
    const plausible = ((now - sampled) * audio.playbackRate) / 1000 + 0.5;
    sampled = now;
    if (delta > plausible || disabled || audio.paused || audio.ended || audio.seeking || delta <= 0) return;
    advanced = Date.now();
    if (!playing) {
      playing = true;
      schedule();
    }
  }

  const observer = new IntersectionObserver(entries => {
    visible = entries[entries.length - 1]?.isIntersecting ?? false;
    if (!playing && !reported) schedule();
  });
  const visibility = () => {
    if (!playing && !reported) schedule();
  };
  const reset = ["pause", "ended", "emptied", "seeking", "seeked", "loadstart", "error"];
  observer.observe(element);
  document.addEventListener("visibilitychange", visibility);
  audio.addEventListener("timeupdate", progress);
  reset.forEach(event => audio.addEventListener(event, stop));
  return () => {
    disabled = true;
    clearTimeout(timer);
    clearTimeout(timeout);
    pending?.abort();
    observer.disconnect();
    document.removeEventListener("visibilitychange", visibility);
    audio.removeEventListener("timeupdate", progress);
    reset.forEach(event => audio.removeEventListener(event, stop));
  };
}
