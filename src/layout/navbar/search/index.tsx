import React, { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router";

import {
  addToast,
  Button,
  Chip,
  Dropdown,
  DropdownItem,
  DropdownMenu,
  DropdownTrigger,
  Listbox,
  ListboxItem,
} from "@heroui/react";
import { RiArrowDownSLine, RiCloseCircleFill, RiSearchLine } from "@remixicon/react";
import { useRequest, useClickAway } from "ahooks";
import classNames from "classnames";
import { OverlayScrollbarsComponent } from "overlayscrollbars-react";

import { useIsMobileLayout } from "@/common/hooks/use-responsive";
import { isWeb } from "@/platform";
import { getSearchSuggestMain } from "@/service/main-suggest";
import { playlistSearchPath, searchPlaylists, usePlaylistSearch } from "@/store/playlist-search";
import { useSearchHistory } from "@/store/search-history";
import { useSettings } from "@/store/settings";
import { useUser } from "@/store/user";

interface SearchInputProps {
  onFocusChange?: (focused: boolean) => void;
}

const SearchInput = ({ onFocusChange, mid }: SearchInputProps & { mid?: number }) => {
  const navigate = useNavigate();
  const location = useLocation();
  const onPlaylistResults = location.pathname + location.search === playlistSearchPath;
  const playlistQuery = usePlaylistSearch(s => (onPlaylistResults && s.query?.mid === mid ? s.query : null));
  const searchHistoryItems = useSearchHistory(s => s.items);
  const keyword = useSearchHistory(s => s.keyword);
  const searchRevision = useSearchHistory(s => s.searchRevision);
  const addSearchHistory = useSearchHistory(s => s.add);
  const deleteSearchHistory = useSearchHistory(s => s.delete);
  const clearSearchHistory = useSearchHistory(s => s.clear);
  const showSearchHistory = useSettings(s => s.showSearchHistory);
  const isMobileLayout = useIsMobileLayout();

  const containerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [open, setOpen] = useState(false);
  const [scope, setScope] = useState<"web" | "local">("web");
  const [menuOpen, setMenuOpen] = useState(false);
  const [value, setValue] = useState(keyword);
  const query = value?.trim() ?? "";
  const hasHistory = showSearchHistory && searchHistoryItems.length > 0;
  const local = scope === "local";
  const scopeLabel = local ? "歌单内" : "全网";
  const placeholder = local ? "搜索所有歌单里的歌" : mid ? "搜索歌曲或 UP 主" : "搜索";

  useEffect(() => () => onFocusChange?.(false), [onFocusChange]);

  // 从歌单返回结果页，或从听歌识曲跳到全网搜索时，顶栏与已提交的结果保持一致。
  useEffect(() => {
    if (location.pathname !== "/search") return;
    if (onPlaylistResults && mid) {
      setScope("local");
      setValue(playlistQuery?.keyword ?? "");
    } else if (!onPlaylistResults) {
      setScope("web");
      setValue(keyword);
    }
  }, [location.pathname, onPlaylistResults, playlistQuery, mid, keyword, searchRevision]);

  useClickAway(() => {
    setOpen(false);
  }, containerRef);

  // 切换范围时保留输入，但只有在全网模式下主动输入才会把关键词发给联想接口。
  const {
    data,
    run: suggest,
    cancel: cancelSuggestions,
  } = useRequest(
    async (term: string) => {
      const res = await getSearchSuggestMain({ term, userid: mid });
      return { term, items: res?.result?.tag || [] };
    },
    { manual: true, debounceWait: 300 },
  );
  const suggestionsData = data?.term === query ? data.items : undefined;
  const showSuggestions = open && !local && !menuOpen && (hasHistory || Boolean(suggestionsData));

  const changeValue = (next: string) => {
    setValue(next);
    if (!local && next.trim()) suggest(next.trim());
    else cancelSuggestions();
  };

  const submitSearch = (term: string) => {
    if (!local && !term.trim()) {
      inputRef.current?.focus();
      return;
    }
    cancelSuggestions();
    inputRef.current?.blur();
    setOpen(false);
    onFocusChange?.(false);
    if (local) {
      const issue = searchPlaylists(term);
      if (issue) {
        addToast({ title: issue, color: "warning" });
        return;
      }
      if (!onPlaylistResults) navigate(playlistSearchPath);
      return;
    }
    addSearchHistory(term);
    if (location.pathname !== "/search" || onPlaylistResults) navigate("/search");
  };

  const handleBlur = (e: React.FocusEvent<HTMLDivElement>) => {
    const next = e.relatedTarget as HTMLElement | null;
    // 范围菜单挂在页面根节点。输入框交出焦点时保留手机顶栏宽度，否则菜单会横跳。
    if (menuOpen || (next && containerRef.current?.contains(next))) {
      return;
    }
    setOpen(false);
    onFocusChange?.(false);
  };

  return (
    <div
      ref={containerRef}
      role="search"
      onBlur={handleBlur}
      onKeyDownCapture={e => {
        if (open && !menuOpen && e.key === "Escape" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          e.stopPropagation();
          setOpen(false);
          if (e.target instanceof HTMLElement) e.target.blur();
        }
      }}
      className={classNames(
        "window-no-drag relative min-w-0",
        isMobileLayout ? "flex-1" : mid ? "w-[328px]" : "w-[280px]",
      )}
    >
      <div
        className={classNames(
          "rounded-medium bg-default-400/20 dark:bg-default-500/20 has-[input:focus-visible]:ring-primary/30 flex h-10 min-w-0 items-center border transition-colors has-[input:focus-visible]:ring-2",
          open || menuOpen ? "border-primary/55" : "border-divider/30",
        )}
      >
        <Button
          isIconOnly
          variant="light"
          size="sm"
          aria-label={local ? "搜索歌单里的歌" : "全网搜索"}
          className="h-full w-8 min-w-8 shrink-0 md:w-10"
          onMouseDown={e => e.preventDefault()}
          onPress={() => submitSearch(value)}
        >
          <RiSearchLine size={16} />
        </Button>
        <input
          ref={inputRef}
          value={value}
          onChange={e => changeValue(e.currentTarget.value)}
          onKeyDown={e => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) submitSearch(e.currentTarget.value);
          }}
          aria-label="搜索"
          autoComplete="off"
          enterKeyHint="search"
          onFocus={() => {
            setOpen(true);
            onFocusChange?.(true);
          }}
          onClick={() => setOpen(true)}
          placeholder={isMobileLayout && !open ? (local ? "搜歌曲" : "搜索") : placeholder}
          className="placeholder:text-foreground-500 min-w-0 flex-1 bg-transparent text-base outline-hidden md:text-sm"
        />
        {value && (
          <Button
            isIconOnly
            size="sm"
            variant="light"
            aria-label="清空搜索"
            className="text-default-500 w-7 min-w-7 shrink-0 md:w-8"
            onMouseDown={e => e.preventDefault()}
            onPress={() => {
              changeValue("");
              inputRef.current?.focus();
            }}
          >
            <RiCloseCircleFill size={16} />
          </Button>
        )}
        {Boolean(mid) && (
          <Dropdown
            placement="bottom-end"
            offset={5}
            disableAnimation
            shouldBlockScroll={false}
            onOpenChange={shown => {
              setMenuOpen(shown);
              if (shown) {
                setOpen(false);
                cancelSuggestions();
              }
              if (!shown || !isMobileLayout) onFocusChange?.(shown);
            }}
            classNames={{ content: "bg-content1 border-divider/50 min-w-0 w-24 rounded-lg border p-0 shadow-lg" }}
          >
            <DropdownTrigger>
              <Button
                variant="light"
                aria-label={`搜索范围，${scopeLabel}`}
                className="border-divider/70 bg-default-400/10 rounded-r-medium h-full w-[68px] min-w-0 shrink-0 justify-between gap-0.5 rounded-l-none border-l px-2 text-xs md:w-24 md:px-3 md:text-sm"
              >
                {scopeLabel}
                <RiArrowDownSLine
                  size={15}
                  className={classNames("shrink-0 transition-transform", menuOpen && "rotate-180")}
                />
              </Button>
            </DropdownTrigger>
            <DropdownMenu
              aria-label="搜索范围"
              selectionMode="single"
              disallowEmptySelection
              selectedKeys={[scope]}
              onAction={key => {
                setScope(key === "local" ? "local" : "web");
                // 菜单卸载时会把焦点交还给按钮，等它恢复后再放回输入框。
                requestAnimationFrame(() => inputRef.current?.focus({ preventScroll: true }));
              }}
              className="p-1"
              itemClasses={{
                base: "min-h-9 rounded-md px-2 data-[selected=true]:bg-primary/15 data-[selected=true]:focus:bg-primary/15",
              }}
            >
              <DropdownItem key="web">全网</DropdownItem>
              <DropdownItem key="local">歌单内</DropdownItem>
            </DropdownMenu>
          </Dropdown>
        )}
      </div>
      <div
        className={classNames(
          "window-no-drag bg-content1 border-divider/50 rounded-medium absolute top-full z-100 mt-1.5 max-h-[75dvh] overflow-hidden border shadow-lg",
          isMobileLayout
            ? "-left-10 w-[calc(100vw-1rem-env(safe-area-inset-left)-env(safe-area-inset-right))]"
            : "left-0 w-[360px]",
          {
            hidden: !showSuggestions,
            "flex flex-col": showSuggestions,
          },
        )}
      >
        {showSuggestions && (
          <OverlayScrollbarsComponent
            className="min-h-0 flex-1 p-2"
            options={{ scrollbars: { autoHide: isWeb ? "never" : "leave" } }}
          >
            <Listbox
              aria-label="搜索建议"
              hideEmptyContent={!suggestionsData}
              selectionMode="none"
              items={
                suggestionsData?.map(item => ({
                  key: item.value,
                  value: item.value,
                  name: item.name,
                })) || []
              }
              emptyContent={<div className="flex items-center justify-center py-6">暂无搜索建议</div>}
              topContent={
                hasHistory && (
                  <>
                    <div className="mb-1 flex items-center justify-between px-1">
                      <span className="text-sm">搜索历史</span>
                      <span
                        className="text-foreground-400 hover:text-foreground-600 cursor-pointer text-xs"
                        onMouseDown={e => e.preventDefault()}
                        onClick={e => {
                          e.stopPropagation();
                          e.preventDefault();
                          clearSearchHistory();
                          inputRef.current?.focus();
                        }}
                      >
                        清除全部
                      </span>
                    </div>
                    <div className="mb-1 flex flex-wrap gap-2">
                      {searchHistoryItems.slice(0, 10).map(item => (
                        <Chip
                          key={item.time}
                          isCloseable
                          size="sm"
                          radius="md"
                          onClose={() => {
                            deleteSearchHistory(item);
                            inputRef.current?.focus();
                          }}
                          onMouseDown={e => e.preventDefault()}
                          onClick={() => {
                            setValue(item.value);
                            submitSearch(item.value);
                          }}
                          className="min-w-0 cursor-pointer"
                          classNames={{
                            content: "truncate",
                          }}
                        >
                          {item.value}
                        </Chip>
                      ))}
                    </div>
                  </>
                )
              }
            >
              {item => (
                <ListboxItem
                  key={item.key}
                  onPress={() => {
                    setValue(item.value);
                    submitSearch(item.value);
                  }}
                  className="rounded-medium"
                >
                  <span dangerouslySetInnerHTML={{ __html: item.name }} />
                </ListboxItem>
              )}
            </Listbox>
          </OverlayScrollbarsComponent>
        )}
      </div>
    </div>
  );
};

export default function AccountSearch(props: SearchInputProps) {
  const mid = useUser(s => (s.user?.isLogin ? s.user.mid : undefined));
  return <SearchInput key={mid ?? "guest"} mid={mid} {...props} />;
}
