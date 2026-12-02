import { describe, expect, it, vi } from "vitest";

import type { LocalFavItem } from "@/store/local-fav-items";

import { applyShuffleOrder, createShuffleRanks } from "@/pages/video-collection/local-favorites/shuffle-order";

const song = (rid: number): LocalFavItem => ({ rid, title: `歌曲 ${rid}`, type: 2, fav_time: rid });

describe("本地歌单打乱顺序", () => {
  it("随机结果撞到上一次或原顺序时仍会换序", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    const original = [song(1), song(2), song(3)];
    const all = [...original];
    let previous = original;

    for (let i = 0; i < 4; i++) {
      const order = applyShuffleOrder(original, createShuffleRanks(all, original, previous));
      expect(order).not.toEqual(previous);
      expect(order).not.toEqual(original);
      expect(order).toHaveLength(original.length);
      expect(new Set(order)).toEqual(new Set(original));
      previous = order;
    }

    expect(all).toEqual(original);
  });

  it("只有两首时，每次打乱都交换可见的两首", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    const [a, b, hidden] = [song(1), song(2), song(3)];
    const all = [a, b, hidden];
    const visible = [a, b];
    const first = applyShuffleOrder(visible, createShuffleRanks(all, visible, visible));
    const second = applyShuffleOrder(visible, createShuffleRanks(all, visible, first));

    expect(first).toEqual([b, a]);
    expect(second).toEqual(visible);
  });

  it("打乱筛选结果后，仍能按同一顺序读取更新后的歌单", () => {
    vi.spyOn(Math, "random").mockReturnValue(0.99);
    const [a, b, c, d] = [song(1), song(2), song(3), song(4)];
    const all = [a, b, c, d];
    const visible = [a, c, d];
    const ranks = createShuffleRanks(all, visible, visible);
    const shown = applyShuffleOrder(visible, ranks);
    const unfiltered = applyShuffleOrder(all, ranks);

    expect(shown).not.toEqual(visible);
    expect(new Set(unfiltered)).toEqual(new Set(all));
    expect(unfiltered.filter(item => visible.includes(item))).toEqual(shown);

    const renamed = { ...a, rid: String(a.rid), title: "新标题" };
    const added = song(5);
    expect(applyShuffleOrder([added, renamed, b, c], ranks)).toEqual([
      ...unfiltered.filter(item => item !== d).map(item => (item === a ? renamed : item)),
      added,
    ]);
  });
});
