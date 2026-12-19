import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";

import {
  RiCloseLine,
  RiLockLine,
  RiLockUnlockLine,
  RiPauseLine,
  RiPlayLine,
  RiSkipBackLine,
  RiSkipForwardLine,
} from "@remixicon/react";
import { isEqual } from "es-toolkit";
import { animate, motion, useMotionValue, useReducedMotion } from "framer-motion";

import type { LyricLine } from "@/store/lyrics-state";

import { areAdjacentLyricLines, lyricScrollTransition, lyricTransition } from "@/components/lyrics/lyric-motion";
import TimedLyricText from "@/components/lyrics/timed-lyric-text";
import platform from "@/platform";

export const DESKTOP_LYRICS_CHANNEL = "biu-desktop-lyrics";

export interface DesktopLyricsMessage {
  type?: "update" | "request" | "cmd";
  lines?: LyricLine[];
  activeIndex?: number;
  // 发消息那一刻当前行已经唱了多久（含歌词偏移）；两条消息之间窗口按自己的时钟往后推
  lineElapsedMs?: number;
  isPlaying?: boolean;
  clockRunning?: boolean;
  instrumental?: boolean;
  cmd?: "prev" | "next" | "toggle";
}

// ─── Resize handles ───────────────────────────────────────────────────────────
type ResizeDir = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

const CURSORS: Record<ResizeDir, string> = {
  n: "n-resize",
  s: "s-resize",
  e: "e-resize",
  w: "w-resize",
  ne: "ne-resize",
  nw: "nw-resize",
  se: "se-resize",
  sw: "sw-resize",
};

const ResizeHandle = ({
  dir,
  onDragStart,
}: {
  dir: ResizeDir;
  onDragStart: (dir: ResizeDir, sx: number, sy: number) => void;
}) => {
  const S = 8,
    C = 12;
  // window-no-drag: override the drag layer below so mousedown reaches our handler
  const style: React.CSSProperties = {
    position: "absolute",
    cursor: CURSORS[dir],
    zIndex: 100,
    appRegion: "no-drag",
  } as React.CSSProperties;
  if (dir === "n") Object.assign(style, { top: 0, left: C, right: C, height: S });
  if (dir === "s") Object.assign(style, { bottom: 0, left: C, right: C, height: S });
  if (dir === "e") Object.assign(style, { top: C, right: 0, bottom: C, width: S });
  if (dir === "w") Object.assign(style, { top: C, left: 0, bottom: C, width: S });
  if (dir === "ne") Object.assign(style, { top: 0, right: 0, width: C, height: C });
  if (dir === "nw") Object.assign(style, { top: 0, left: 0, width: C, height: C });
  if (dir === "se") Object.assign(style, { bottom: 0, right: 0, width: C, height: C });
  if (dir === "sw") Object.assign(style, { bottom: 0, left: 0, width: C, height: C });
  return (
    <div
      style={style}
      onMouseDown={e => {
        e.preventDefault();
        e.stopPropagation();
        onDragStart(dir, e.screenX, e.screenY);
      }}
    />
  );
};

const RESIZE_DIRS: ResizeDir[] = ["n", "s", "e", "w", "ne", "nw", "se", "sw"];

// 与主进程 desktopLyricsSetBounds 的下限一致
const MIN_WIDTH = 300;
const MIN_HEIGHT = 80;
const INSTRUMENTAL_TEXT = "纯音乐，请欣赏";

// 字号跟窗口高度走：拖大窗口就是放大歌词，每句始终按高亮时的字号排版。
// 歌词不换行，所以每行再按自己的长度封顶，长句缩到刚好放进窗口宽度、短句照样放大；
// 按整窗统一比例封顶的话，窄窗口里短句也被压小，拉高窗口看起来像没反应
const FULL_WIDTH = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\u3000-\u303f\uff00-\uffef]/u;
// 估宽单位 em：全角字 1，其余按 800 字重的平均字宽 0.6；再乘 .lyric-main 的 0.04em 字距。左右各留 24px
const ROW_HEIGHT_VH = 28;
const fitFontSize = (text: string) => {
  const em = [...text].reduce((n, c) => n + (FULL_WIDTH.test(c) ? 1 : 0.6), 0) * 1.04;
  return `min(24vh, calc((100vw - 48px) / ${Math.max(em, 1).toFixed(2)}))`;
};

