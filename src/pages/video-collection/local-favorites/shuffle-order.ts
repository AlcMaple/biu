import { shuffle } from "es-toolkit";

import type { LocalFavItem } from "@/store/local-fav-items";

export function applyShuffleOrder(items: LocalFavItem[], ranks: ReadonlyMap<string, number>) {
  const rank = (item: LocalFavItem) => ranks.get(String(item.rid)) ?? ranks.size;
  return [...items].sort((a, b) => rank(a) - rank(b));
}

export function createShuffleRanks(
  allItems: LocalFavItem[],
  sortedItems: LocalFavItem[],
  previousItems: LocalFavItem[],
) {
  const shuffled = shuffle(allItems);
  const visible = new Set(sortedItems);
  const visibleOrder = shuffled.filter(item => visible.has(item));
  const matches = (order: LocalFavItem[]) => visibleOrder.every((item, index) => item === order[index]);
  const repeatsOrder = () => matches(previousItems) || (visibleOrder.length > 2 && matches(sortedItems));

  // 筛选时也要让看得见的歌曲换序。三首起有足够的排列避开上次打乱和原顺序。
  for (let i = 1; i <= 2 && i < visibleOrder.length && repeatsOrder(); i++) {
    [visibleOrder[0], visibleOrder[i]] = [visibleOrder[i], visibleOrder[0]];
  }

  const ranks = new Map<string, number>();
  let nextVisible = 0;
  for (const [index, item] of shuffled.entries()) {
    const ordered = visible.has(item) ? visibleOrder[nextVisible++] : item;
    ranks.set(String(ordered.rid), index);
  }
  return ranks;
}
