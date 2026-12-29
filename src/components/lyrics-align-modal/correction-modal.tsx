import { useMemo, useState } from "react";

import { Button, Input, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader } from "@heroui/react";
import { RiArrowGoBackLine, RiEditLine, RiPauseFill, RiPlayFill } from "@remixicon/react";
import clsx from "classnames";

import { readPlaybackMs } from "@/components/lyrics/playback-clock";
import { useAlignReview } from "@/store/align-review";
import { type AlignTarget, currentAlignTarget, useLyricsAlignSession } from "@/store/lyrics-align-session";
import { usePlayList } from "@/store/play-list";
import { usePlayProgress } from "@/store/play-progress";

import { type CorrectionRow, correctionPlan, rowWarning, stamp } from "./correction";

export interface CorrectionSubject {
  target: AlignTarget;
  base?: LyricsAlignment;
  rows: CorrectionRow[];
}

type Filter = "全部" | "待核对" | "已修改";

export default function CorrectionModal({ subject, onClose }: { subject: CorrectionSubject; onClose: () => void }) {
  const { rows: initial, base, target } = subject;
  const [rows, setRows] = useState(initial);
  const [editing, setEditing] = useState<number | null>(null);
  const [filter, setFilter] = useState<Filter>("全部");
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const playing = usePlayList(s => s.isPlaying);
  const current = usePlayProgress(s => rows.findLastIndex(row => !row.omit && row.startMs <= s.currentTime * 1000));
  const warnings = useMemo(() => initial.map((_, i) => rowWarning(initial, i, base?.lines[i])), [initial, base]);
  const plan = useMemo(() => correctionPlan(initial, rows, base), [initial, rows, base]);
  const changed = new Set(plan.edits.map(edit => edit.index));
  const counts = { 全部: rows.length, 待核对: warnings.filter(Boolean).length, 已修改: changed.size };

  const change = (index: number, patch: Partial<CorrectionRow>) => {
    setFailure("");
    setRows(old => old.map((row, i) => (i === index ? { ...row, ...patch } : row)));
  };
  const submit = async () => {
    if (busy || plan.error || !useAlignReview.getState().isAdmin || currentAlignTarget()?.cacheKey !== target.cacheKey)
      return;
    const session = useLyricsAlignSession.getState();
    setBusy(true);
    setFailure("");
    try {
      if (base && !plan.rerun) await session.correct(base, plan.edits);
      else await session.start(plan.lyrics);
      onClose();
    } catch (error) {
      setFailure(error instanceof Error ? error.message : String(error));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      isOpen
      onClose={onClose}
      isDismissable={!busy}
      isKeyboardDismissDisabled={busy}
      hideCloseButton={busy}
      size="3xl"
      placement="center"
      scrollBehavior="inside"
      disableAnimation
      classNames={{
        base: "mx-2 my-3 max-h-[92dvh] overflow-hidden",
        header: "px-4 pt-4 pb-3 sm:px-6",
        body: "px-2 py-1 sm:px-4",
        footer: "px-4 py-3 sm:px-6",
      }}
    >
      <ModalContent>
        <ModalHeader className="border-divider flex-col gap-3 border-b">
          <div className="flex min-w-0 items-center gap-2 pr-7">
            <h2 className="shrink-0 text-lg">修订歌词</h2>
            <span className="text-foreground-500 truncate text-xs font-normal">{target.title}</span>
          </div>
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="bg-default-100 flex max-w-full gap-0.5 rounded-xl p-1">
              {(["全部", "待核对", "已修改"] as const).map(item => (
                <Button
                  key={item}
                  size="sm"
                  aria-pressed={filter === item}
                  className={clsx(
                    "h-8 min-w-0 gap-1 rounded-lg px-2 text-xs sm:px-3",
                    filter === item ? "bg-content1 text-foreground shadow-sm" : "text-foreground-500 bg-transparent",
                  )}
                  onPress={() => {
                    setFilter(item);
                    setEditing(null);
                  }}
                >
                  {item}
                  <span className={clsx("tabular-nums", item === "待核对" && counts[item] > 0 && "text-warning-600")}>
                    {counts[item]}
                  </span>
                </Button>
              ))}
            </div>
            <Button
              size="sm"
              variant="flat"
              radius="full"
              className="min-w-8 gap-1 px-2.5"
              aria-label={playing ? "暂停播放" : "继续播放"}
              onPress={() => usePlayList.getState().togglePlay()}
            >
              {playing ? <RiPauseFill size={16} /> : <RiPlayFill size={16} />}
              <span className="hidden sm:inline">{playing ? "暂停" : "播放"}</span>
            </Button>
          </div>
        </ModalHeader>
        <ModalBody className="min-h-0 gap-0 overflow-y-auto overscroll-contain">
          {counts[filter] === 0 && editing === null && (
            <p className="text-foreground-500 py-10 text-center text-sm">
              {filter === "待核对" ? "未发现需要核对的行" : "还没有修改"}
            </p>
          )}
          {rows.map((row, i) => {
            const expanded = editing === i;
            if (!expanded && ((filter === "待核对" && !warnings[i]) || (filter === "已修改" && !changed.has(i))))
              return null;
            const number = i + 1;
            return (
              <div
                key={i}
                aria-current={current === i ? "true" : undefined}
                className={clsx(
                  "border-divider/50 border-b py-1.5 last:border-0",
                  current === i ? "bg-primary/10 rounded-xl" : expanded && "bg-default-50 rounded-xl",
                )}
              >
                <div className="flex items-center gap-1 px-1 sm:gap-3 sm:px-2">
                  <button
                    type="button"
                    className="text-foreground-500 flex h-10 shrink-0 items-center gap-0.5 rounded-lg font-mono text-[11px] tabular-nums sm:text-xs"
                    aria-label={`跳转到第 ${number} 行 ${stamp(row.startMs)}`}
                    onClick={() => {
                      const player = usePlayList.getState();
                      // 从起点前开始听，才能判断首字是否被提前唱了。
                      player.seek(Math.max(0, row.startMs / 1000 - 0.8));
                      if (!player.isPlaying) player.togglePlay();
                    }}
                  >
                    <RiPlayFill size={14} />
                    {stamp(row.startMs)}
                  </button>
                  <button
                    type="button"
                    disabled={row.omit || busy}
                    aria-expanded={expanded}
                    aria-label={`编辑第 ${number} 行`}
                    className="flex min-h-11 min-w-0 flex-1 items-center justify-between gap-1 rounded-lg px-1.5 text-left"
                    onClick={() => setEditing(expanded ? null : i)}
                  >
                    <span className={clsx("min-w-0 text-sm wrap-anywhere", row.omit && "line-through opacity-45")}>
                      <span className="block font-medium">{row.text || "空行"}</span>
                      {row.romanization && (
                        <span className="text-foreground-500 block text-xs">{row.romanization}</span>
                      )}
                      {row.translation && (
                        <span className="text-foreground-500 mt-0.5 block text-xs">{row.translation}</span>
                      )}
                      {!row.omit && warnings[i] && (
                        <span className="text-warning-600 mt-1 block text-xs">{warnings[i]}</span>
                      )}
                      {!row.omit && changed.has(i) && (
                        <span className="text-success-600 mt-1 block text-xs">已修改</span>
                      )}
                    </span>
                    {!row.omit && <RiEditLine className="text-foreground-400 shrink-0" size={14} />}
                  </button>
                  <Button
                    size="sm"
                    variant={row.omit ? "flat" : "light"}
                    color={row.omit ? "primary" : "default"}
                    className="min-w-12 px-2"
                    aria-label={`${row.omit ? "恢复" : "排除"}第 ${number} 行`}
                    isDisabled={busy}
                    onPress={() => {
                      change(i, { omit: !row.omit });
                      setEditing(null);
                    }}
                  >
                    {row.omit ? "恢复" : "排除"}
                  </Button>
                </div>
                {expanded && (
                  <div className="flex flex-col gap-2 px-2 pt-1 pb-2 sm:px-3">
                    <Input
                      size="sm"
                      label="原文"
                      value={row.text}
                      onValueChange={text => change(i, { text })}
                      maxLength={20000}
                    />
                    <div className="grid gap-2 sm:grid-cols-2">
                      <Input
                        size="sm"
                        label="译文"
                        value={row.translation}
                        onValueChange={translation => change(i, { translation })}
                        maxLength={20000}
                      />
                      <Input
                        size="sm"
                        label="罗马音"
                        value={row.romanization}
                        onValueChange={romanization => change(i, { romanization })}
                        maxLength={20000}
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        size="sm"
                        variant="flat"
                        className="min-w-0"
                        onPress={() => change(i, { startMs: Math.max(0, row.startMs - 100) })}
                      >
                        提前 0.1 秒
                      </Button>
                      <Button
                        size="sm"
                        variant="flat"
                        className="min-w-0"
                        onPress={() => change(i, { startMs: row.startMs + 100 })}
                      >
                        延后 0.1 秒
                      </Button>
                      <Button
                        size="sm"
                        variant="flat"
                        className="min-w-0"
                        onPress={() => change(i, { startMs: Math.round(readPlaybackMs()) })}
                      >
                        设为当前进度
                      </Button>
                      <Button
                        size="sm"
                        variant="light"
                        className="min-w-0 gap-1 sm:ml-auto"
                        onPress={() => change(i, initial[i])}
                      >
                        <RiArrowGoBackLine size={14} />
                        还原本行
                      </Button>
                    </div>
                  </div>
                )}
              </div>
            );
          })}
        </ModalBody>
        <ModalFooter className="border-divider flex-col gap-2 border-t">
          {Boolean(failure || plan.error) && (
            <p role="alert" className="text-danger text-sm">
              {failure || plan.error}
            </p>
          )}
          <div className="flex flex-wrap items-center justify-end gap-2">
            <div className="text-foreground-500 mr-auto text-xs tabular-nums" aria-live="polite">
              {plan.omitted
                ? `排除 ${plan.omitted} 行 · 保留 ${rows.length - plan.omitted} 行`
                : base
                  ? "全站版本"
                  : "当前歌词"}
            </div>
            <Button variant="light" size="sm" className="min-w-0" isDisabled={busy} onPress={onClose}>
              取消
            </Button>
            <Button
              color="primary"
              size="sm"
              className="dark:text-black"
              isLoading={busy}
              isDisabled={!!plan.error || (!!base && !changed.size)}
              onPress={() => void submit()}
            >
              {plan.rerun ? "重新对齐并试听" : "生成试听草稿"}
            </Button>
          </div>
        </ModalFooter>
      </ModalContent>
    </Modal>
  );
}
