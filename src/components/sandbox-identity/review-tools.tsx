import { useEffect, useState, useRef, useCallback } from "react";

import { Button, addToast } from "@heroui/react";

import { useFavoritesStore } from "@/store/favorite";
import { useLocalFavItemsStore as store } from "@/store/local-fav-items";
import { usePlaylistSession } from "@/store/playlist-session";
import { type ReviewStats, type ReviewFault } from "@shared/sandbox";

import {
  reviewSongs,
  reviewCases,
  reviewFolderId as id,
  reviewVideo,
} from "../../../biu-align-server/src/lib/review-catalog";
import { reviewControl, seedReview } from "./review-data";

const message = (error: unknown) =>
  addToast({ title: error instanceof Error ? error.message : "演示操作失败", color: "danger" });
function Controls({ modal, open }: { modal?: boolean; open?: () => void }) {
  const session = usePlaylistSession();
  const exists = useFavoritesStore(s => s.createdFavorites.some(f => f.id === id));
  const [busy, setBusy] = useState(false);
  const [stats, setStats] = useState<ReviewStats>();
  const [latest, setLatest] = useState("");
  const [selected, setSelected] = useState(-1);
  const [expanded, setExpanded] = useState(false);
  const started = useRef(false);
  const reset = useCallback(async () => {
    setBusy(true);
    try {
      await seedReview();
      setSelected(-1);
      setExpanded(false);
      open?.();
    } catch (e) {
      message(e);
    } finally {
      setBusy(false);
    }
  }, [open]);
  useEffect(() => {
    if (!session.ready || modal || exists || started.current) return;
    started.current = true;
    void reset();
  }, [session.ready, modal, exists, reset]);
  useEffect(() => {
    if (!expanded) return;
    let request = 0;
    let previous: ReviewStats | undefined;
    const read = (event?: Event) => {
      const current = ++request;
      reviewControl().then(s => {
        if (current !== request) return;
        const path = event instanceof CustomEvent ? event.detail : undefined;
        if (previous && path) {
          const delta = s.search + s.detail - previous.search - previous.detail;
          const label = path === "/replacements/verify" ? "核验" : path === "/replacements/search" ? "搜索" : "推荐";
          setLatest(delta >= 0 ? "本次" + label + " +" + delta : "");
        } else setLatest("");
        previous = s;
        setStats(s);
      }, message);
    };
    read();
    window.addEventListener("review-counts", read);
    return () => {
      request++;
      window.removeEventListener("review-counts", read);
    };
  }, [expanded]);
  const jump = (i: number) => {
    setSelected(i);
    if (i < 0) return;
    const rid = reviewVideo(i, 0).aid;
    const row = document.getElementById("review-" + rid);
    if (!row) return addToast({ title: "该记录已移除，可重置测试", color: "warning" });
    row.scrollIntoView({ block: "start" });
    row.animate([{ outline: "2px solid currentColor" }, { outline: "2px solid transparent" }], { duration: 1300 });
  };
  const recover = () => {
    const s = store.getState();
    const rid = String(reviewVideo(selected, 0).aid);
    const log = s.replaceLogs[id]?.find(l => l.id === rid);
    if (!log || log.current) return addToast({ title: "请选择尚未替换的失效原曲", color: "warning" });
    s.updateInvalidFlags(id, new Set(), new Set([rid]));
    s.pruneReplaceLogs(id);
    addToast({ title: reviewSongs[selected] + " 已恢复，待确认记录已移除", color: "success" });
  };
  const fault = async (value: ReviewFault) => {
    setBusy(true);
    try {
      setStats(await reviewControl({ fault: value }));
      window.dispatchEvent(new Event("review-counts"));
    } catch (e) {
      message(e);
    } finally {
      setBusy(false);
    }
  };
  if (!modal) {
    if (exists || busy || !session.ready) return null;
    return (
      <Button size="sm" onPress={() => void reset()}>
        生成测试歌单
      </Button>
    );
  }
  return (
    <details
      className="text-foreground-500 text-xs font-normal"
      open={expanded}
      onToggle={e => setExpanded(e.currentTarget.open)}
    >
      <summary className="cursor-pointer py-1">沙盒工具</summary>
      <div className="bg-default-100 mt-1 flex flex-wrap items-center gap-2 rounded-xl p-2">
        <select
          aria-label="定位测试场景"
          className="bg-content1 text-foreground max-w-full rounded-lg p-2"
          value={selected}
          onChange={e => jump(Number(e.target.value))}
        >
          <option value={-1}>定位歌曲</option>
          {reviewCases.map((c, i) => (
            <option key={c} value={i}>
              {reviewSongs[i]} · {c}
            </option>
          ))}
        </select>
        {selected >= 0 && (
          <Button size="sm" variant="flat" onPress={recover}>
            模拟原曲恢复《{reviewSongs[selected]}》
          </Button>
        )}
        <select
          aria-label="下一次模拟请求"
          disabled={busy}
          className="bg-content1 text-foreground max-w-full rounded-lg p-2"
          value={stats?.fault ?? "normal"}
          onChange={e => void fault(e.target.value as ReviewFault)}
        >
          <option value="normal">下次请求 · 正常</option>
          <option value="removed">候选下架</option>
          <option value="timeout">模拟超时</option>
          <option value="429">模拟 429</option>
        </select>
        <Button
          size="sm"
          variant="flat"
          isLoading={busy}
          isDisabled={!session.ready}
          onPress={() => {
            if (window.confirm("重置测试歌单？本次演示中的替换和选择将被清除。")) void reset();
          }}
        >
          重置测试歌单
        </Button>
        {stats && (
          <span className="text-foreground-600">
            假 B 站 · 检测 {stats.detect} / 搜索 {stats.search} / 核验 {stats.detail} · 共{" "}
            {stats.detect + stats.search + stats.detail} 次
            {latest && <strong className="text-primary ml-2">{latest}</strong>}
          </span>
        )}
      </div>
    </details>
  );
}
export default function ReviewTools(props: { folderId: number; modal?: boolean; open?: () => void }) {
  return props.folderId === id ? <Controls {...props} /> : null;
}
