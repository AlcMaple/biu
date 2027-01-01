import { RiArrowDownSLine, RiArrowUpSLine } from "@remixicon/react";
import clx from "classnames";

import { isWeb } from "@/platform";
import { useSettings } from "@/store/settings";

import { useMusicListColumns } from "./styles";

export type MusicListSortKey = "title" | "playCount" | "time" | "duration";

interface Props {
  className?: string;
  hidePubTime?: boolean;
  timeTitle?: string;
  playlist?: boolean;
  /** 传入后开启列头排序，仅所列的列可点击 */
  sortable?: MusicListSortKey[];
  sortBy?: MusicListSortKey | null;
  sortDir?: "asc" | "desc";
  onSort?: (key: MusicListSortKey) => void;
}

const MusicListHeader = ({ className, hidePubTime, timeTitle, playlist, sortable, sortBy, sortDir, onSort }: Props) => {
  const displayMode = useSettings(state => state.displayMode);
  const isCompact = displayMode === "compact";

  const { gridCols, isMobile, showUp, showPlayCount, showPubTime, showDuration } = useMusicListColumns(
    isCompact,
    hidePubTime,
    playlist,
  );

  if (playlist && isMobile) return null;

  const renderCell = (key: MusicListSortKey, label: string, align: "left" | "right") => {
    const canSort = sortable?.includes(key);
    const alignCls = align === "right" ? "text-right" : "text-left";

    if (!canSort) return <div className={alignCls}>{label}</div>;

    const active = sortBy === key;
    const ArrowIcon = active && sortDir === "asc" ? RiArrowUpSLine : RiArrowDownSLine;

    return (
      <button
        type="button"
        onClick={() => onSort?.(key)}
        className={clx(
          "group hover:text-default-700 flex w-full cursor-pointer items-center gap-0.5 transition-colors",
          align === "right" ? "justify-end" : "justify-start",
        )}
      >
        <span>{label}</span>
        <ArrowIcon
          size={14}
          className={
            isWeb ? (active ? "opacity-60" : "opacity-30") : "opacity-0 transition-opacity group-hover:opacity-60"
          }
        />
      </button>
    );
  };

  return (
    <div
      className={clx(
        "text-default-500 border-divider mb-2 grid w-full items-center border-b text-sm",
        isMobile ? "gap-3" : "gap-4",
        isCompact ? "h-8" : isMobile ? "h-10 px-1" : "h-10 px-2",
        gridCols,
        className,
      )}
    >
      <div className={clx("text-center", isMobile ? "min-w-6" : "min-w-8")}>#</div>
      {renderCell("title", "标题", "left")}
      {showUp && <div className="text-left">UP</div>}
      {showPlayCount && renderCell("playCount", "播放量", "right")}
      {playlist && <div className="text-left">所在歌单</div>}
      {showPubTime && renderCell("time", timeTitle || "投稿时间", "right")}
      {showDuration && renderCell("duration", "时长", "right")}
      <div className="w-8" />
    </div>
  );
};

export default MusicListHeader;
