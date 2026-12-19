import { lazy, Suspense, useEffect, useRef, useState } from "react";

import { addToast, Button, Modal, ModalBody, ModalContent, ModalHeader } from "@heroui/react";
import { RiPauseFill, RiPlayFill, RiStopFill } from "@remixicon/react";

import { useIsMobileLayout } from "@/common/hooks/use-responsive";
import {
  confirmReplacement,
  findAnother,
  pauseReplacement,
  removeInvalidItem,
  selectManual,
  undoReplacement,
} from "@/common/utils/replace-invalid";
import { parseDuration } from "@/common/utils/time";
import { openBiliVideoLink } from "@/common/utils/url";
import { getReplacementParts } from "@/service/lyrics-align";
import { type ReplaceLog, useLocalFavItemsStore } from "@/store/local-fav-items";
import { usePlaylistSession } from "@/store/playlist-session";
import { setPreviewHost } from "@/store/replacement-preview";

import PartList from "./part-list";
import { usePreview } from "./use-preview";

interface Props {
  folderId: number;
  isOpen: boolean;
  onClose: () => void;
  onManualSearch: (log: ReplaceLog) => void;
}
const ReviewTools =
  process.env.BIU_SANDBOX === "true" ? lazy(() => import("@/components/sandbox-identity/review-tools")) : null;
const empty: ReplaceLog[] = [];
function Track({ label, item }: { label: string; item: NonNullable<ReplaceLog["current"]> | ReplacementCandidate }) {
  const seconds = parseDuration(item.duration);
  const part = item.partTitle !== "P" + item.page ? item.partTitle : undefined;
  const hasPartInTitle = item.page && item.title.includes(" · P" + item.page + " ");
  const info = [
    !hasPartInTitle && item.page && (item.page > 1 || part || ("pageCount" in item && (item.pageCount ?? 0) > 1))
      ? "P" + item.page
      : undefined,
    hasPartInTitle ? undefined : part,
    item.ownerName,
    seconds ? Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0") : undefined,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <div className="flex min-w-0 flex-1 items-start gap-3 text-sm">
      <span className={label === "推荐" ? "text-primary shrink-0" : "text-foreground-500 shrink-0"}>{label}</span>
      <div className="min-w-0 [overflow-wrap:anywhere]">
        <div className="font-medium">{item.title}</div>
        {info && <div className="text-foreground-500 mt-0.5 text-xs">{info}</div>}
      </div>
    </div>
  );
}
function BiliButton({ item, label = "在 B 站打开" }: { item?: { bvid?: string; page?: number }; label?: string }) {
  const bvid = item?.bvid;
  if (!bvid) return null;
  return (
    <Button size="sm" variant="light" onPress={() => openBiliVideoLink({ type: "mv", bvid, pageIndex: item?.page })}>
      {label}
    </Button>
  );
}

