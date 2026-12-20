import React, { useCallback, useEffect, useRef, useState } from "react";

import { addToast, Spinner, Tab, Tabs } from "@heroui/react";
import { RiPlayFill } from "@remixicon/react";

import { useIsMobileLayout } from "@/common/hooks/use-responsive";
import { useWebGuest } from "@/common/hooks/use-web-guest";
import { shareSong } from "@/common/utils/share";
import AsyncButton from "@/components/async-button";
import ScrollContainer, { type ScrollRefObject } from "@/components/scroll-container";
import platform, { isWeb } from "@/platform";
import { getMusicComprehensiveWebRank, type Data as MusicItem } from "@/service/music-comprehensive-web-rank";
import { getPublicRegionRank, getRegionFeedRcmd, type Archive } from "@/service/web-interface-region-feed-rcmd";
import { useModalStore } from "@/store/modal";
import { usePlayList } from "@/store/play-list";
import { useSettings } from "@/store/settings";

import type { RecommendItem } from "./types";

import MusicRecommendGridList from "./grid-list";
import MusicRecommendList from "./list";
import NewMusicTop from "./new-music-top";

const PAGE_SIZE = 20;
const REGION_PAGE_SIZE = 15;
const REGION_WEB_LOCATION = "333.40138";

type RecommendTabKey = "music" | "guichu" | "pop";

type RecommendLoadError = {
  scope: "initial" | "more";
  message: string;
};

const REGION_MAP: Record<Exclude<RecommendTabKey, "pop">, number> = {
  music: 1003,
  guichu: 1007,
};

class RecommendApiError extends Error {}

const getRecommendErrorMessage = (error: unknown) => {
  if (error instanceof RecommendApiError) {
    return `B 站推荐接口返回异常（${error.message}），请稍后手动重试。`;
  }

  const requestError = error as {
    code?: string;
    response?: { status?: number };
  };
  const status = requestError?.response?.status;

  if (status === 412 || (status && status >= 500)) {
    return requestError instanceof Error ? requestError.message : `推荐服务异常（${status}），请稍后手动重试。`;
  }
  if (status === 429) {
    return "请求过于频繁，请稍后再手动重试，避免继续触发限流。";
  }
  if (status === 401 || status === 403) {
    return isWeb
      ? "B 站拒绝了推荐请求，请确认登录状态或 Web 网络代理后手动重试。"
      : "B 站拒绝了推荐请求，请确认登录状态后手动重试。";
  }
  if (requestError?.code === "ERR_NETWORK" || requestError?.code === "ECONNABORTED") {
    return isWeb
      ? "无法连接 B 站推荐服务，请检查网络或 Web 网络代理后手动重试。"
      : "无法连接 B 站推荐服务，请检查网络后手动重试。";
  }

  return "推荐内容暂时无法加载，请稍后手动重试。";
};

const normalizeRankItem = (item: MusicItem): RecommendItem => {
  const archive = item.related_archive;
  return {
    id: item.id,
    aid: Number(item.aid) || undefined,
    bvid: archive?.bvid || item.bvid,
    title: archive?.title || item.music_title,
    cover: archive?.cover || item.cover,
    author: archive?.username || item.author,
    authorMid: archive?.uid,
    playCount: archive?.vv_count,
    duration: archive?.duration,
  };
};

const normalizeRegionItem = (item: Archive, fallbackId: string | number): RecommendItem => {
  return {
    id: item.aid ?? item.bvid ?? item.trackid ?? fallbackId,
    aid: item.aid,
    bvid: item.bvid,
    title: item.title || "",
    cover: item.cover,
    author: item.author?.name,
    authorMid: item.author?.mid,
    playCount: item.stat?.view,
    duration: item.duration,
  };
};

const MusicRecommend = () => {
  const guest = useWebGuest();
  return <RecommendContent key={String(guest)} guest={guest} />;
};

