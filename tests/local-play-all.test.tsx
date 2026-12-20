import React, { act } from "react";
import { createRoot } from "react-dom/client";

import { expect, test, vi } from "vitest";

import { getLocalPlayAll, useLocalPlayAll } from "@/common/hooks/use-local-play-all";

test("侧边栏只复用当前歌单最新的全部播放，切换歌单或离开后释放", async () => {
  const root = createRoot(document.createElement("div"));
  const play = vi.fn<(songs: string[]) => Promise<void>>().mockResolvedValue(undefined);
  function Detail({ id, songs }: { id: number; songs: string[] }) {
    useLocalPlayAll(id, () => play(songs));
    return null;
  }

  try {
    act(() => root.render(<Detail id={1} songs={["甲", "乙"]} />));
    await getLocalPlayAll(1)?.();
    expect(play).toHaveBeenLastCalledWith(["甲", "乙"]);
    act(() => root.render(<Detail id={1} songs={["乙", "甲"]} />));
    await getLocalPlayAll(1)?.();
    expect(play).toHaveBeenLastCalledWith(["乙", "甲"]);
    expect(getLocalPlayAll(2)).toBeUndefined();
    act(() => root.render(<Detail id={2} songs={["丙"]} />));
    expect(getLocalPlayAll(1)).toBeUndefined();
    await getLocalPlayAll(2)?.();
    expect(play).toHaveBeenLastCalledWith(["丙"]);
  } finally {
    act(() => root.unmount());
  }
  expect(getLocalPlayAll(2)).toBeUndefined();
});
