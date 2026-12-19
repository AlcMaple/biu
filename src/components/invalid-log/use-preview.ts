import { useEffect } from "react";

import { addToast } from "@heroui/react";

import type { ReplaceLog } from "@/store/local-fav-items";

import { getDashUrl } from "@/common/utils/audio";
import { verifyReplacement } from "@/service/lyrics-align";
import { audio as player } from "@/store/play-list";
import { usePlaylistSession } from "@/store/playlist-session";
import { useReplacementPreview as store } from "@/store/replacement-preview";

const stop = () => store.getState().active?.stop();

export async function togglePreview(log: ReplaceLog) {
  const previous = store.getState().active;
  if (previous?.log === log) return previous.toggle();
  const candidate = log.proposal;
  if (!candidate) return;
  stop();
  const controller = new AbortController();
  const { signal } = controller;
  const sound = new Audio();
  const syncSettings = () => {
    sound.volume = player.volume;
    sound.muted = player.muted;
    sound.playbackRate = player.playbackRate;
  };
  const finish = () => {
    if (signal.aborted) return;
    controller.abort();
    unsubscribe();
    player.removeEventListener("play", finish);
    player.removeEventListener("volumechange", syncSettings);
    player.removeEventListener("ratechange", syncSettings);
    sound.onended = sound.onerror = sound.onpause = sound.onplay = sound.ontimeupdate = sound.ondurationchange = null;
    sound.pause();
    sound.removeAttribute("src");
    sound.load();
    store.setState({ active: undefined });
  };
  const unsubscribe = usePlaylistSession.subscribe(finish);
  player.addEventListener("play", finish);
  player.addEventListener("volumechange", syncSettings);
  player.addEventListener("ratechange", syncSettings);
  const update = (patch: Partial<{ playing: boolean; loading: boolean; position: number; duration: number }>) => {
    if (!signal.aborted) store.setState(s => (s.active ? { active: { ...s.active, ...patch } } : s));
  };
  const fail = (title: string) => {
    if (signal.aborted) return;
    finish();
    addToast({ title, color: "danger" });
  };
  const play = async () => {
    if (!player.paused) player.pause();
    try {
      await sound.play();
      update({ loading: false, playing: !sound.paused });
    } catch (error) {
      fail(
        error instanceof DOMException && error.name === "NotAllowedError"
          ? "浏览器阻止了播放，请再次点击试听"
          : "音频播放失败，请换一个版本",
      );
    }
  };
  store.setState({
    active: {
      log,
      loading: true,
      playing: false,
      position: 0,
      duration: candidate.duration,
      stop: finish,
      toggle: () => {
        if (signal.aborted) return;
        if (store.getState().active?.loading) finish();
        else if (sound.paused) void play();
        else {
          sound.pause();
          update({ playing: false });
        }
      },
      seek: time => {
        if (signal.aborted || !Number.isFinite(time) || store.getState().active?.loading) return;
        sound.currentTime = time;
        update({ position: time });
      },
    },
  });
  try {
    const track = candidate.cid ? candidate : await verifyReplacement(candidate);
    if (signal.aborted) return;
    if (!track.cid || track.bvid !== candidate.bvid || (candidate.aid && track.aid !== candidate.aid))
      return fail("版本信息已变化，请换一个");
    const { audioUrl } = await getDashUrl(track.bvid, track.cid, "high", { signal });
    if (signal.aborted) return;
    if (!audioUrl) return fail("这个版本暂无可试听的音频");
    sound.onended = finish;
    sound.onerror = () => fail("音频加载失败，请换一个版本");
    sound.ontimeupdate = () => update({ position: sound.currentTime });
    sound.ondurationchange = () => {
      if (Number.isFinite(sound.duration) && sound.duration > 0) update({ duration: sound.duration });
    };
    sound.onpause = sound.onplay = () => update({ playing: !sound.paused });
    sound.src = audioUrl;
    syncSettings();
    await play();
  } catch (error) {
    fail(error instanceof Error ? "试听失败：" + error.message : "试听失败，请换一个版本");
  }
}

export function usePreview(open: boolean, logs: ReplaceLog[]) {
  const log = store(s => s.active?.log);
  const playing = store(s => s.active?.playing);
  const loading = store(s => s.active?.loading);
  useEffect(() => () => stop(), []);
  useEffect(() => {
    if (open) return stop;
  }, [open]);
  useEffect(() => {
    if (log && !logs.includes(log)) stop();
  }, [logs, log]);
  return { preview: log ? { log, playing, loading } : undefined, toggle: togglePreview, stop };
}