const RecommendContent = ({ guest }: { guest: boolean }) => {
  const scrollerRef = useRef<ScrollRefObject>(null);
  const isMobileLayout = useIsMobileLayout();

  const [list, setList] = useState<RecommendItem[]>([]);
  const [hasMore, setHasMore] = useState(false);
  const [initialLoading, setInitialLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadError, setLoadError] = useState<RecommendLoadError | null>(null);
  const pageRef = useRef(1);
  const [activeTab, setActiveTab] = useState<RecommendTabKey>("music");
  const scrollRestoreRef = useRef<{ tab: RecommendTabKey; top: number } | null>(null);
  const [popLayoutVersion, setPopLayoutVersion] = useState(0);

  const displayMode = useSettings(state => state.displayMode);
  const listKey = `${activeTab}-${displayMode}-${activeTab === "pop" ? popLayoutVersion : 0}`;

  const getScrollElement = useCallback(() => {
    return (scrollerRef.current?.getViewport() as HTMLElement | null) ?? null;
  }, []);

  const handlePopLayoutChange = useCallback(() => {
    setPopLayoutVersion(prev => prev + 1);
  }, []);

  const fetchPage = useCallback(
    async (pn: number = 1) => {
      if (activeTab === "pop") {
        const res = await getMusicComprehensiveWebRank({ pn, ps: PAGE_SIZE, web_location: "333.1351" });
        const items = res?.data?.list ?? [];
        if (res.code === 0) {
          const normalized = items.map(normalizeRankItem);
          setList(prev => (pn === 1 ? normalized : [...prev, ...normalized]));
          setHasMore(items.length === PAGE_SIZE);
        } else {
          throw new RecommendApiError(res.message || `错误码 ${res.code}`);
        }
        return;
      }

      if (guest) {
        const res = await getPublicRegionRank(activeTab);
        const items = res?.data?.list;
        if (res?.code !== 0 || !Array.isArray(items) || !items.length) {
          throw new RecommendApiError(res?.code ? res.message || String(res.code) : "公开榜单暂无数据");
        }
        setList(
          items.map((item, index) =>
            normalizeRegionItem({ ...item, cover: item.pic.replace(/^http:/, "https:"), author: item.owner }, index),
          ),
        );
        setHasMore(false);
        return;
      }

      const res = await getRegionFeedRcmd({
        display_id: pn,
        request_cnt: REGION_PAGE_SIZE,
        from_region: REGION_MAP[activeTab],
        device: "web",
        plat: 30,
        web_location: REGION_WEB_LOCATION,
      });
      const items = res?.data?.archives ?? [];
      if (res.code === 0) {
        const normalized = items.map((item, index) => normalizeRegionItem(item, `${pn}-${index}`));
        setList(prev => (pn === 1 ? normalized : [...prev, ...normalized]));
        setHasMore(items.length === REGION_PAGE_SIZE);
      } else {
        throw new RecommendApiError(res.message || `错误码 ${res.code}`);
      }
    },
    [activeTab, guest],
  );

  const loadMore = useCallback(
    async (force = false) => {
      if (initialLoading || loadingMore || (!hasMore && !force)) return;

      const previousPage = pageRef.current;
      const nextPage = previousPage + 1;
      setLoadingMore(true);
      setLoadError(null);
      pageRef.current = nextPage;

      try {
        await fetchPage(nextPage);
      } catch (error) {
        pageRef.current = previousPage;
        setHasMore(false);
        setLoadError({ scope: "more", message: getRecommendErrorMessage(error) });
      } finally {
        setLoadingMore(false);
      }
    },
    [fetchPage, hasMore, initialLoading, loadingMore],
  );

  const init = useCallback(async () => {
    setInitialLoading(true);
    setLoadError(null);
    setHasMore(false);
    setLoadingMore(false);
    pageRef.current = 1;

    try {
      await fetchPage(1);
    } catch (error) {
      setList([]);
      setHasMore(false);
      setLoadError({ scope: "initial", message: getRecommendErrorMessage(error) });
    } finally {
      setInitialLoading(false);
    }
  }, [fetchPage]);

  useEffect(() => {
    void init();
  }, [init]);

  const handleRetry = useCallback(() => {
    if (loadError?.scope === "more") {
      return loadMore(true);
    }
    return init();
  }, [init, loadError?.scope, loadMore]);

  useEffect(() => {
    if (initialLoading) return;
    const restore = scrollRestoreRef.current;
    if (!restore || restore.tab !== activeTab) return;
    const viewport = getScrollElement();
    if (!viewport) return;
    const top = restore.top;
    requestAnimationFrame(() => {
      viewport.scrollTop = top;
      scrollRestoreRef.current = null;
    });
  }, [activeTab, getScrollElement, initialLoading, list.length]);

  const handlePlayAll = useCallback(async () => {
    const items = list
      .map(item => {
        return {
          type: "mv" as const,
          bvid: item.bvid,
          title: item.title,
          cover: item.cover,
          ownerName: item.author,
          ownerMid: item.authorMid,
          playCount: item.playCount,
          duration: item.duration,
        };
      })
      .filter(item => Boolean(item.bvid));

    if (!items.length) {
      addToast({ title: "暂无可播放内容", color: "warning" });
      return;
    }

    await usePlayList.getState().addList(items);
    addToast({ title: `已添加 ${items.length} 首到播放列表`, color: "success" });
  }, [list]);

  const handleMenuAction = useCallback(async (key: string, item: RecommendItem) => {
    if (!item.bvid && key !== "favorite") {
      addToast({ title: "暂无可播放内容", color: "warning" });
      return;
    }
    switch (key) {
      case "favorite":
        if (!item.aid) {
          addToast({ title: "该项目无法收藏", color: "warning" });
          return;
        }
        useModalStore.getState().onOpenFavSelectModal({
          rid: Number(item.aid),
          type: 2,
          title: item.title,
          itemInfo: {
            title: item.title,
            cover: item.cover,
            bvid: item.bvid,
            ownerName: item.author,
            ownerMid: item.authorMid,
            duration: item.duration,
            playCount: item.playCount,
          },
        });
        break;
      case "play-next":
        usePlayList.getState().addToNext({
          type: "mv",
          title: item.title,
          cover: item.cover,
          bvid: item.bvid,
          sid: Number(item.id) || undefined,
          ownerName: item.author,
          playCount: item.playCount,
          duration: item.duration,
        });
        addToast({ title: "已添加到下一首播放", color: "success" });
        break;
      case "add-to-playlist":
        usePlayList.getState().addList([
          {
            type: "mv",
            title: item.title,
            cover: item.cover,
            bvid: item.bvid,
            sid: Number(item.id) || undefined,
            ownerName: item.author,
            playCount: item.playCount,
            duration: item.duration,
          },
        ]);
        addToast({ title: "已添加到播放列表", color: "success" });
        break;
      case "download-audio":
        await platform.addMediaDownloadTask({
          outputFileType: "audio",
          title: item.title,
          cover: item.cover,
          bvid: item.bvid,
        });
        addToast({
          title: "已添加下载任务",
          color: "success",
        });
        break;
      case "download-video":
        await platform.addMediaDownloadTask({
          outputFileType: "video",
          title: item.title,
          cover: item.cover,
          bvid: item.bvid,
        });
        addToast({
          title: "已添加下载任务",
          color: "success",
        });
        break;
      case "share":
        void shareSong({ bvid: item.bvid });
        break;
      case "bililink":
        if (item.bvid) {
          platform.openExternal(`https://www.bilibili.com/video/${item.bvid}`);
        }
        break;
      default:
        break;
    }
  }, []);

  return (
    <ScrollContainer pageScroll enableBackToTop ref={scrollerRef} className="h-full w-full px-4">
      <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
        <Tabs
          variant="solid"
          size={isMobileLayout ? "md" : "lg"}
          radius="md"
          classNames={{
            cursor: "rounded-medium",
          }}
          selectedKey={activeTab}
          onSelectionChange={key => {
            const nextTab = key as RecommendTabKey;
            const viewport = getScrollElement();
            if (viewport) {
              scrollRestoreRef.current = { tab: nextTab, top: viewport.scrollTop };
            }
            setActiveTab(nextTab);
          }}
        >
          <Tab key="music" title="音乐" />
          <Tab key="guichu" title="鬼畜" />
          <Tab key="pop" title="流行" />
        </Tabs>
        <AsyncButton
          color="primary"
          size={isMobileLayout ? "sm" : "md"}
          startContent={<RiPlayFill size={18} />}
          isDisabled={initialLoading || list.length === 0}
          onPress={handlePlayAll}
          className="dark:text-black"
        >
          全部播放
        </AsyncButton>
      </div>
      {activeTab === "pop" && <NewMusicTop onLayoutChange={handlePopLayoutChange} />}
      <div className="relative">
        {!(loadError?.scope === "initial" && list.length === 0) &&
          (displayMode === "card" ? (
            <MusicRecommendGridList
              key={listKey}
              items={list}
              hasMore={hasMore}
              loading={loadingMore}
              onLoadMore={loadMore}
              getScrollElement={getScrollElement}
              onMenuAction={handleMenuAction}
            />
          ) : (
            <MusicRecommendList
              key={listKey}
              items={list}
              hasMore={hasMore}
              loading={loadingMore}
              onLoadMore={loadMore}
              getScrollElement={getScrollElement}
              onMenuAction={handleMenuAction}
            />
          ))}
        {initialLoading && list.length === 0 && (
          <div className="flex h-[40vh] items-center justify-center">
            <Spinner size="lg" />
          </div>
        )}
        {loadError && !initialLoading && (
          <div className="flex min-h-40 flex-col items-center justify-center gap-3 px-4 text-center" role="alert">
            <p className="font-medium">{loadError.scope === "more" ? "更多推荐加载失败" : "推荐内容加载失败"}</p>
            <p className="text-foreground-500 text-sm">{loadError.message}</p>
            <AsyncButton color="primary" variant="flat" onPress={handleRetry}>
              {loadError.scope === "more" ? "重试加载更多" : "重新加载"}
            </AsyncButton>
          </div>
        )}
      </div>
    </ScrollContainer>
  );
};

export default MusicRecommend;
