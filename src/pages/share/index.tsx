import { useCallback, useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router";

import { Button, Spinner } from "@heroui/react";
import { RiPauseFill, RiPlayFill } from "@remixicon/react";

import { isStaticDemo } from "@/common/offline-demo";
import { isValidBvid, parseShareParams } from "@/common/utils/share";
import { formatUrlProtocol } from "@/common/utils/url";
import Image from "@/components/image";
import { getWebInterfaceView, type WebInterfaceViewData } from "@/service/web-interface-view";
import { useModalStore } from "@/store/modal";
import { type PlayData, setSuppressAutoplayBlockedToast, usePlayList } from "@/store/play-list";
import { usePlayProgress } from "@/store/play-progress";

type State =
  | { status: "loading" }
  | { status: "ready"; data: WebInterfaceViewData; cid: string }
  | { status: "error"; message: string };

const CODE_MESSAGES: Record<number, string> = {
  [-400]: "分享链接里的视频号无效，请向分享的人重新要一份",
  [-404]: "这个视频不存在或已被删除，请向分享的人确认链接",
  [-403]: "这个视频需要权限才能访问，无法在这里播放",
  62002: "这个视频已被设为不可见，无法播放",
  62004: "这个视频还在审核中，稍后再试",
  62012: "这个视频仅UP主自己可见，无法播放",
};

const describeFailure = (error: unknown) => {
  const status = (error as { response?: { status?: number } })?.response?.status;
  if (status === 412 || status === 429) return "请求过于频繁被 B 站限流，请等一两分钟后再打开链接，不要连续刷新";
  if (status && status >= 500) return "B 站服务暂时不可用，稍后再打开链接试试";
  return "没能连上服务，请检查网络后重新打开链接";
};

const isShareTarget = (item: PlayData | undefined, bvid: string, cid: string) =>
  item?.bvid === bvid && item.cid === cid;

const Share = () => {
  const { bvid } = useParams();
  const { search } = useLocation();
  const navigate = useNavigate();
  const [state, setState] = useState<State>({ status: "loading" });
  const autoPlayed = useRef("");
  const isPlayingTarget = usePlayList(
    player =>
      state.status === "ready" && player.isPlaying && isShareTarget(player.getPlayItem(), state.data.bvid, state.cid),
  );

  const startFromBeginning = useCallback((data: WebInterfaceViewData, cid: string) => {
    const page = data.pages?.find(item => String(item.cid) === cid);
    // 新打开分享或切回分享目标时从头听，留在同一分集的暂停与续播则沿用播放栏的进度。
    usePlayProgress.getState().setCurrentTime(0);
    void usePlayList
      .getState()
      .play(
        {
          type: "mv",
          bvid: data.bvid,
          cid,
          title: data.title,
          cover: formatUrlProtocol(data.pic),
          ownerName: data.owner?.name,
          ownerMid: data.owner?.mid,
          playCount: data.stat?.view,
          duration: page?.duration ?? data.duration,
        },
        data,
      )
      .then(() => {
        // 同一首已在本机播放器里时 play() 只会恢复播放，进度要显式拨回开头
        const player = usePlayList.getState();
        if (isShareTarget(player.getPlayItem(), data.bvid, cid) && player.getAudio().currentTime > 1) player.seek(0);
      });
  }, []);

  useEffect(() => {
    if (!isValidBvid(bvid)) {
      setState({ status: "error", message: "分享链接不完整，请向分享的人重新要一份" });
      return;
    }
    let cancelled = false;
    let stopListening: (() => void) | undefined;
    setState({ status: "loading" });
    const { cid: wantedCid, pageIndex } = parseShareParams(search);
    getWebInterfaceView({ bvid })
      .then(res => {
        if (cancelled) return;
        if (res?.code !== 0 || !res.data?.pages?.length) {
          setState({
            status: "error",
            message: CODE_MESSAGES[res?.code] ?? `视频暂时无法播放（B 站返回：${res?.message || res?.code}）`,
          });
          return;
        }
        if (res.data.bvid !== bvid) {
          setState({ status: "error", message: "视频信息与分享链接不符，请向分享的人确认链接" });
          return;
        }
        const pages = res.data.pages;
        const page = new URLSearchParams(search).has("cid")
          ? pages.find(item => String(item.cid) === wantedCid)
          : (pages.find(item => item.page === pageIndex) ?? pages[0]);
        if (!page) {
          setState({ status: "error", message: "分享的分集不存在，请向分享的人确认链接" });
          return;
        }
        const cid = String(page.cid);
        setState({ status: "ready", data: res.data, cid });
        const key = `${bvid}:${cid}`;
        if (autoPlayed.current !== key) {
          autoPlayed.current = key;
          // 浏览器可能拒绝无手势的自动播放，此时停在已加载状态，由下方按钮完成播放
          setSuppressAutoplayBlockedToast(true);
          // 落地页的重点是歌词：真的播起来了再展开全屏播放器；被浏览器拦下时留在这个页面，
          // 由页面上的「播放」按钮（真实手势）起播，而不是盖一个没在播放的全屏页再弹报错
          const sameTrack = isShareTarget(usePlayList.getState().getPlayItem(), bvid, cid);
          const unsubscribe = usePlayList.subscribe((s, previous) => {
            // 切歌时上一首的播放标记可能短暂保留；离线演示则在入队时同步起播。
            if (!s.isPlaying || (!isStaticDemo && previous.isPlaying && !sameTrack)) return;
            if (!isShareTarget(s.getPlayItem(), bvid, cid)) return;
            cleanup();
            useModalStore.getState().openFullScreenPlayer();
          });
          const timer = window.setTimeout(() => cleanup(), 5000);
          const cleanup = () => {
            stopListening = undefined;
            unsubscribe();
            window.clearTimeout(timer);
            setSuppressAutoplayBlockedToast(false);
          };
          stopListening = cleanup;
          startFromBeginning(res.data, cid);
        }
      })
      .catch(error => {
        if (!cancelled) setState({ status: "error", message: describeFailure(error) });
      });
    return () => {
      cancelled = true;
      stopListening?.();
    };
  }, [bvid, search, startFromBeginning]);

  if (state.status === "loading") {
    return (
      <div className="flex h-full w-full items-center justify-center py-20">
        <Spinner />
      </div>
    );
  }

  if (state.status === "error") {
    return (
      <div className="flex h-full w-full flex-col items-center justify-center space-y-4 px-4 py-20 text-center">
        <span className="text-default-500">{state.message}</span>
        <Button color="primary" onPress={() => navigate("/", { replace: true })}>
          去首页逛逛
        </Button>
      </div>
    );
  }

  const { data, cid } = state;
  return (
    <div className="flex h-full w-full flex-col items-center justify-center gap-6 px-4 py-10">
      <Image
        src={formatUrlProtocol(data.pic)}
        alt={data.title}
        className="aspect-video w-full max-w-md rounded-xl object-cover shadow-lg"
      />
      <div className="flex max-w-md flex-col items-center gap-1 text-center">
        <h1 className="line-clamp-2 text-xl font-semibold break-words">{data.title}</h1>
        <span className="text-default-500 text-sm">{data.owner?.name}</span>
      </div>
      <div className="flex gap-3">
        <Button
          color="primary"
          startContent={isPlayingTarget ? <RiPauseFill size={18} /> : <RiPlayFill size={18} />}
          onPress={() => {
            const player = usePlayList.getState();
            if (isShareTarget(player.getPlayItem(), data.bvid, cid)) {
              const wasPlaying = player.isPlaying;
              player.togglePlay();
              if (wasPlaying) return;
            } else {
              startFromBeginning(data, cid);
            }
            useModalStore.getState().openFullScreenPlayer();
          }}
        >
          {isPlayingTarget ? "暂停" : "播放"}
        </Button>
        <Button variant="flat" onPress={() => useModalStore.getState().openFullScreenPlayer()}>
          查看歌词
        </Button>
      </div>
    </div>
  );
};

export default Share;