// ─── Toolbar button ───────────────────────────────────────────────────────────
const ToolBtn = ({
  onClick,
  title,
  active,
  danger,
  children,
}: {
  onClick: () => void;
  title: string;
  active?: boolean;
  danger?: boolean;
  children: React.ReactNode;
}) => (
  <button
    type="button"
    title={title}
    onClick={onClick}
    className="flex items-center justify-center rounded-full p-1.5 transition-all duration-150"
    style={{
      color: active ? "#1ed760" : "rgba(255,255,255,0.7)",
      background: active ? "rgba(30,215,96,0.18)" : "transparent",
    }}
    onMouseEnter={e => {
      const el = e.currentTarget;
      if (danger) {
        el.style.color = "#ff6b6b";
        el.style.background = "rgba(255,80,80,0.15)";
      } else if (active) {
        el.style.color = "#1ed760";
        el.style.background = "rgba(30,215,96,0.28)";
      } else {
        el.style.color = "#fff";
        el.style.background = "rgba(255,255,255,0.1)";
      }
    }}
    onMouseLeave={e => {
      const el = e.currentTarget;
      el.style.color = active ? "#1ed760" : "rgba(255,255,255,0.7)";
      el.style.background = active ? "rgba(30,215,96,0.18)" : "transparent";
    }}
  >
    {children}
  </button>
);

