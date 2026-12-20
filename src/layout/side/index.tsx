import { useEffect, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";

import { addToast, Button, Drawer, DrawerBody, DrawerContent, useDisclosure } from "@heroui/react";
import { RiArrowLeftDoubleLine, RiArrowRightDoubleLine } from "@remixicon/react";
import clx from "classnames";

import { useIsMobileLayout, useIsTabletLayout } from "@/common/hooks/use-responsive";
import FavoritesEditModal from "@/components/favorites-edit-modal";
import ScrollContainer from "@/components/scroll-container";
import { isWeb } from "@/platform";
import { refreshAlignReviewOnFocus, useAlignReview } from "@/store/align-review";
import { playlistWriteIssue } from "@/store/playlist-write";
import { useSettings } from "@/store/settings";
import { useUser } from "@/store/user";

import Collection from "./collection";
import DefaultMenus from "./default-menu";
import Logo from "./logo";

const COLLAPSED_WIDTH = 72;
const MIN_WIDTH = 160;
const MAX_WIDTH = 480;

interface SideNavProps {
  isDrawerOpen?: boolean;
  onDrawerOpenChange?: (open: boolean) => void;
}

const SideNav = ({ isDrawerOpen, onDrawerOpenChange }: SideNavProps) => {
  // 手机抽屉关闭时菜单未挂载，播放器仍需要审核权限。
  const user = useUser(state => state.user);
  // 审核员身份由对齐服务按登录账号判定，换号 / 退出都要重新查
  useEffect(() => {
    useAlignReview.getState().reset();
    if (user?.isLogin) void useAlignReview.getState().refresh();
  }, [user?.isLogin, user?.mid]);

  // 别人新提交的歌词要在审核员切回窗口时就能看到数量变化，不必重启或先点进审核页
  useEffect(() => {
    if (!user?.isLogin) return;
    const onVisible = () => document.visibilityState === "visible" && refreshAlignReviewOnFocus();
    window.addEventListener("focus", refreshAlignReviewOnFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", refreshAlignReviewOnFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [user?.isLogin]);

  const sideMenuCollapsed = useSettings(state => state.sideMenuCollapsed);
  const sideMenuWidth = useSettings(state => state.sideMenuWidth);
  const updateSettings = useSettings(state => state.update);
  const isMobileLayout = useIsMobileLayout();
  const isTabletLayout = useIsTabletLayout();

  const {
    isOpen: isFavoritesEditModalOpen,
    onOpen: onOpenFavoritesEditModal,
    onOpenChange: onOpenChangeFavoritesEditModal,
  } = useDisclosure();
  const [editingFavorite, setEditingFavorite] = useState<{ id: number; isLocal?: boolean }>();

  const handleOpenAddFavorite = () => {
    const issue = playlistWriteIssue("创建收藏夹");
    if (issue) {
      addToast({ title: issue, color: "warning" });
      return;
    }
    setEditingFavorite(undefined);
    onOpenFavoritesEditModal();
  };

  const handleOpenEditFavorite = (id: number, isLocal?: boolean) => {
    setEditingFavorite({ id, isLocal });
    onOpenFavoritesEditModal();
  };

  const handleFavoritesEditModalChange = (isOpen: boolean) => {
    if (!isOpen) {
      setEditingFavorite(undefined);
    }

    onOpenChangeFavoritesEditModal();
  };

  // 平板（768–1050px）强制 72px 图标轨，不受用户持久化宽度影响
  const effectiveSideMenuCollapsed = isTabletLayout || (sideMenuCollapsed && !isWeb);

  const sidebarWidth = (() => {
    if (effectiveSideMenuCollapsed) return COLLAPSED_WIDTH;
    const width = sideMenuWidth ?? 200;
    if (width < MIN_WIDTH) return MIN_WIDTH;
    if (width > MAX_WIDTH) return MAX_WIDTH;
    return width;
  })();

  const [renderWidth, setRenderWidth] = useState(sidebarWidth);
  const [isDragging, setIsDragging] = useState(false);
  const isCollapsedVisual = isDragging ? !isWeb && renderWidth < MIN_WIDTH : effectiveSideMenuCollapsed;
  // 平板与移动形态下不允许拖拽调宽
  const canResize = !isMobileLayout && !isTabletLayout;

  const isDraggingRef = useRef(false);
  const startXRef = useRef(0);
  const startWidthRef = useRef(sidebarWidth);
  const prevUserSelectRef = useRef<string | null>(null);

  useEffect(() => {
    startWidthRef.current = sidebarWidth;
    if (!isDragging) {
      setRenderWidth(sidebarWidth);
    }
  }, [isDragging, sidebarWidth]);

  const onToggleCollapsed = () => {
    updateSettings({ sideMenuCollapsed: !sideMenuCollapsed });
  };

  const onStartResize = (event: ReactMouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    isDraggingRef.current = true;
    setIsDragging(true);
    startXRef.current = event.clientX;
    startWidthRef.current = sidebarWidth;
    prevUserSelectRef.current = document.body.style.userSelect;
    document.body.style.userSelect = "none";
  };

  const computeWidth = (delta: number) => {
    const rawWidth = Math.max(isWeb ? MIN_WIDTH : COLLAPSED_WIDTH, startWidthRef.current + delta);
    const cappedWidth = Math.min(rawWidth, MAX_WIDTH);
    const willCollapse = !isWeb && cappedWidth < MIN_WIDTH;
    const widthForView = willCollapse ? COLLAPSED_WIDTH : Math.max(MIN_WIDTH, cappedWidth);
    const widthToPersist = Math.max(MIN_WIDTH, cappedWidth);

    return { willCollapse, widthForView, widthToPersist };
  };

  useEffect(() => {
    // re-clamp render width if max width shrinks while not dragging
    if (!isDragging) {
      setRenderWidth(prev => Math.min(Math.max(prev, COLLAPSED_WIDTH), MAX_WIDTH));
    }
  }, [isDragging]);

  useEffect(() => {
    if (isMobileLayout) return;

    const onMouseMove = (event: MouseEvent) => {
      if (!isDraggingRef.current) return;

      const delta = event.clientX - startXRef.current;
      const { widthForView } = computeWidth(delta);

      setRenderWidth(widthForView);
    };

    const onMouseUp = (event: MouseEvent) => {
      if (!isDraggingRef.current) return;

      isDraggingRef.current = false;
      setIsDragging(false);
      if (prevUserSelectRef.current !== null) {
        document.body.style.userSelect = prevUserSelectRef.current;
      }

      const delta = event.clientX - startXRef.current;
      const { willCollapse, widthForView, widthToPersist } = computeWidth(delta);

      setRenderWidth(widthForView);
      updateSettings({ sideMenuCollapsed: willCollapse, sideMenuWidth: widthToPersist });
    };

    window.addEventListener("mousemove", onMouseMove);
    window.addEventListener("mouseup", onMouseUp);

    return () => {
      window.removeEventListener("mousemove", onMouseMove);
      window.removeEventListener("mouseup", onMouseUp);
      if (isDraggingRef.current && prevUserSelectRef.current !== null) {
        document.body.style.userSelect = prevUserSelectRef.current;
      }
    };
  }, [isMobileLayout, updateSettings]);

  if (isMobileLayout) {
    return (
      <>
        <Drawer
          isOpen={isDrawerOpen ?? false}
          onOpenChange={onDrawerOpenChange}
          placement="left"
          hideCloseButton
          classNames={{ base: "w-[220px] max-w-[64vw]" }}
        >
          <DrawerContent>
            <DrawerBody className="flex flex-col gap-0 p-0 pt-[env(safe-area-inset-top)] pr-[env(safe-area-inset-right)] pb-[var(--safe-bottom)] pl-[env(safe-area-inset-left)]">
              <Logo isCollapsed={false} />
              <ScrollContainer className="min-h-0 flex-1 px-4 pb-2">
                <DefaultMenus isCollapsed={false} onOpenAddFavorite={handleOpenAddFavorite} />
                <Collection
                  isCollapsed={false}
                  onOpenAddFavorite={handleOpenAddFavorite}
                  onOpenEditFavorite={handleOpenEditFavorite}
                />
              </ScrollContainer>
            </DrawerBody>
          </DrawerContent>
        </Drawer>
        <FavoritesEditModal
          mid={editingFavorite?.id}
          isLocal={editingFavorite?.isLocal}
          isOpen={isFavoritesEditModalOpen}
          onOpenChange={handleFavoritesEditModalChange}
        />
      </>
    );
  }

  return (
    <>
      <div
        className={clx("border-divider/30 relative flex h-full flex-none flex-col border-r-1", {
          "transition-[width] duration-200": !isDragging,
          "transition-none": isDragging,
        })}
        style={{ width: `${renderWidth}px` }}
      >
        <Logo isCollapsed={isCollapsedVisual} />
        <ScrollContainer
          className={clx("min-h-0 flex-1 pb-2", {
            "px-4": !isCollapsedVisual,
            "overflow-hidden": isDragging,
          })}
        >
          <DefaultMenus isCollapsed={isCollapsedVisual} onOpenAddFavorite={handleOpenAddFavorite} />
          <Collection
            isCollapsed={isCollapsedVisual}
            onOpenAddFavorite={handleOpenAddFavorite}
            onOpenEditFavorite={handleOpenEditFavorite}
          />
        </ScrollContainer>
        {!isWeb && !isTabletLayout && (
          <Button
            size="sm"
            isIconOnly
            fullWidth
            radius="none"
            onPress={onToggleCollapsed}
            className="bg-background border-divider/30 h-auto w-full flex-none border-y py-1"
          >
            {isCollapsedVisual ? <RiArrowRightDoubleLine size={16} /> : <RiArrowLeftDoubleLine size={16} />}
          </Button>
        )}
        {canResize && (
          <div
            className="hover:bg-foreground/10 absolute top-0 right-0 h-full w-2 cursor-col-resize bg-transparent"
            onMouseDown={onStartResize}
          />
        )}
      </div>
      <FavoritesEditModal
        mid={editingFavorite?.id}
        isLocal={editingFavorite?.isLocal}
        isOpen={isFavoritesEditModalOpen}
        onOpenChange={handleFavoritesEditModalChange}
      />
    </>
  );
};

export default SideNav;
