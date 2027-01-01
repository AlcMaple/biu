import { Link } from "react-router";

import { Button, Popover, PopoverContent, PopoverTrigger } from "@heroui/react";
import { RiArrowDownSLine, RiArrowRightSLine, RiPlayList2Line } from "@remixicon/react";

import { isLocalSourceItem } from "@/common/utils/local-song-title";

import type { PlaylistSong } from "./songs";

export function songInfo({ item, folders }: PlaylistSong, terms: string[]) {
  const artist = item.customArtist || item.ownerName || (isLocalSourceItem(item) ? "本地文件" : "");
  const extra = Array.from(new Set([item.partTitle, item.publicTitle, item.ownerName, item.bvid])).filter(
    (field): field is string => Boolean(field && field !== artist && field !== item.title),
  );
  const matched = extra.find(field =>
    terms.some(
      term =>
        field.toLowerCase().includes(term) &&
        !item.title.toLowerCase().includes(term) &&
        !artist.toLowerCase().includes(term),
    ),
  );
  const subtitle = [artist, item.page && "P" + item.page, matched].filter(Boolean).join(" · ");
  const highlight = (text: string) => {
    if (!terms.length || !text) return text;
    const pattern = new RegExp(
      "(" + terms.map(term => term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|") + ")",
      "gi",
    );
    return text.split(pattern).map((part, index) =>
      index % 2 ? (
        <em className="keyword" key={index}>
          {part}
        </em>
      ) : (
        part
      ),
    );
  };

  const sources = (
    <span
      className="flex w-full min-w-0"
      onPointerDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}
      onDoubleClick={event => event.stopPropagation()}
    >
      <Popover placement="bottom-start" offset={4} disableAnimation shouldBlockScroll={false}>
        <PopoverTrigger>
          <Button
            size="sm"
            variant="light"
            aria-label={`查看「${item.title}」所在歌单（${folders.length} 个）`}
            className="text-foreground-600 -ml-1 h-6 max-w-full min-w-0 justify-start gap-1 px-1 text-xs md:h-8 md:gap-1.5 md:text-sm"
          >
            <RiPlayList2Line size={14} className="shrink-0 md:hidden" />
            <span className="truncate">{folders[0].title}</span>
            {folders.length > 1 && (
              <span className="bg-default-200/65 text-foreground-600 shrink-0 rounded-md px-1.5 text-xs tabular-nums">
                +{folders.length - 1}
              </span>
            )}
            <RiArrowDownSLine size={15} className="text-default-500 shrink-0" />
          </Button>
        </PopoverTrigger>
        <PopoverContent className="border-divider/50 max-h-[min(400px,70dvh)] w-[min(300px,calc(100vw-32px))] items-stretch overflow-y-auto overscroll-contain rounded-xl border p-1.5">
          <div className="border-divider/60 mb-1 border-b px-2 py-2 [overflow-wrap:anywhere] whitespace-normal">
            <div className="text-foreground text-sm font-medium">{highlight(item.title)}</div>
            <div className="text-foreground-500 mt-1 text-xs leading-5">
              {highlight([artist, item.page && "P" + item.page, ...extra].filter(Boolean).join(" · "))}
            </div>
          </div>
          {folders.map(folder => (
            <Link
              key={folder.id}
              to={`/local-collection/${folder.id}`}
              className="hover:bg-default-100 flex shrink-0 items-center gap-2 rounded-lg px-2 py-2.5 text-sm"
            >
              <RiPlayList2Line size={16} className="text-default-500 shrink-0" />
              <span className="min-w-0 flex-1 [overflow-wrap:anywhere] whitespace-normal">{folder.title}</span>
              <RiArrowRightSLine size={16} className="text-default-500 shrink-0" />
            </Link>
          ))}
        </PopoverContent>
      </Popover>
    </span>
  );

  return { title: highlight(item.title), subtitle: highlight(subtitle), sources };
}
