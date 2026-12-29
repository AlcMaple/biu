import { type ReactNode, useState } from "react";

import { Button, Popover, PopoverContent, PopoverTrigger } from "@heroui/react";
import { RiAlertLine, RiArrowDownSLine } from "@remixicon/react";
import clsx from "classnames";
import { motion } from "framer-motion";

import { useIsMobileLayout } from "@/common/hooks/use-responsive";
import { lyricsCacheKey } from "@/components/lyrics/alignment";
import { matchesScreenOrigin } from "@/components/lyrics/tianci";
import { isElectron } from "@/platform";
import { useAlignReview } from "@/store/align-review";
import { useLocalLyricsAlign } from "@/store/local-lyrics-align";
import { type AlignPhase, useLyricsAlignSession } from "@/store/lyrics-align-session";
import { useDisplayedLyrics, useLyricsState } from "@/store/lyrics-state";
import { usePlayList } from "@/store/play-list";

const DOT_GREEN = "#1ed760";
const DOT_AMBER = "#e5b94e";

const offsetText = (sec: number) => {
  if (Math.abs(sec) < 0.3) return null;
  return `原歌词整体${sec > 0 ? "快" : "慢"}了 ${Math.abs(sec).toFixed(1)} 秒，已校正`;
};

// 填词歌的歌词来源：画面识别 / AI 字幕都可能有错字，用户该知道这份歌词是怎么来的
const SCREEN_SOURCE: Record<ScreenOrigin["kind"], { hint: string; text: string }> = {
  screen: { hint: "来自视频画面", text: "歌词来自 UP 主打在视频画面上的字幕。" },
  "screen-unsure": { hint: "可能有错字", text: "歌词识别自视频画面，特殊字体处可能认错字。" },
  subtitle: { hint: "可能有错字", text: "歌词来自 B 站 AI 字幕，可能有同音错字。" },
};

interface Props {
  onSearchLyrics?: () => void;
  onCorrectLyrics?: () => void;
  onOpenChange?: (open: boolean) => void;
  portalContainer?: HTMLElement;
}

interface View {
  dot: ReactNode;
  label: string;
  hint?: string;
  caution?: boolean;
  progress?: boolean;
  title: string;
  body: string;
  details?: ReactNode;
  actions?: ReactNode;
}

const STEP_LABEL = {
  prepare: "检查工作空间",
  download: "获取音频",
  decode: "解码音频",
  separate: "分离人声",
  align: "逐字对齐",
  verify: "核对匹配度",
  save: "保存结果",
  cache: "历史失败记录",
} as const;

const FailureDetails = ({ phase }: { phase: Extract<AlignPhase, { kind: "failed" }> }) => {
  const d = phase.diagnostics;
  const title = d ? STEP_LABEL[d.step] : phase.jobId || phase.failedJobId ? "查询进度" : "提交任务";
  const match = d?.quality?.timelineMatch;
  return (
    <div className="bg-default-100 text-foreground-600 mt-1 space-y-1 rounded-lg p-2 text-xs wrap-anywhere tabular-nums">
      <div className="text-foreground font-medium">
        {title} · {phase.code ?? "请求中断"}
      </div>
      {d && (
        <div>
          {d.inputLines} 行{d.durationSec !== undefined && ` · 音频 ${d.durationSec} 秒`}
          {d.cachedAt && ` · ${new Date(d.cachedAt).toLocaleString()}`}
        </div>
      )}
      {d?.availableMiB !== undefined && (
        <div>
          剩余 {d.availableMiB} MiB · 预计需 {d.requiredMiB} MiB
        </div>
      )}
      {d?.quality && (
        <div>
          {match != null && `时间吻合 ${Math.round(match * 100)}% · `}置信度中位数 {d.quality.medianScore} · 二次校准{" "}
          {d.quality.repairedLines} 行
        </div>
      )}
      {phase.failedJobId && <div className="select-text">任务 {phase.failedJobId}</div>}
      {d && <div className="select-text">歌词版本 {d.lyricsHash}</div>}
    </div>
  );
};

const Dot = ({ color, hollow }: { color?: string; hollow?: boolean }) => (
  <span
    className="size-2 shrink-0 rounded-full"
    style={hollow ? { border: `1.5px solid ${color ?? "rgb(255 255 255 / 0.55)"}` } : { background: color }}
  />
);

