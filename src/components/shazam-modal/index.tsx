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
import { RiComputerLine, RiFingerprintLine, RiMicLine, RiMusicLine, RiSearchLine } from "@remixicon/react";
import clx from "classnames";
import { motion } from "framer-motion";

import { lrcToLines } from "@/common/utils/audio-match";
import IconButton from "@/components/icon-button";
import platform, { isElectron } from "@/platform";
import { useSearchHistory } from "@/store/search-history";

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
  const sources = getSources();
  const systemLabel = isElectron ? "系统声音" : "系统音频";
  const both = sources.mic && sources.system;
  const round = useRef<Recognition | null>(null);
  const lyricsReqRef = useRef(0);

  const dispose = useCallback(() => {
    lyricsReqRef.current++;
    round.current?.close();
    round.current = null;
  }, []);

  const reset = useCallback(() => {
    dispose();
    setState("idle");
    setCandidates([]);
    setError("");
  }, [dispose]);

  useEffect(() => {
    window.addEventListener("pagehide", reset);
    return () => {
      window.removeEventListener("pagehide", reset);
      dispose();
    };
  }, [dispose, reset]);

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

  const startRecording = (next: Source) => {
    dispose();
    setSource(next);
    setCandidates([]);
    setError("");
    setNeedScreenPermission(false);
    setState("waiting");
    round.current = new Recognition(next, {
      listening(seconds, peak, quiet) {
        setElapsed(seconds);
        setLevel(peak);
        setSilent(quiet);
        setState("listening");
      },
      matching: () => setState("matching"),
      success(list) {
        setCandidates(list);
        setSelected(0);
        setState("success");
        void loadLyrics(list[0]);
      },
      error(message, settings) {
        setError(message);
        setNeedScreenPermission(settings);
        setState("error");
      },
    });
    void round.current.start();
  };

  const handleClose = () => {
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
          <ModalHeader>听歌识曲</ModalHeader>
          <ModalBody className="pb-6">
            {state === "idle" && (
              <div className="flex flex-wrap justify-center gap-3 py-4">
                {sources.mic && (
                  <Button color="primary" startContent={<RiMicLine size={18} />} onPress={() => startRecording("mic")}>
                    麦克风
                  </Button>
                )}
                {sources.system && (
                  <Button
                    variant={both ? "bordered" : "solid"}
                    color={both ? "default" : "primary"}
                    startContent={<RiComputerLine size={18} />}
                    onPress={() => startRecording("system")}
                  >
                    {systemLabel}
                  </Button>
                )}
                {!sources.mic && !sources.system && <p className="text-danger text-center text-sm">{sources.reason}</p>}
              </div>
            )}

            {state === "waiting" && (
              <div className="flex flex-col items-center gap-4 text-center text-sm">
                <Spinner size="sm" />
                {source === "mic" ? (
                  <p>等待麦克风授权…</p>
                ) : isElectron ? (
                  <p>等待系统声音授权…</p>
                ) : (
                  <>
                    <p>等待选择共享来源…</p>
                    <p>选择正在播放音乐的标签页，并勾选共享音频。</p>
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
                    {elapsed >= 3 && silent && <p className="text-warning text-xs">{quietMessage(source)}</p>}
                  </>
                )}
                <Button size="sm" variant="flat" onPress={reset}>
                  停止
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
                  <Button size="sm" variant="flat" onPress={() => startRecording(source)}>
                    再次识别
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
                  <Button size="sm" color="primary" onPress={() => startRecording(source)}>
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
