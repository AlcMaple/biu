import React, { useState } from "react";

import { Button } from "@heroui/react";
import { RiMenuLine } from "@remixicon/react";
import clx from "classnames";

import { useIsMobileLayout } from "@/common/hooks/use-responsive";
import ShazamModal from "@/components/shazam-modal";
import platform, { isElectron } from "@/platform";
import { useUser } from "@/store/user";

import WindowAction from "../../components/window-action";
import { useSideDrawer } from "../side-drawer-context";
import AppUpdateNotify from "./app-update";
import Dev from "./dev";
import Listeners from "./listeners";
import Navigation from "./navigation";
import Search from "./search";
import UserCard from "./user";
import UserFeed from "./user-feed";

const appPlatform = platform.getPlatform();

const LayoutNavbar = () => {
  const user = useUser(s => s.user);
  const [isSearchFocused, setIsSearchFocused] = useState(false);
  const [isUserDropdownOpen, setIsUserDropdownOpen] = useState(false);
  const sideDrawer = useSideDrawer();
  const isMobileLayout = useIsMobileLayout();

  const isNoDrag = isSearchFocused || isUserDropdownOpen;

  return (
    <div
      className={clx("flex h-full items-center justify-between gap-2 pr-2", {
        "pl-2": isMobileLayout,
        "pl-4": !isMobileLayout,
        "window-drag": !isMobileLayout && !isNoDrag,
        "window-no-drag": !isMobileLayout && isNoDrag,
      })}
    >
      <div className={clx("window-no-drag flex min-w-0 items-center gap-2", isMobileLayout && "flex-1")}>
        {isMobileLayout ? (
          <Button
            isIconOnly
            variant="light"
            size="sm"
            aria-label="打开菜单"
            onPress={() => sideDrawer?.openSideDrawer()}
          >
            <RiMenuLine size={20} />
          </Button>
        ) : (
          <Navigation />
        )}
        <Search onFocusChange={setIsSearchFocused} />
      </div>
      <div
        className={clx(
          "window-no-drag flex shrink-0 items-center",
          isMobileLayout ? "gap-2 max-[480px]:gap-1" : "gap-4",
          isMobileLayout && isSearchFocused && "max-[480px]:hidden",
        )}
      >
        {!isElectron && (
          <div className="flex max-[480px]:[&>span]:w-auto">
            <Listeners />
          </div>
        )}
        <ShazamModal />
        {!isMobileLayout && <AppUpdateNotify />}
        {!isMobileLayout && <Dev />}
        {!isMobileLayout && Boolean(user?.isLogin) && <UserFeed />}
        <UserCard onDropdownOpenChange={setIsUserDropdownOpen} />
        {!isMobileLayout && isElectron && ["linux", "windows"].includes(appPlatform) && <WindowAction />}
      </div>
    </div>
  );
};

export default LayoutNavbar;
