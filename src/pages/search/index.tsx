import React, { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router";

import { Tabs, Tab } from "@heroui/react";

import Empty from "@/components/empty";
import ScrollContainer, { type ScrollRefObject } from "@/components/scroll-container";
import { playlistSearchPath, usePlaylistSearch } from "@/store/playlist-search";
import { usePlaylistSession } from "@/store/playlist-session";
import { playlistWriteIssue } from "@/store/playlist-write";
import { useSearchHistory } from "@/store/search-history";
import { useUser } from "@/store/user";

import PlaylistList from "./playlist-list";
import { getSearchTypeOptions, SearchType } from "./search-type";
import UserList from "./user-list";
import VideoList from "./video-list";

const Search = () => {
  const scrollerRef = useRef<ScrollRefObject>(null);
  const [backToTopContainer, setBackToTopContainer] = useState<HTMLDivElement | null>(null);
  const location = useLocation();
  const local = location.pathname + location.search === playlistSearchPath;
  const playlistQuery = usePlaylistSearch(s => s.query);
  const session = usePlaylistSession();
  const [searchType, setSearchType] = useState(SearchType.Video);
  const webKeyword = useSearchHistory(s => s.keyword);
  const searchRevision = useSearchHistory(s => s.searchRevision);
  const mid = useUser(s => (s.user?.isLogin ? s.user.mid : undefined));
  const isLoggedIn = Boolean(mid);
  const searchTypeOptions = getSearchTypeOptions(isLoggedIn);

  useEffect(() => {
    if (!isLoggedIn && searchType === SearchType.User) setSearchType(SearchType.Video);
  }, [isLoggedIn, searchType]);

  if (local) {
    const issue = playlistWriteIssue("搜索本地歌单");
    if (issue || !playlistQuery || playlistQuery.mid !== mid) {
      return <Empty title={issue || "请重新搜索"} />;
    }
  } else if (!webKeyword) {
    return <Empty />;
  }
  const keyword = local ? playlistQuery?.keyword : webKeyword;
  const getScrollElement = () => scrollerRef.current?.getViewport() ?? null;

  return (
    <ScrollContainer
      pageScroll
      enableBackToTop
      backToTopContainer={local ? backToTopContainer : null}
      ref={scrollerRef}
      resetOnChange={local ? playlistQuery : `${searchRevision}:${searchType}`}
      className="h-full w-full"
    >
      <div className="px-4">
        <h1 className="[overflow-wrap:anywhere]">{keyword ? `搜索【${keyword}】的结果` : "歌单里的全部歌曲"}</h1>
      </div>
      {local ? (
        <PlaylistList
          keyword={keyword ?? ""}
          getScrollElement={getScrollElement}
          session={session}
          backToTopRef={setBackToTopContainer}
        />
      ) : (
        <>
          <div className="flex items-center justify-between px-4 py-4">
            <Tabs
              variant="solid"
              radius="md"
              classNames={{
                cursor: "rounded-medium",
              }}
              className="-ml-1"
              items={searchTypeOptions}
              selectedKey={searchType}
              onSelectionChange={v => {
                setSearchType(v as SearchType);
              }}
            >
              {item => <Tab key={item.value} title={item.label} />}
            </Tabs>
          </div>
          {/* 关键词不变时也要重新挂载结果组件，才能再次请求。 */}
          {searchType === SearchType.Video && (
            <VideoList key={`video-${searchRevision}`} keyword={webKeyword} getScrollElement={getScrollElement} />
          )}
          {isLoggedIn && searchType === SearchType.User && (
            <UserList key={`user-${searchRevision}`} keyword={webKeyword} getScrollElement={getScrollElement} />
          )}
        </>
      )}
    </ScrollContainer>
  );
};

export default Search;