export default function InvalidLogModal({ folderId: id, isOpen, onClose, onManualSearch }: Props) {
  const mobile = useIsMobileLayout();
  const logs = useLocalFavItemsStore(s => s.replaceLogs[id]) ?? empty;
  const { preview, toggle, stop } = usePreview(isOpen, logs);
  const [more, setMore] = useState<string>();
  const [selection, setSelection] = useState<{
    log: ReplaceLog;
    pages: ReplacementCandidate[];
    session: ReturnType<typeof usePlaylistSession.getState>;
  }>();
  const [opening, setOpening] = useState<ReplaceLog>();
  const [busy, setBusy] = useState<ReplaceLog>();
  const epoch = useRef(0);
  useEffect(
    () => () => {
      epoch.current++;
    },
    [id, isOpen],
  );
  const choosePart = async (log: ReplaceLog) => {
    const c = log.proposal;
    const session = usePlaylistSession.getState();
    if (!c || opening || !session.ready) return;
    const generation = epoch.current;
    setOpening(log);
    try {
      const pages = await getReplacementParts(c);
      if (
        epoch.current !== generation ||
        session !== usePlaylistSession.getState() ||
        !useLocalFavItemsStore.getState().replaceLogs[id]?.includes(log)
      )
        return;
      if (
        !pages.some(p => p.cid === c.cid) ||
        pages.some(p => p.bvid !== c.bvid || !p.cid || !p.page || p.pageCount !== pages.length)
      )
        throw Error("分集信息已变化，请换一个版本");
      if (pages.length === 1) return void addToast({ title: "该视频只有一集" });
      stop();
      setSelection({ log, pages, session });
    } catch (e) {
      if (epoch.current === generation && session === usePlaylistSession.getState())
        addToast({ title: e instanceof Error ? e.message : "读取分集失败", color: "danger" });
    } finally {
      setOpening(undefined);
    }
  };
  const run = async (l: ReplaceLog, confirm: boolean) => {
    stop();
    setMore(undefined);
    const generation = epoch.current;
    setBusy(l);
    try {
      if (confirm) {
        const ok = await confirmReplacement(id, l, () => epoch.current === generation);
        if (epoch.current === generation)
          addToast({ title: ok ? "已替换" : "记录已变化，请重新核对", color: ok ? "success" : "warning" });
      } else await findAnother(id, l);
    } catch (e) {
      if (epoch.current === generation)
        addToast({ title: e instanceof Error ? e.message : "核验未完成", color: "danger" });
    } finally {
      setBusy(undefined);
    }
  };
  return (
    <>
      <Modal
        isOpen={isOpen}
        onClose={() => {
          epoch.current++;
          stop();
          setMore(undefined);
          setSelection(undefined);
          onClose();
        }}
        disableAnimation
        classNames={{
          wrapper: "pb-[calc(88px+var(--safe-bottom))]",
          base: "max-h-[calc(100dvh-120px-var(--safe-bottom))]",
        }}
        size="2xl"
        scrollBehavior="inside"
      >
        <ModalContent>
          <ModalHeader className="flex-wrap items-center gap-x-4 pr-12">
            替换失效歌曲
            {ReviewTools && (
              <Suspense>
                <ReviewTools folderId={id} modal />
              </Suspense>
            )}
          </ModalHeader>
          <ModalBody className="pb-6">
            {!logs.length && <div className="text-foreground-500 py-10 text-center text-sm">这个歌单没有失效歌曲</div>}
            {logs.map(l => (
              <div
                id={process.env.BIU_SANDBOX === "true" ? "review-" + l.id : undefined}
                key={l.id}
                className="bg-content2 flex min-w-0 flex-col gap-3 rounded-xl p-4"
              >
                <div className="flex items-start gap-2">
                  <Track label="原曲" item={l.original} />
                  <span className="shrink-0 text-xs">
                    {l.proposal ? (
                      <span className="text-primary">待确认</span>
                    ) : l.status === "error" ? (
                      <span className="text-danger">查询出错</span>
                    ) : l.current && !l.expectedInvalid ? (
                      <span className="text-success">{l.mode === "auto" ? "已自动替换" : "已替换"}</span>
                    ) : l.paused ? (
                      "已暂缓"
                    ) : (
                      "待处理"
                    )}
                  </span>
                </div>
                {l.current && <Track label={l.expectedInvalid ? "失效" : "当前"} item={l.current} />}
                {l.proposal && (
                  <div className="border-divider flex items-center gap-2 border-t pt-3">
                    <Track label="推荐" item={l.proposal} />
                    {!mobile && <BiliButton item={l.proposal} />}
                    <Button
                      size="sm"
                      color="primary"
                      variant="flat"
                      isDisabled={!!busy}
                      startContent={
                        preview?.log === l && preview.loading ? (
                          <RiStopFill size={16} />
                        ) : preview?.log === l && preview.playing ? (
                          <RiPauseFill size={16} />
                        ) : (
                          <RiPlayFill size={16} />
                        )
                      }
                      onPress={() => void toggle(l)}
                    >
                      {preview?.log === l ? (preview.loading ? "取消" : preview.playing ? "暂停" : "继续") : "试听"}
                    </Button>
                  </div>
                )}
                {l.reason && !l.paused && <div className="text-foreground-500 text-xs">{l.reason}</div>}
                <div className="flex flex-wrap items-center gap-2">
                  {l.proposal && (
                    <Button
                      size="sm"
                      color="primary"
                      isLoading={busy === l}
                      isDisabled={!!busy}
                      onPress={() => void run(l, true)}
                    >
                      替换
                    </Button>
                  )}
                  <Button size="sm" variant="flat" isDisabled={!!busy} onPress={() => void run(l, false)}>
                    {l.proposal ? "换一个" : l.status === "error" ? "重试" : l.paused ? "重新查找" : "查找推荐"}
                  </Button>
                  <Button
                    size="sm"
                    variant="flat"
                    isDisabled={!!busy}
                    onPress={() => {
                      stop();
                      onManualSearch(l);
                    }}
                  >
                    搜索
                  </Button>
                  {l.proposal?.cid && l.proposal.pageCount !== 1 && (
                    <Button
                      size="sm"
                      variant="flat"
                      isDisabled={!!busy || !!opening}
                      isLoading={opening === l}
                      onPress={() => void choosePart(l)}
                    >
                      选集
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="light"
                    className="ml-auto"
                    aria-expanded={more === l.id}
                    isDisabled={!!busy}
                    onPress={() => setMore(more === l.id ? undefined : l.id)}
                  >
                    {more === l.id ? "收起" : "更多"}
                  </Button>
                </div>
                {more === l.id && (
                  <div className="border-divider flex flex-wrap justify-end gap-1 border-t pt-2">
                    {mobile && <BiliButton item={l.proposal} />}
                    {l.current?.page && <BiliButton item={l.current} label="打开当前版本" />}
                    {l.original.page && <BiliButton item={l.original} label="打开原曲" />}
                    {l.proposal && (
                      <Button
                        size="sm"
                        variant="light"
                        isDisabled={!!busy}
                        onPress={() => {
                          setMore(undefined);
                          pauseReplacement(id, l);
                        }}
                      >
                        暂不替换
                      </Button>
                    )}
                    {l.current ? (
                      <Button
                        size="sm"
                        variant="light"
                        onPress={() => {
                          if (!undoReplacement(id, l)) addToast({ title: "原曲已存在或歌单已变化", color: "warning" });
                        }}
                      >
                        撤销替换
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="light"
                        color="danger"
                        isDisabled={!!busy}
                        onPress={() => removeInvalidItem(id, l)}
                      >
                        从歌单删除
                      </Button>
                    )}
                  </div>
                )}
              </div>
            ))}
          </ModalBody>
          {preview && (
            <div ref={setPreviewHost} className="fixed inset-x-0 bottom-0 z-50 h-[calc(88px+var(--safe-bottom))]" />
          )}
        </ModalContent>
      </Modal>
      {selection && isOpen && logs.includes(selection.log) && (
        <Modal isOpen onClose={() => setSelection(undefined)} size="2xl" scrollBehavior="inside">
          <ModalContent>
            <ModalHeader className="flex-col gap-1">
              选择分集
              <span className="text-foreground-500 truncate text-xs font-normal">{selection.log.proposal?.title}</span>
            </ModalHeader>
            <ModalBody className="pb-6">
              <PartList
                parts={selection.pages}
                current={selection.log.proposal?.cid}
                onSelect={part => {
                  const { log, session } = selection;
                  if (
                    session !== usePlaylistSession.getState() ||
                    (part.cid !== log.proposal?.cid && !selectManual(id, log.original, part, log))
                  ) {
                    addToast({ title: "歌单已变化或已收藏此版本", color: "warning" });
                  }
                  setSelection(undefined);
                }}
              />
            </ModalBody>
          </ModalContent>
        </Modal>
      )}
    </>
  );
}