// ─── Main component ───────────────────────────────────────────────────────────
const DesktopLyrics = () => {
  const [lines, setLines] = useState<LyricLine[]>([]);
  const [activeIndex, setActiveIndex] = useState(-1);
  const [isPlaying, setIsPlaying] = useState(false);
  const [instrumental, setInstrumental] = useState(false);
  // 放 ref 不放 state：每条消息都会更新，进 state 会让整个窗口跟着重渲
  const clockRef = useRef({ elapsed: 0, at: 0, playing: false });
  const [isHovered, setIsHovered] = useState(false);
  const [isLocked, setIsLocked] = useState(false);
  // Whether the cursor is currently inside the window while locked.
  // Drives visibility of the unlock button so it only appears on hover.
  const [cursorInsideLocked, setCursorInsideLocked] = useState(false);

  const bcRef = useRef<BroadcastChannel | null>(null);
  const viewportRef = useRef<HTMLDivElement>(null);
  const unlockBtnRef = useRef<HTMLButtonElement>(null);
  const listY = useMotionValue(0);
  const previousLine = useRef({ lines, index: -1 });
  const reduceMotion = useReducedMotion();

  // ── BroadcastChannel ──────────────────────────────────────────────────────
  useEffect(() => {
    const bc = new BroadcastChannel(DESKTOP_LYRICS_CHANNEL);
    bcRef.current = bc;
    bc.onmessage = (ev: MessageEvent<DesktopLyricsMessage>) => {
      const data = ev.data;
      if (data.type === "request" || data.type === "cmd") return;
      const receivedLines = data.lines;
      // 每条快照都带一份克隆，逐行更新时仍需把它认作同一首的歌词。
      if (Array.isArray(receivedLines)) {
        setLines(previous => (isEqual(previous, receivedLines) ? previous : receivedLines));
      }
      if (typeof data.activeIndex === "number") setActiveIndex(data.activeIndex);
      if (typeof data.isPlaying === "boolean") setIsPlaying(data.isPlaying);
      if (typeof data.instrumental === "boolean") setInstrumental(data.instrumental);
      if (typeof data.lineElapsedMs === "number") {
        clockRef.current = {
          elapsed: data.lineElapsedMs,
          at: performance.now(),
          playing: data.clockRunning ?? false,
        };
      }
    };
    bc.postMessage({ type: "request" });
    return () => {
      bc.close();
      bcRef.current = null;
    };
  }, []);

  const sendCmd = useCallback((cmd: "prev" | "next" | "toggle") => {
    bcRef.current?.postMessage({ type: "cmd", cmd });
  }, []);

  const currentText = activeIndex >= 0 ? (lines[activeIndex]?.text ?? "") : "";
  const hasLyrics = !instrumental && currentText.length > 0;
  const firstVisibleIndex = Math.max(0, activeIndex - 2);

  // ── Hover detection ───────────────────────────────────────────────────────
  //
  // onMouseEnter/Leave on app-region:drag elements is unreliable in Electron —
  // the drag region intercepts events and the parent never sees them.
  //
  // Instead:
  //   • window 'mousemove'  fires for ALL areas including drag regions
  //   • document.documentElement 'mouseleave' fires when cursor exits the window
  //
  // The effect re-subscribes when isLocked changes so we never update hover
  // state while locked (locked state has its own separate mousemove handler).
  useEffect(() => {
    if (isLocked) return;
    const onMove = () => setIsHovered(true);
    const onLeave = () => setIsHovered(false);
    window.addEventListener("mousemove", onMove);
    document.documentElement.addEventListener("mouseleave", onLeave);
    return () => {
      window.removeEventListener("mousemove", onMove);
      document.documentElement.removeEventListener("mouseleave", onLeave);
    };
  }, [isLocked]);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const last = previousLine.current;
    previousLine.current = { lines, index: activeIndex };
    if (!viewport || !hasLyrics) return;

    // 当前句落在工具栏下方，固定行距让前后两句始终一起移动。
    const targetY = () =>
      viewport.clientHeight * 0.55 - window.innerHeight * (ROW_HEIGHT_VH / 100) * (activeIndex + 0.5);
    const adjacent = last.lines === lines && areAdjacentLyricLines(lines, last.index, activeIndex);
    const animation = !reduceMotion && adjacent ? animate(listY, targetY(), lyricScrollTransition) : null;
    if (!animation) listY.jump(targetY());

    const onResize = () => {
      animation?.stop();
      listY.jump(targetY());
    };
    window.addEventListener("resize", onResize);
    return () => {
      animation?.stop();
      window.removeEventListener("resize", onResize);
    };
  }, [activeIndex, hasLyrics, lines, listY, reduceMotion]);

  // ── Karaoke ───────────────────────────────────────────────────────────────
  // 和主窗口歌词同一套逐字填色：对齐过的按逐字时间，没对齐的按行内均摊（见 components/lyrics/karaoke.ts）
  const activeTime = lines[activeIndex]?.time;
  const subscribeClock = useCallback(
    (onTick: (ms: number) => void) => {
      let raf = 0;
      const loop = () => {
        const { elapsed, at, playing } = clockRef.current;
        if (activeTime !== undefined) onTick(activeTime + elapsed + (playing ? performance.now() - at : 0));
        raf = requestAnimationFrame(loop);
      };
      loop();
      return () => cancelAnimationFrame(raf);
    },
    [activeTime],
  );

  // ── Lock / unlock ─────────────────────────────────────────────────────────
  const applyIgnoreMouse = useCallback((ignore: boolean) => {
    platform.setDesktopLyricsIgnoreMouseEvents(ignore, { forward: true });
  }, []);

  const handleLock = useCallback(() => {
    // IMPORTANT: clear hover BEFORE setting locked — if reversed, the glass
    // background can get stuck because isLocked guard blocks the state clear.
    // 锁定只控制鼠标穿透，窗口置顶在创建时确定。
    setIsHovered(false);
    setIsLocked(true);
    setCursorInsideLocked(false);
    applyIgnoreMouse(true);
  }, [applyIgnoreMouse]);

  const handleUnlock = useCallback(() => {
    setIsLocked(false);
    setCursorInsideLocked(false);
    setIsHovered(true); // cursor is still inside after clicking unlock
    applyIgnoreMouse(false);
  }, [applyIgnoreMouse]);

  // Locked state: poll cursor position via OS-level GetCursorPos through main IPC.
  //
  // Why polling instead of the forwarded `mousemove` event:
  // setIgnoreMouseEvents(true, { forward: true }) on Windows is unreliable when
  // the window also has WS_EX_NOACTIVATE (focusable: false) + WS_EX_TRANSPARENT —
  // mousemove events frequently get dropped, so the unlock button never appears.
  // OS-level GetCursorPos always works regardless of any window flags.
  //
  // 80ms polling is imperceptible to the user (12.5 fps for hover state is fine)
  // and the IPC overhead is negligible.
  useEffect(() => {
    if (!isLocked) return;
    let cancelled = false;
    const POLL_MS = 80;

    const tick = async () => {
      if (cancelled) return;
      const cursor = await platform.getDesktopLyricsCursorRelative();
      if (cancelled) return;

      if (!cursor) {
        // Cursor outside window → hide button, ensure click-through is on
        setCursorInsideLocked(false);
        applyIgnoreMouse(true);
        return;
      }

      setCursorInsideLocked(true);
      // If cursor is over the unlock button, temporarily disable click-through
      // so the button can receive the click. Otherwise keep events passing
      // through to apps below (LOL, WeGame, etc).
      const btn = unlockBtnRef.current;
      if (!btn) {
        applyIgnoreMouse(true);
        return;
      }
      const r = btn.getBoundingClientRect();
      const over = cursor.x >= r.left && cursor.x <= r.right && cursor.y >= r.top && cursor.y <= r.bottom;
      applyIgnoreMouse(!over);
    };

    const id = window.setInterval(tick, POLL_MS);
    void tick(); // run once immediately so the button responds without waiting a tick
    return () => {
      cancelled = true;
      window.clearInterval(id);
    };
  }, [isLocked, applyIgnoreMouse]);

  // ── Resize ────────────────────────────────────────────────────────────────
  const handleResizeDragStart = useCallback(
    async (dir: ResizeDir, startX: number, startY: number) => {
      // Defensive: the handles aren't rendered when locked, but catch any
      // late-fired mousedown (e.g., lock-click race) before mutating bounds.
      if (isLocked) return;
      const bounds = await platform.getDesktopLyricsBounds();
      if (!bounds) return;
      const init = { ...bounds };
      const onMove = (e: MouseEvent) => {
        const dx = e.screenX - startX,
          dy = e.screenY - startY;
        const next = { ...init };
        // 最小尺寸在这里就夹住：只交给主进程夹的话，从左 / 上边缩到底时 x / y 还在跟着鼠标走，窗口会被推着平移
        if (dir.includes("e")) next.width = Math.max(MIN_WIDTH, init.width + dx);
        if (dir.includes("s")) next.height = Math.max(MIN_HEIGHT, init.height + dy);
        if (dir.includes("w")) {
          next.width = Math.max(MIN_WIDTH, init.width - dx);
          next.x = init.x + init.width - next.width;
        }
        if (dir.includes("n")) {
          next.height = Math.max(MIN_HEIGHT, init.height - dy);
          next.y = init.y + init.height - next.height;
        }
        void platform.setDesktopLyricsBounds(next);
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [isLocked],
  );

  // ── Window drag ───────────────────────────────────────────────────────────
  // We intentionally don't use `-webkit-app-region: drag` on the container:
  // drag regions swallow mousemove events at the OS level, so hover detection
  // only worked over the buttons and resize handles (the only `no-drag` zones).
  // Instead we implement dragging manually via IPC-driven setBounds — the
  // whole window now receives mousemove, which is what the hover-glass effect
  // relies on.
  const handleWindowDragStart = useCallback(
    async (e: React.MouseEvent<HTMLDivElement>) => {
      if (isLocked) return;
      const target = e.target as HTMLElement;
      // Don't start a drag when the user is clicking a button. Resize handles
      // already call stopPropagation, so their events never reach us.
      if (target.closest("button")) return;
      const bounds = await platform.getDesktopLyricsBounds();
      if (!bounds) return;
      const init = { ...bounds };
      const startX = e.screenX;
      const startY = e.screenY;
      const onMove = (ev: MouseEvent) => {
        void platform.setDesktopLyricsBounds({
          x: init.x + (ev.screenX - startX),
          y: init.y + (ev.screenY - startY),
          width: init.width,
          height: init.height,
        });
      };
      const onUp = () => {
        window.removeEventListener("mousemove", onMove);
        window.removeEventListener("mouseup", onUp);
      };
      window.addEventListener("mousemove", onMove);
      window.addEventListener("mouseup", onUp);
    },
    [isLocked],
  );

  const handleClose = () => platform.toggleDesktopLyrics();

  return (
    <>
      <style>{`
        /* Override HeroUI theme's body background so Electron transparent window works */
        html, body, #root {
          background: transparent !important;
          /* Second layer of safety: even if setIgnoreMouseEvents has a timing
             hiccup, the bare html/body don't capture clicks. Only the lyrics
             container (which sets pointer-events: auto via .biu-hit-area) does. */
          pointer-events: none;
        }

        /* The actual hittable surface — must explicitly opt-in to pointer events
           because the html/body chain above is none. */
        .biu-hit-area { pointer-events: auto; }

        .lyric-item {
          display: flex;
          justify-content: center;
          align-items: center;
          text-align: center;
          /* 词间空格可能处在逐字高亮词块的边缘，折叠后会把相邻单词连在一起。 */
          white-space: pre;
        }

        .lyric-main {
          position: relative;
          font-weight: 800;
          line-height: 1.25;
          letter-spacing: 0.04em;
        }
        .lyric-main .base {
          color: rgba(255, 255, 255, 0.85);
          text-shadow: 0 1px 4px rgba(0, 0, 0, 0.6);
        }
      `}</style>

      {/*
        Outer container fills the Electron window (h-screen w-screen).
        Dragging is wired through onMouseDown → IPC setBounds (see
        handleWindowDragStart) instead of `-webkit-app-region: drag`, which
        swallows mouse events and breaks full-area hover detection.
      */}
      <div
        className="biu-hit-area relative h-screen w-screen overflow-hidden rounded-xl border transition-colors duration-300 select-none"
        style={{
          borderColor: isHovered && !isLocked ? "rgba(255,255,255,0.2)" : "transparent",
          background: isHovered && !isLocked ? "rgba(255,255,255,0.05)" : "rgba(0,0,0,0.01)",
          backdropFilter: isHovered && !isLocked ? "blur(6px)" : "none",
          WebkitBackdropFilter: isHovered && !isLocked ? "blur(6px)" : "none",
        }}
        onMouseDown={handleWindowDragStart}
      >
        {/* Resize handles */}
        {!isLocked && RESIZE_DIRS.map(dir => <ResizeHandle key={dir} dir={dir} onDragStart={handleResizeDragStart} />)}

        {/* Normal toolbar */}
        <div
          className="absolute top-3 left-1/2 z-30 flex -translate-x-1/2 items-center gap-2 rounded-full px-4 py-1.5 shadow-lg transition-opacity duration-300"
          style={{
            opacity: isHovered && !isLocked ? 1 : 0,
            pointerEvents: isHovered && !isLocked ? "auto" : "none",
            background: "rgba(0,0,0,0.45)",
            border: "1px solid rgba(255,255,255,0.15)",
            backdropFilter: "blur(12px)",
            WebkitBackdropFilter: "blur(12px)",
          }}
        >
          <ToolBtn onClick={() => sendCmd("prev")} title="上一曲">
            <RiSkipBackLine size={16} />
          </ToolBtn>
          <ToolBtn onClick={() => sendCmd("toggle")} title={isPlaying ? "暂停" : "播放"}>
            {isPlaying ? <RiPauseLine size={18} /> : <RiPlayLine size={18} />}
          </ToolBtn>
          <ToolBtn onClick={() => sendCmd("next")} title="下一曲">
            <RiSkipForwardLine size={16} />
          </ToolBtn>

          <div style={{ width: 1, height: 12, margin: "0 2px", background: "rgba(255,255,255,0.3)" }} />

          <ToolBtn onClick={handleLock} title="锁定">
            <RiLockLine size={16} />
          </ToolBtn>
          <ToolBtn onClick={handleClose} title="关闭">
            <RiCloseLine size={16} />
          </ToolBtn>
        </div>

        {/* Locked toolbar — only visible when the cursor is inside the window */}
        <div
          className="absolute top-3 left-1/2 z-50 -translate-x-1/2 transition-opacity duration-200"
          style={{
            opacity: isLocked && cursorInsideLocked ? 1 : 0,
            pointerEvents: isLocked && cursorInsideLocked ? "auto" : "none",
          }}
        >
          <button
            ref={unlockBtnRef}
            type="button"
            onClick={handleUnlock}
            title="解锁桌面歌词"
            className="flex items-center gap-1.5 rounded-full px-4 py-1.5 text-sm text-white shadow-lg transition-colors duration-150"
            style={{
              background: "rgba(0,0,0,0.55)",
              border: "1px solid rgba(255,255,255,0.15)",
              backdropFilter: "blur(12px)",
              WebkitBackdropFilter: "blur(12px)",
            }}
            onMouseEnter={e => {
              e.currentTarget.style.background = "rgba(0,0,0,0.7)";
            }}
            onMouseLeave={e => {
              e.currentTarget.style.background = "rgba(0,0,0,0.55)";
            }}
          >
            <RiLockUnlockLine size={14} />
            解锁桌面歌词
          </button>
        </div>

        {/*
          Lyrics viewport — the scrolling list lives inside. pointer-events:none
          so text never blocks the window drag region underneath.
          The list is absolutely positioned so translateY can move it freely
          without affecting layout of surrounding elements.
        */}
        <div ref={viewportRef} className="pointer-events-none absolute inset-0 overflow-hidden">
          {instrumental ? (
            <div className="lyric-item absolute inset-x-0 top-[55%] -translate-y-1/2">
              <span className="lyric-main karaoke-fill" style={{ fontSize: fitFontSize(INSTRUMENTAL_TEXT) }}>
                {INSTRUMENTAL_TEXT}
              </span>
            </div>
          ) : hasLyrics ? (
            <motion.div id="biu-lyrics-list" className="absolute inset-x-0 top-0" style={{ y: listY }}>
              {lines.slice(firstVisibleIndex, activeIndex + 3).map((line, localIndex) => {
                const i = firstVisibleIndex + localIndex;
                const offset = i - activeIndex;
                const state = offset === 0 ? "active" : offset < 0 ? "past" : "upcoming";
                return (
                  <motion.div
                    key={`${line.time}-${i}`}
                    aria-current={offset === 0 ? "true" : undefined}
                    data-lyric-index={i}
                    className="lyric-item absolute inset-x-0"
                    style={{ top: `${i * ROW_HEIGHT_VH}vh`, height: `${ROW_HEIGHT_VH}vh` }}
                    initial={false}
                    animate={{ opacity: offset === 0 ? 1 : offset === 1 ? 0.55 : 0, scale: offset === 0 ? 1 : 0.8 }}
                    transition={reduceMotion ? { duration: 0 } : lyricTransition}
                  >
                    <div className="lyric-main" style={{ fontSize: fitFontSize(line.text) }}>
                      <TimedLyricText
                        line={line}
                        nextTime={lines[i + 1]?.time}
                        state={state}
                        subscribe={subscribeClock}
                        baseClassName="base"
                      />
                    </div>
                  </motion.div>
                );
              })}
            </motion.div>
          ) : (
            <div className="absolute inset-0 flex items-center justify-center">
              <p
                className="font-bold whitespace-nowrap"
                style={{ fontSize: 24, lineHeight: 1.2, color: "rgba(255,255,255,0.2)" }}
              >
                暂无歌词
              </p>
            </div>
          )}
        </div>
      </div>
    </>
  );
};

export default DesktopLyrics;
