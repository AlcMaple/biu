import { useNavigate } from "react-router";

import { Chip } from "@heroui/react";
import { RiMusic2Line, RiCloseLine } from "@remixicon/react";
import clsx from "classnames";

import { openBiliVideoLink } from "@/common/utils/url";
import IconButton from "@/components/icon-button";
import Image from "@/components/image";
import MusicFavButton from "@/components/music-fav-button";
import MusicThumb from "@/components/music-thumb";
import { isWeb } from "@/platform";
import { useModalStore } from "@/store/modal";
import { useUser } from "@/store/user";

import { useBarTrack } from "../use-bar-track";

const LeftControl = () => {
  const navigate = useNavigate();
  const user = useUser(s => s.user);
  const open = useModalStore(s => s.openFullScreenPlayer);
  const { playItem, stop } = useBarTrack();
  const isClickable = Boolean(playItem && playItem.source !== "local");

  return (
    <div className="flex h-full w-full items-center justify-start space-x-2">
      <div
        data-id="full-screen-player-open"
        className={clsx("flex-none", !stop && "cursor-pointer")}
        onClick={stop ? undefined : open}
      >
        <Image
          radius="md"
          src={playItem?.pageCover || playItem?.cover}
          width={56}
          height={56}
          classNames={{
            wrapper: "flex-none",
          }}
          params="672w_378h_1c.avif"
          emptyPlaceholder={<RiMusic2Line />}
        />
      </div>
      <div className="flex min-w-0 flex-col items-start space-y-1">
        <span className="flex w-full items-center">
          <span
            title={isWeb ? undefined : playItem?.pageTitle || playItem?.title}
            className={clsx("min-w-0 flex-1 truncate", {
              "cursor-pointer": isClickable,
              "hover:underline": isClickable,
            })}
            onClick={() => {
              if (!isClickable || !playItem) return;
              openBiliVideoLink(playItem);
            }}
          >
            {playItem?.pageTitle || playItem?.title}
          </span>
          {Boolean(playItem?.isLossless) && (
            <Chip size="sm" className="h-auto px-0 py-0.5 text-[10px]">
              无损
            </Chip>
          )}
          {Boolean(playItem?.isDolby) && (
            <Chip size="sm" className="h-auto px-0 py-0.5 text-[10px]">
              杜比
            </Chip>
          )}
        </span>
        <span
          className={clsx("text-foreground-500 max-w-full truncate text-sm whitespace-nowrap", {
            "cursor-pointer hover:underline": Boolean(playItem?.ownerMid),
          })}
          onClick={e => {
            if (playItem?.source === "local" || !playItem?.ownerMid) return;
            e.stopPropagation();
            navigate(`/user/${playItem?.ownerMid}`);
          }}
        >
          {playItem?.source === "local" ? "本地音乐" : playItem?.ownerName || "未知"}
        </span>
      </div>
      <div className="flex items-center">
        {stop && (
          <IconButton aria-label="结束试听" onPress={stop}>
            <RiCloseLine size={18} />
          </IconButton>
        )}
        {!stop && Boolean(playItem) && playItem?.source === "local" && <MusicFavButton />}
        {!stop && Boolean(user?.isLogin) && Boolean(playItem) && playItem?.source !== "local" && (
          <>
            <MusicFavButton />
            <MusicThumb />
          </>
        )}
      </div>
    </div>
  );
};

export default LeftControl;
