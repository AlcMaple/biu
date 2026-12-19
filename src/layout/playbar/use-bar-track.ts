import { useMemo } from "react";

import { type PlayData, usePlayList } from "@/store/play-list";
import { useReplacementPreview } from "@/store/replacement-preview";

export function useBarTrack() {
  const candidate = useReplacementPreview(s => s.active?.log.proposal);
  const stop = useReplacementPreview(s => s.active?.stop);
  const current = usePlayList(s => s.list.find(item => item.id === s.playId));
  const playItem = useMemo<PlayData | undefined>(() => {
    if (!candidate) return current;
    const { bvid, cid, title, page, partTitle, ownerName, duration } = candidate;
    return {
      id: bvid + ":" + cid,
      type: "mv",
      title,
      bvid,
      cid,
      duration,
      pageIndex: page,
      pageTitle: partTitle && partTitle !== "P" + page ? partTitle : title,
      ownerName: ["试听", page && "P" + page, ownerName].filter(Boolean).join(" · "),
    };
  }, [candidate, current]);
  return { playItem, stop };
}
