import { useEffect, useRef, useState } from "react";

import { addToast, Button, Input, Modal, ModalBody, ModalContent, ModalHeader, Spinner } from "@heroui/react";

import { selectManual, getSongKeyword } from "@/common/utils/replace-invalid";
import { stripHtml } from "@/common/utils/str";
import { log } from "@/platform";
import { getReplacementParts, searchVideoPage } from "@/service/lyrics-align";
import { type LocalFavItem, useLocalFavItemsStore } from "@/store/local-fav-items";
import { usePlaylistSession } from "@/store/playlist-session";

import PartList from "./part-list";

type SearchVideoItem = Awaited<ReturnType<typeof searchVideoPage>>["list"][number];

interface Props {
  folderId: number;
  target: LocalFavItem | null;
  onClose: () => void;
  onReview: () => void;
}

const ManualSearchModal = ({ folderId, target, onClose, onReview }: Props) => {
  const [keyword, setKeyword] = useState("");
  const [results, setResults] = useState<SearchVideoItem[]>([]);
  const [selection, setSelection] = useState<{
    pages: ReplacementCandidate[];
    session: ReturnType<typeof usePlaylistSession.getState>;
    entry: typeof entry;
  }>();
  const parts = selection?.pages ?? [];
  const [loading, setLoading] = useState(false);
  const [opening, setOpening] = useState<string>();
  const [error, setError] = useState<string | null>(null);
  const [searched, setSearched] = useState(false);
  const pageRef = useRef({ page: 0, total: 1, keyword: "" });

  const epoch = useRef(0);
  const pending = useRef(false);
  const entry = useLocalFavItemsStore(s =>
    s.replaceLogs[folderId]?.find(l => l.id === String(target?.rid) || l.current?.rid === target?.rid),
  );
  const run = async (kw: string, page: number) => {
    if (pending.current || !target || !usePlaylistSession.getState().ready) return;
    if (target.bvid?.startsWith("BVdebug")) {
      setError("演示数据不访问 B 站");
      return;
    }
    pending.current = true;
    const current = epoch.current;
    const session = usePlaylistSession.getState();
    setLoading(true);
    setError(null);
    try {
      const res = await searchVideoPage(kw, page);
      if (current !== epoch.current || session !== usePlaylistSession.getState()) return;
      pageRef.current = { page, total: res.numPages, keyword: kw };
      setResults(prev => (page === 1 ? res.list : [...prev, ...res.list]));
      setSearched(true);
    } catch (err) {
      if (current !== epoch.current) return;
      log.warn("[invalid-log] 手动搜索替代视频失败", err instanceof Error ? err.message : err);
      setError(err instanceof Error ? err.message : "搜索失败");
    } finally {
      if (current === epoch.current) {
        pending.current = false;
        setLoading(false);
      }
    }
  };

  useEffect(() => {
    const generation = ++epoch.current;
    pending.current = false;
    setLoading(false);
    setOpening(undefined);
    if (!target) return;
    setSelection(undefined);
    const kw = getSongKeyword(
      target.partTitle && !/^P\d+$/i.test(target.partTitle) ? target.partTitle : target.publicTitle || target.title,
    );
    setKeyword(kw);
    setResults([]);
    setSearched(false);
    setError(null);
    return () => {
      epoch.current = generation + 1;
    };
  }, [target, folderId]);

  const replaceWith = (part: ReplacementCandidate) => {
    if (!target || !part.cid || !part.page) return;
    if (selection && (selection.session !== usePlaylistSession.getState() || selection.entry !== entry)) {
      setSelection(undefined);
      setError("歌单已变化，请重新搜索");
      setResults([]);
      return;
    }
    const ok = selectManual(folderId, target, part, entry);
    if (!ok) {
      addToast({ title: "该版本已存在、已试过或信息不完整", color: "warning" });
      return;
    }
    onClose();
    onReview();
  };

  const choose = async (cand: SearchVideoItem) => {
    const session = usePlaylistSession.getState();
    if (pending.current || !target || !session.ready) return;
    const current = epoch.current;
    pending.current = true;
    setOpening(cand.bvid);
    setError(null);
    try {
      const pages = await getReplacementParts(cand);
      if (current !== epoch.current || session !== usePlaylistSession.getState()) return;
      if (
        !pages.length ||
        pages.some(p => !p.cid || !p.page || p.bvid !== cand.bvid || p.aid !== cand.aid || p.pageCount !== pages.length)
      )
        throw Error("分集信息不完整，请重新选择");
      if (pages.length === 1) replaceWith(pages[0]);
      else setSelection({ pages, session, entry });
    } catch (err) {
      if (current === epoch.current && session === usePlaylistSession.getState())
        setError(err instanceof Error ? err.message : "读取分集失败");
    } finally {
      if (current === epoch.current) {
        pending.current = false;
        setOpening(undefined);
      }
    }
  };

  const { page, total, keyword: lastKeyword } = pageRef.current;

  return (
    <Modal isOpen={!!target} onClose={onClose} size="2xl" scrollBehavior="inside">
      <ModalContent>
        <ModalHeader className="flex-col items-start gap-1">
          {parts.length ? "选择分集" : "搜索其他版本"}
          <span className="text-foreground-500 w-full truncate text-xs font-normal">
            {parts[0]?.title ?? target?.title}
          </span>
        </ModalHeader>
        <ModalBody key={parts.length ? "parts" : "results"} className="pb-6">
          {parts.length ? (
            <>
              <Button size="sm" variant="light" className="self-start" onPress={() => setSelection(undefined)}>
                返回搜索结果
              </Button>
              <PartList parts={parts} onSelect={replaceWith} />
            </>
          ) : (
            <>
              <Input
                value={keyword}
                onValueChange={setKeyword}
                placeholder="输入歌名搜索"
                size="sm"
                onKeyDown={e => {
                  if (e.key === "Enter" && keyword.trim()) void run(keyword.trim(), 1);
                }}
                endContent={
                  <Button
                    size="sm"
                    color="primary"
                    isDisabled={!keyword.trim() || loading || !!opening}
                    onPress={() => void run(keyword.trim(), 1)}
                  >
                    搜索 B 站
                  </Button>
                }
              />
              {error && <div className="text-danger py-4 text-center text-sm">{error}</div>}
              {loading && !results.length && (
                <div className="flex items-center justify-center gap-2 py-8 text-sm">
                  <Spinner size="sm" />
                  搜索中…
                </div>
              )}
              {searched && !loading && !error && !results.length && (
                <div className="text-foreground-500 py-8 text-center text-sm">没有找到相关视频，换个关键词试试</div>
              )}
              <div className="flex flex-col gap-2">
                {results.map(cand => (
                  <div key={cand.bvid} className="flex flex-wrap items-center gap-3">
                    <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                      <div className="text-sm [overflow-wrap:anywhere]">{stripHtml(cand.title)}</div>
                      <div className="text-foreground-500 text-xs">
                        {cand.author}

                        {cand.duration ? ` · ${cand.duration}` : ""}
                      </div>
                    </div>
                    <Button
                      size="sm"
                      color="primary"
                      isDisabled={loading || !!opening}
                      isLoading={opening === cand.bvid}
                      onPress={() => void choose(cand)}
                      className="shrink-0"
                    >
                      选择此版本
                    </Button>
                  </div>
                ))}
              </div>
              {results.length > 0 && page < total && (
                <Button
                  variant="flat"
                  size="sm"
                  isLoading={loading}
                  isDisabled={!!opening}
                  onPress={() => void run(lastKeyword, page + 1)}
                >
                  加载更多
                </Button>
              )}
            </>
          )}
        </ModalBody>
      </ModalContent>
    </Modal>
  );
};

export default ManualSearchModal;
