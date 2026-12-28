import { useCallback, useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";

import {
  Button,
  Modal,
  ModalBody,
  ModalContent,
  ModalHeader,
  ScrollShadow,
  Spinner,
  useDisclosure,
} from "@heroui/react";
import {
  RiCloseLine,
  RiDownloadLine,
  RiMacbookLine,
  RiComputerLine,
  RiFingerprintLine,
  RiMicLine,
  RiMusicLine,
  RiSearchLine,
} from "@remixicon/react";
import clx from "classnames";
import { motion } from "framer-motion";

import { lrcToLines } from "@/common/utils/audio-match";
import IconButton from "@/components/icon-button";
import platform, { isElectron } from "@/platform";
import {
  canUseHelper,
  helperDownload,
  type HelperState,
  openHelperState,
  saveHelperPair,
} from "@/platform/mac-helper-store";
import { useSearchHistory } from "@/store/search-history";

import { CaptureSession } from "./capture-session";
import { getSources, type MatchCandidate, quietMessage, Recognition, type Source } from "./recognition";

type RecordState = "idle" | "waiting" | "listening" | "matching" | "success" | "error";
type LyricsState = { status: "loading" } | { status: "done"; lines: string[]; from: string } | { status: "empty" };

const WaveBars = ({ level }: { level: number }) => (
  <div className="flex items-center justify-center gap-[3px]" style={{ height: 48 }}>
    {[0, 1, 2, 3, 4, 5, 6].map(i => (
      <motion.div
        key={i}
        className="bg-primary w-1.5 rounded-full"
        style={{ height: 32, originY: 0.5 }}
        animate={{ scaleY: [0.3, 0.5 + Math.min(1, level * 4), 0.3] }}
        transition={{ duration: 0.8, repeat: Infinity, delay: i * 0.1, ease: "easeInOut" }}
      />
    ))}
  </div>
);

const ShazamModal = () => {
  const { isOpen, onOpen, onClose } = useDisclosure();
  const navigate = useNavigate();
  const [state, setState] = useState<RecordState>("idle");
  const [elapsed, setElapsed] = useState(0);
  const [level, setLevel] = useState(0);
  const [candidates, setCandidates] = useState<MatchCandidate[]>([]);
  const [selected, setSelected] = useState(0);
  const [lyrics, setLyrics] = useState<LyricsState>({ status: "loading" });
  const [error, setError] = useState("");
  const [needScreenPermission, setNeedScreenPermission] = useState(false);
  const [source, setSource] = useState<Source>("mic");
  const [silent, setSilent] = useState(false);
  const [helper, setHelper] = useState<HelperState>();
  const [native, setNative] = useState(false);
  const supported = !isElectron && canUseHelper();
  const checking = supported && !helper;
  const pair = supported ? helper?.pair : undefined;
  const trusted = useRef(false);
  const systemButton = useRef<HTMLButtonElement>(null);
  const dismissNotice = () => {
    systemButton.current?.focus({ preventScroll: true });
    setHelper({ notice: false });
  };
  const sources = getSources();
  const browserSharing = sources.system;
  sources.system ||= !!pair;
  const systemLabel = isElectron ? "系统声音" : "系统音频";
  const both = sources.mic && sources.system;
  const round = useRef<Recognition | null>(null);
  const lyricsReqRef = useRef(0);

  const [sharing, setSharing] = useState(false);
  const [session] = useState(
    () =>
      new CaptureSession((active, interrupted) => {
        setSharing(active);
        if (interrupted && round.current) {
          round.current.close();
          round.current = null;
          setError("音轨已中断，请重新共享。");
          setState("error");
        }
      }),
  );

  const dispose = useCallback(() => {
    lyricsReqRef.current++;
    round.current?.close();
    round.current = null;
  }, []);

  const reset = useCallback(() => {
    dispose();
    session.close();
    setState("idle");
    setCandidates([]);
    setError("");
  }, [dispose, session]);

  useEffect(() => {
    window.addEventListener("pagehide", reset);
    return () => {
      window.removeEventListener("pagehide", reset);
      dispose();
      session.close();
    };
  }, [dispose, reset, session]);

  useEffect(() => {
    if (!isOpen || !supported) return;
    let generation = 0;
    const load = () => {
      const id = ++generation;
      void openHelperState().then(result => {
        if (id === generation) setHelper(result);
      });
    };
    load();
    const changes = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("biu-mac-helper") : null;
    if (changes)
      changes.onmessage = () => {
        reset();
        setHelper(undefined);
        load();
      };
    return () => {
      generation++;
      changes?.close();
    };
  }, [isOpen, supported, reset]);

  const forget = async () => {
    try {
      await saveHelperPair();
      setHelper({ notice: false });
      reset();
    } catch {
      setError("浏览器未能清除配对，请检查站点存储权限。");
    }
  };

  const loadLyrics = useCallback(async (c: MatchCandidate) => {
    const req = ++lyricsReqRef.current;
    setLyrics({ status: "loading" });
    const finish = (s: LyricsState) => {
      if (req === lyricsReqRef.current) setLyrics(s);
    };
    try {
      if (c.neteaseId) {
        const res = await platform.getNeteaseLyrics({ id: c.neteaseId });
        const lines = lrcToLines(res?.lrc?.lyric ?? "");
        if (lines.length) return finish({ status: "done", lines, from: "网易云音乐" });
      }
    } catch (err) {
      const status = (err as { response?: { status?: number } })?.response?.status;
      if (status === 429 || (status && status >= 500)) return finish({ status: "empty" });
    }
    if (req !== lyricsReqRef.current) return;
    try {
      const list = await platform.searchLrclibLyrics({
        q: `${c.title} ${c.artist}`.trim(),
      } as SearchSongByLrclibParams);
      const hit = (list ?? []).find(x => x.plainLyrics || x.syncedLyrics);
      const text = hit?.plainLyrics || hit?.syncedLyrics || "";
      const lines = lrcToLines(text);
      if (lines.length) return finish({ status: "done", lines, from: "LRCLIB" });
    } catch {
      /* ignore */
    }
    finish({ status: "empty" });
  }, []);

  const startRecording = (next: Source, browserOnly = false) => {
    if (checking && next === "system") return;
    const connection = next === "system" && !browserOnly ? pair : undefined;
    if (connection && !trusted.current) return;
    trusted.current = false;
    dispose();
    setNative(!!connection);
    setHelper(prev => (prev?.notice ? { ...prev, notice: false } : prev));
    const capture = next === "system" && !isElectron && !connection ? session : undefined;
    if (!capture) session.close();
    setSource(next);
    setCandidates([]);
    setError("");
    setNeedScreenPermission(false);
    setState("waiting");
    round.current = new Recognition(
      next,
      {
        listening(seconds, peak, quiet) {
          setElapsed(seconds);
          setLevel(peak);
          setSilent(quiet);
          setState("listening");
        },
        matching: () => setState("matching"),
        success(list) {
          round.current = null;
          setCandidates(list);
          setSelected(0);
          setState("success");
          void loadLyrics(list[0]);
        },
        error(message, settings) {
          round.current = null;
          setError(message);
          setNeedScreenPermission(settings);
          setState("error");
        },
      },
      capture,
      connection,
    );
    void round.current.start();
  };

  const handleClose = () => {
    setHelper(undefined);
    reset();
    onClose();
  };

  const selectCandidate = (index: number) => {
    setSelected(index);
    void loadLyrics(candidates[index]);
  };

  const searchInApp = (c: MatchCandidate) => {
    const keyword = `${c.title} ${c.artist.split(" / ")[0] ?? ""}`.trim();
    useSearchHistory.getState().add(keyword);
    handleClose();
    navigate("/search");
  };

  const current = candidates[selected];
  const switchButton = both && (
    <Button size="sm" variant="light" onPress={reset}>
      切换来源
    </Button>
  );

  return (
    <>
      <IconButton tooltip="听歌识曲" onPress={onOpen}>
        <RiFingerprintLine size={18} />
      </IconButton>

      <Modal
        isOpen={isOpen}
        onClose={handleClose}
        size="md"
        placement="center"
        scrollBehavior="inside"
        isDismissable={state !== "listening" && state !== "matching"}
      >
        <ModalContent>
          <ModalHeader className="flex flex-wrap items-center gap-3">
            听歌识曲
            {sharing && (
              <>
                <span className="text-success text-sm">声音共享中</span>
                <Button
                  size="sm"
                  variant="light"
                  onPress={() => {
                    if (round.current) reset();
                    else session.close();
                  }}
                >
                  停止共享
                </Button>
              </>
            )}
          </ModalHeader>
          <ModalBody
            className="pb-6"
            onClickCapture={e => {
              trusted.current = e.isTrusted;
            }}
            onPointerDownCapture={e => {
              trusted.current = e.isTrusted;
            }}
            onKeyDownCapture={e => {
              trusted.current = e.isTrusted;
            }}
          >
            {state === "idle" && helper?.notice && !pair && (
              <aside className="bg-content2 flex items-start gap-3 rounded-xl p-3">
                <RiMacbookLine size={20} className="text-primary mt-0.5 shrink-0" aria-hidden />
                <div className="min-w-0 text-sm">
                  <strong className="font-medium">Biu Mac 识曲助手</strong>
                  <p className="text-default-600 mt-1">安装并连接后，点「系统音频」就能识曲，不用每次选共享屏幕。</p>
                  <a
                    className="mt-2 inline-flex items-center gap-1 font-medium text-emerald-700 dark:text-emerald-400"
                    href={helperDownload}
                    target="_blank"
                    rel="noopener noreferrer"
                    onClick={dismissNotice}
                  >
                    <RiDownloadLine size={15} aria-hidden />
                    前往下载
                  </a>
                </div>
                <button
                  type="button"
                  className="text-default-500 -m-1 ml-auto shrink-0 rounded-lg p-1.5"
                  aria-label="关闭助手推荐"
                  onClick={dismissNotice}
                >
                  <RiCloseLine size={18} />
                </button>
              </aside>
            )}
            {state === "idle" && (
              <div className="flex flex-wrap justify-center gap-3 py-4">
                {sources.mic && (
                  <Button color="primary" startContent={<RiMicLine size={18} />} onPress={() => startRecording("mic")}>
                    麦克风
                  </Button>
                )}
                {(sources.system || checking) && (
                  <Button
                    ref={systemButton}
                    isDisabled={checking}
                    variant={both ? "bordered" : "solid"}
                    color={both ? "default" : "primary"}
                    startContent={<RiComputerLine size={18} />}
                    onPress={() => startRecording("system")}
                  >
                    {sharing ? "再次识别" : systemLabel}
                  </Button>
                )}
                {!checking && !sources.mic && !sources.system && (
                  <p className="text-danger text-center text-sm">{sources.reason}</p>
                )}
              </div>
            )}

            {state === "waiting" && (
              <div className="flex flex-col items-center gap-4 text-center text-sm">
                <Spinner size="sm" />
                {source === "mic" ? (
                  <p>等待麦克风授权…</p>
                ) : native ? (
                  <p>正在连接 Biu Mac 识曲助手…</p>
                ) : isElectron ? (
                  <p>等待系统声音授权…</p>
                ) : (
                  <>
                    <p>等待选择共享来源…</p>
                    <p>请选择整个屏幕并开启共享系统音频。</p>
                  </>
                )}
                <Button size="sm" variant="flat" onPress={reset}>
                  取消
                </Button>
              </div>
            )}

            {(state === "listening" || state === "matching") && (
              <div className="flex flex-col items-center gap-4 py-4 text-center text-sm">
                {state === "matching" ? (
                  <>
                    <Spinner />
                    <p>采集已结束，正在匹配曲库…</p>
                  </>
                ) : (
                  <>
                    <WaveBars level={level} />
                    <p>
                      {source === "mic" ? "麦克风" : systemLabel} · {elapsed < 3 || silent ? "正在聆听" : "边听边匹配"}
                      （{elapsed}s）
                    </p>
                    {elapsed >= 3 && silent && (
                      <p className="text-warning text-xs">
                        {native ? "没有收到系统声音，请检查播放和系统录音权限。" : quietMessage(source)}
                      </p>
                    )}
                  </>
                )}
                <Button
                  size="sm"
                  variant="flat"
                  onPress={() => {
                    if (!sharing) return reset();
                    dispose();
                    session.idle();
                    setState("idle");
                  }}
                >
                  {sharing ? "停止识别" : "停止"}
                </Button>
              </div>
            )}

            {state === "success" && current && (
              <div className="flex flex-col gap-4">
                <div className="flex items-center gap-4">
                  {current.cover ? (
                    <img
                      src={current.source === "netease" ? `${current.cover}?param=200y200` : current.cover}
                      alt={current.title}
                      referrerPolicy="no-referrer"
                      className="h-22 w-22 shrink-0 rounded-lg object-cover"
                    />
                  ) : (
                    <div className="bg-content2 flex h-22 w-22 shrink-0 items-center justify-center rounded-lg">
                      <RiMusicLine size={32} className="text-foreground-400" />
                    </div>
                  )}
                  <div className="min-w-0">
                    <p className="truncate text-lg font-semibold">{current.title}</p>
                    <p className="text-foreground-500 truncate text-sm">{current.artist}</p>
                    {current.album && <p className="text-foreground-400 truncate text-xs">{current.album}</p>}
                  </div>
                </div>

                {candidates.length > 1 && (
                  <div className="flex flex-wrap gap-1.5">
                    <span className="text-foreground-400 self-center text-xs">其他可能：</span>
                    {candidates.slice(0, 5).map((c, i) => (
                      <button
                        type="button"
                        key={c.key}
                        onClick={() => selectCandidate(i)}
                        className={clx("max-w-full truncate rounded-full border px-2 py-0.5 text-xs", {
                          "border-primary text-primary": i === selected,
                          "border-default-200 text-foreground-500": i !== selected,
                        })}
                      >
                        {c.title} - {c.artist}
                      </button>
                    ))}
                  </div>
                )}

                <div className="bg-content2 rounded-lg p-3">
                  {lyrics.status === "loading" && (
                    <div className="flex justify-center py-6">
                      <Spinner size="sm" />
                    </div>
                  )}
                  {lyrics.status === "empty" && (
                    <p className="text-foreground-400 py-4 text-center text-sm">暂无歌词（可能是纯音乐）</p>
                  )}
                  {lyrics.status === "done" && (
                    <>
                      <ScrollShadow className="max-h-[40vh] space-y-1.5 text-center text-sm leading-relaxed">
                        {lyrics.lines.map((line, i) => (
                          <p key={i}>{line}</p>
                        ))}
                      </ScrollShadow>
                      <p className="text-foreground-400 mt-2 text-right text-[10px]">歌词来源：{lyrics.from}</p>
                    </>
                  )}
                </div>

                <div className="flex flex-wrap justify-center gap-2">
                  {switchButton}
                  <Button size="sm" variant="flat" onPress={() => startRecording(source, !native && !!pair)}>
                    {source === "system" && !isElectron && !native && !sharing ? "重新共享识别" : "再次识别"}
                  </Button>
                  <Button
                    size="sm"
                    color="primary"
                    startContent={<RiSearchLine size={14} />}
                    onPress={() => searchInApp(current)}
                  >
                    在 Biu 中搜索
                  </Button>
                </div>
              </div>
            )}

            {state === "error" && (
              <div className="flex flex-col items-center gap-4 py-4">
                <p className="text-danger text-center text-sm">{error}</p>
                <div className="flex flex-wrap justify-center gap-2">
                  {native && pair && browserSharing && (
                    <Button size="sm" variant="flat" onPress={() => startRecording("system", true)}>
                      改用浏览器共享
                    </Button>
                  )}
                  {native && pair && (
                    <Button size="sm" variant="light" onPress={forget}>
                      忘记此助手
                    </Button>
                  )}
                  {needScreenPermission && (
                    <Button
                      size="sm"
                      color="primary"
                      onPress={() =>
                        platform.openExternal(
                          "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
                        )
                      }
                    >
                      打开系统设置
                    </Button>
                  )}
                  <Button size="sm" color="primary" onPress={() => startRecording(source, !native && !!pair)}>
                    重试
                  </Button>
                  {both && (
                    <Button
                      size="sm"
                      variant="flat"
                      onPress={() => startRecording(source === "system" ? "mic" : "system")}
                    >
                      改用{source === "system" ? "麦克风" : systemLabel}
                    </Button>
                  )}
                  {switchButton}
                </div>
              </div>
            )}
          </ModalBody>
        </ModalContent>
      </Modal>
    </>
  );
};

export default ShazamModal;