// 和桌面歌词工具条同一套玻璃样式（半透明底 + 细白边），放在播放器顶栏右端，不占歌词区。
// 标签只放不超过 8 个字的状态词，细节收进点开的小面板：Web 版没有悬停，不能靠 Tooltip 才看得到原因
const AlignChip = ({ onSearchLyrics, onCorrectLyrics, onOpenChange, portalContainer }: Props) => {
  const { lyrics } = useDisplayedLyrics();
  const { target, mode, phase: onlinePhase } = useLyricsAlignSession();
  const item = usePlayList(s => s.list.find(i => i.id === s.playId));
  const currentKey = lyricsCacheKey(item);
  const local = Boolean(item?.source === "local" && item.audioUrl && currentKey && isElectron);
  const localSession = useLocalLyricsAlign(s => (local && currentKey ? s.sessions[currentKey] : undefined));
  const localAlign = useLocalLyricsAlign.getState();
  const phase = localSession?.phase ?? onlinePhase;
  const isMobileLayout = useIsMobileLayout();
  const screenOrigin = useLyricsState(s => s.screenOrigin);
  const [busy, setBusy] = useState(false);
  const [open, setOpen] = useState(false);
  const isAdmin = useAlignReview(s => s.isAdmin);
  const admin = isAdmin && !local && !!item?.bvid && !!item.cid;
  const toggle = (value: boolean) => {
    setOpen(value);
    onOpenChange?.(value);
  };

  const isTarget = local ? Boolean(localSession) : Boolean(target && target.cacheKey === currentKey);
  const active = isTarget && phase.kind !== "idle";
  if (!lyrics.length && !active) return null;

  const session = useLyricsAlignSession.getState();
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true);
    try {
      await fn();
    } finally {
      setBusy(false);
    }
  };
  const act = (label: string, onPress: () => void, primary = false) => (
    <Button
      key={label}
      size="sm"
      radius="full"
      color={primary ? "primary" : "default"}
      variant={primary ? "solid" : "flat"}
      className={primary ? "dark:text-black" : undefined}
      isLoading={primary && busy}
      isDisabled={!primary && busy}
      onPress={onPress}
    >
      {label}
    </Button>
  );

  const correct =
    admin && onCorrectLyrics
      ? act(
          "修订歌词",
          () => {
            toggle(false);
            onCorrectLyrics();
          },
          true,
        )
      : undefined;

  let view: View;
  if (active && phase.kind === "working") {
    const job = phase.view;
    const queued = job?.state === "queued";
    const downloading = job?.state === "running" && job.stage === "download";
    view = {
      dot: <Dot color={DOT_GREEN} hollow />,
      label: local && !job ? "上传音频" : queued ? "排队" : downloading ? "获取音频" : "对齐中",
      hint: queued ? (job.position ? `前 ${job.position} 首` : undefined) : downloading ? undefined : "约 2 分钟",
      progress: true,
      title: queued ? "逐字歌词排队中" : "正在逐字对齐",
      body:
        (queued && job.position ? `前面还有 ${job.position} 首。` : "") +
        (!local && mode === "manual" ? "完成后进入试听，不会自动发布。" : "完成后自动校准逐字时间。"),
    };
  } else if (active && phase.kind === "failed") {
    // 自动任务会命中同一份失败缓存，管理员改词或走独立的试听草稿才有意义。
    const mustReplace =
      phase.code === "LYRICS_MISMATCH" || phase.code === "AUDIO_TOO_SHORT" || phase.code === "ALIGNMENT_WITHDRAWN";
    const next = phase.jobId
      ? act("继续查询", local ? localAlign.resume : session.resume, true)
      : admin && (session.input || session.draftHash)
        ? act("重跑并试听", () => void session.rerun())
        : mustReplace
          ? onSearchLyrics
            ? act("换一份歌词", onSearchLyrics, true)
            : undefined
          : local
            ? act("重新上传并对齐", () => void localAlign.start(), true)
            : phase.code === "STORAGE_FULL"
              ? undefined
              : act("重试", session.resume, true);
    view = {
      dot: <RiAlertLine size={14} style={{ color: DOT_AMBER }} />,
      label: "对齐失败",
      caution: true,
      title: phase.jobId ? "进度查询中断" : "没能逐字对齐",
      body: phase.message,
      details: admin && onlinePhase.kind === "failed" ? <FailureDetails phase={onlinePhase} /> : undefined,
      // 失败是这首歌当前歌词的事实，标签一直保留到重试成功或换了歌词；
      // 没有「关闭」按钮，否则点完标签就退回「未对齐 · 估算」，同一件事前后说法不一
      actions:
        admin && !phase.jobId ? (
          <>
            {mustReplace &&
              onSearchLyrics &&
              (session.input || session.draftHash) &&
              act("换一份歌词", () => {
                toggle(false);
                onSearchLyrics();
              })}
            {next}
            {correct}
          </>
        ) : (
          next
        ),
    };
  } else if (admin && active && phase.kind === "preview") {
    view = {
      dot: <Dot color={DOT_GREEN} hollow />,
      label: "试听中",
      title: phase.alignment.correctionOf
        ? "正在试听修订稿"
        : phase.restored
          ? "正在试听上次重新对齐的结果"
          : "正在试听这次的对齐结果",
      body: phase.alignment.correctionOf
        ? `共 ${phase.alignment.lines.length} 行，尚未发布。大家仍在用原来的版本。`
        : (phase.restored ? "还没发布，所有人在用的仍是原来那份。" : "") +
          (phase.alignment.quality.timesIgnored
            ? "原歌词的时间轴和音频对不上，已忽略，时间全部来自音频；请听一遍再发布。"
            : (offsetText(phase.alignment.offsetSec) ?? "确认没问题就发布给所有人，不满意可以放弃或再跑一遍。")),
      actions: (
        <>
          {act("放弃", session.discard)}
          {!phase.alignment.correctionOf && act("再跑一遍", () => void session.rerun())}
          {act("发布给所有人", () => run(session.adoptAndPublish), true)}
        </>
      ),
    };
  } else if (admin && active && phase.kind === "adopted") {
    view = {
      dot: <Dot color={DOT_GREEN} />,
      label: "待发布",
      title: "已换成这次的对齐结果",
      body: "确认没问题可以发布，替换所有人在用的版本；这首歌待处理的报错会一并关闭。",
      actions: act("发布给所有人", () => run(session.publish), true),
    };
  } else {
    const aligned = lyrics.some(line => line.words?.length && !line.nativeWords);
    // 平台逐字是原唱录音的时间，翻唱 / 现场 / 剪辑版会错开，不能显示成「已对齐」
    const native = !aligned && lyrics.some(line => line.nativeWords);
    view = aligned
      ? {
          dot: <Dot color={DOT_GREEN} />,
          label: "已对齐",
          title: "逐字歌词已对齐",
          body: "逐字点亮按真实的演唱时间走。",
        }
      : native
        ? {
            dot: <Dot color={DOT_AMBER} />,
            label: "原唱时间",
            hint: "翻唱可能有偏差",
            title: "逐字时间来自原唱",
            body: "这份逐字时间取自歌词平台的原唱录音。翻唱、现场或剪辑版可能会错开。",
          }
        : {
            dot: <Dot hollow />,
            label: "未对齐",
            hint: "估算",
            title: "逐字为估算",
            body: local
              ? "逐字点亮目前按行时长估算。上传当前音频可校准，结果只保存在本机。"
              : "逐字点亮按每行的时长匀速估算，不是真实的演唱时间。登录后播放时会自动对齐；暂不支持的语种或歌词会一直保持估算。",
            actions: local ? act("上传音频并对齐", () => void localAlign.start(), true) : undefined,
          };
    if (native && local) view.actions = act("上传音频并对齐", () => void localAlign.start(), true);
    if (correct) view.actions = correct;
  }

  const source = matchesScreenOrigin(lyrics, screenOrigin) ? SCREEN_SOURCE[screenOrigin!.kind] : null;
  // 来源提示只换掉空闲态的补充说明（「估算」等）；排队、对齐中、失败时标签要说的是进度
  if (source && !active) view.hint = source.hint;

  return (
    <Popover
      placement="bottom-end"
      isOpen={open}
      onOpenChange={toggle}
      shouldCloseOnBlur={false}
      portalContainer={portalContainer}
    >
      <PopoverTrigger>
        <Button
          size="sm"
          radius="full"
          variant="bordered"
          disableAnimation
          aria-label={`逐字歌词状态：${view.label}${view.hint ? `，${view.hint}` : ""}`}
          className={clsx(
            "relative h-7 min-w-0 shrink-0 gap-1.5 overflow-hidden bg-white/5 px-2.5 text-xs font-normal text-white/80 backdrop-blur-md",
            view.caution ? "border-[#e5b94e]/45" : "border-white/15",
          )}
        >
          {view.dot}
          <span className="font-medium text-white">{view.label}</span>
          {view.hint && !isMobileLayout ? <span className="text-white/50">{view.hint}</span> : null}
          {view.caution || view.actions ? <RiArrowDownSLine size={12} className="text-white/50" /> : null}
          {view.progress ? (
            <motion.span
              className="absolute bottom-0 left-0 h-0.5 w-1/3 bg-[#1ed760]"
              initial={{ x: "-100%" }}
              animate={{ x: "300%" }}
              transition={{ duration: 1.6, ease: "easeInOut", repeat: Infinity }}
            />
          ) : null}
        </Button>
      </PopoverTrigger>
      <PopoverContent
        className={clsx(
          "max-h-[75dvh] max-w-[calc(100vw-1.5rem)] items-stretch gap-1 overflow-y-auto p-3.5",
          admin ? "w-80" : "w-64",
        )}
      >
        <div className="text-small font-medium">{view.title}</div>
        <p className="text-tiny text-default-500 leading-relaxed">{view.body}</p>
        {view.details}
        {source ? (
          <p className="text-tiny text-default-500 leading-relaxed">
            <span className="text-default-700">歌词来源：</span>
            {source.text}
          </p>
        ) : null}
        {view.actions ? <div className="mt-2 flex flex-wrap justify-end gap-2">{view.actions}</div> : null}
      </PopoverContent>
    </Popover>
  );
};

export default AlignChip;
