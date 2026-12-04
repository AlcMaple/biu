import { useCallback, useEffect, useState } from "react";
import { useParams } from "react-router";

import { isBiliRateLimitCode } from "@/common/utils/bili-rate-limit";
import { FavMediaResponseError, getAllFavMedia } from "@/common/utils/fav";
import { describeShareFailure, isValidFolderId, SHARE_RATE_LIMIT_MESSAGE } from "@/common/utils/share";
import { getFavFolderInfo } from "@/service/fav-folder-info";
import { usePlayList, type PlayItem } from "@/store/play-list";
import { usePlayProgress } from "@/store/play-progress";

import FolderLanding, { type FolderLandingState } from "./folder-landing";

const CODE_MESSAGES: Record<number, string> = {
  [-400]: "分享链接里的歌单号无效，请向分享的人重新要一份",
  [-403]: "这个歌单是私密的，无法收听。请让分享的人把它设为公开",
  11010: "这个歌单不存在或已被删除，请向分享的人确认链接",
};

const describeFolderResponse = (code?: number, message?: string) => {
  if (isBiliRateLimitCode(code)) return SHARE_RATE_LIMIT_MESSAGE;
  if (!code) return "歌单暂时无法打开，稍后再打开链接试试";
  return CODE_MESSAGES[code] ?? `歌单暂时无法打开（B 站返回：${message || code}）`;
};

const ShareFolder = () => {
  const { id } = useParams();
  const [state, setState] = useState<FolderLandingState>({ status: "loading" });

  const start = useCallback((medias: PlayItem[], index?: number) => {
    // 收听者应当从头听，而不是续上本机之前的进度
    usePlayProgress.getState().setCurrentTime(0);
    if (index === undefined) {
      void usePlayList.getState().playList(medias);
    } else {
      // 和自己的歌单一致：点某一首只播这一首，不重建队列
      void usePlayList.getState().play(medias[index]);
    }
  }, []);

  useEffect(() => {
    if (!isValidFolderId(id)) {
      setState({ status: "error", message: "分享链接不完整，请向分享的人重新要一份" });
      return;
    }
    let cancelled = false;
    setState({ status: "loading" });
    getFavFolderInfo({ media_id: id })
      .then(async res => {
        if (cancelled) return;
        if (res?.code !== 0 || !res.data) {
          setState({
            status: "error",
            message: describeFolderResponse(res?.code, res?.message),
          });
          return;
        }
        const medias = await getAllFavMedia({ id, throwOnLoadFailure: true });
        if (cancelled) return;
        if (!medias.length) {
          setState({ status: "error", message: "这个歌单里没有可播放的内容" });
          return;
        }
        setState({
          status: "ready",
          title: res.data.title,
          cover: res.data.cover,
          ownerName: res.data.upper?.name,
          medias,
        });
      })
      .catch(error => {
        if (cancelled) return;
        setState({
          status: "error",
          message:
            error instanceof FavMediaResponseError ? describeFolderResponse(error.code) : describeShareFailure(error),
        });
      });
    return () => {
      cancelled = true;
    };
  }, [id, start]);

  return <FolderLanding state={state} onPlay={start} />;
};

export default ShareFolder;
