import { useCallback, useEffect, useRef, useState } from "react";

import { Button, Chip, Input, Modal, ModalBody, ModalContent, ModalHeader, Tab, Tabs, addToast } from "@heroui/react";

import type { LyricsProvider } from "@shared/lyrics-format";
import type { ProviderLyricsCandidate } from "@shared/lyrics-providers";

import { lyricsCacheKey } from "@/components/lyrics/alignment";
import { extractSongInfo, songsMatchTitle } from "@/components/lyrics/auto-match";
import { type EmptyLyricsSelection, updateLyricsEntry } from "@/components/lyrics/cache";
import { neteaseSearchResults } from "@/components/lyrics/netease-lyrics";
import { PROVIDER_LABELS, describeProviderError } from "@/components/lyrics/provider-lyrics";
import platform from "@/platform";
import { usePlayList } from "@/store/play-list";

import type { AdoptEmptyLyricsHandler } from "./lyrics-preview-modal";
import type { AdoptLyricsHandler } from "./netease-tab";
import type { AdoptProviderLyricsHandler } from "./provider-tab";

import LrclibTab from "./lrclib-tab";
import NeteaseTab from "./netease-tab";
import ProviderTab from "./provider-tab";

const NETEASE_TYPE_SONG = 1;
const DEFAULT_LIMIT = 20;
const searchNetease = async (s: string) =>
  neteaseSearchResults(
    await platform.searchNeteaseSongs({ s, type: NETEASE_TYPE_SONG, limit: DEFAULT_LIMIT, offset: 0 }),
  );

type SearchTab = "netease" | "lrclib" | LyricsProvider;
type SearchAlternatives = { empty: string[]; mismatch: string[] };
type LyricsSelection =
  | { empty: EmptyLyricsSelection }
  | {
      lyrics?: string;
      tLyrics?: string;
      origin?: LyricsOrigin;
      nativeTiming?: NativeLyricsTiming;
    };

const PROVIDER_TABS: LyricsProvider[] = ["qq", "kugou", "amll"];

const isProviderTab = (tab: SearchTab): tab is LyricsProvider => tab !== "netease" && tab !== "lrclib";

interface Props {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  onLyricsAdopted?: (entry: MusicLyrics) => void;
}

const LyricsSearchModal = ({ isOpen, onOpenChange, onLyricsAdopted }: Props) => {
  const playId = usePlayList(state => state.playId);
  const cacheKey = usePlayList(state => lyricsCacheKey(state.getPlayItem()));
  const getPlayItem = usePlayList(state => state.getPlayItem);
  const [keyword, setKeyword] = useState("");
  const [activeTab, setActiveTab] = useState<SearchTab>("netease");
  const [neteaseSongs, setNeteaseSongs] = useState<NeteaseSong[]>([]);
  const [lrclibSongs, setLrclibSongs] = useState<SearchSongByLrclibResponse[]>([]);
  const [neteaseLoading, setNeteaseLoading] = useState(false);
  const [lrclibLoading, setLrclibLoading] = useState(false);
  const [providerCandidates, setProviderCandidates] = useState<ProviderLyricsCandidate[]>([]);
  const [providerLoading, setProviderLoading] = useState(false);
  const [providerError, setProviderError] = useState<string>();
  const keywordRef = useRef<{ value: string; alternatives?: SearchAlternatives }>({ value: "" });
  const [suggestions, setSuggestions] = useState<string[]>([]);
  // 换来源 / 再搜 / 切歌都换一代，慢的旧结果回来时直接丢掉
  const searchRef = useRef(0);

  const updateKeyword = useCallback((value: string, alternatives?: SearchAlternatives) => {
    keywordRef.current = { value, alternatives };
    setKeyword(value);
  }, []);

  const clearResults = useCallback(() => {
    searchRef.current += 1;
    setNeteaseSongs([]);
    setLrclibSongs([]);
    setProviderCandidates([]);
    setProviderError(undefined);
    setNeteaseLoading(false);
    setLrclibLoading(false);
    setProviderLoading(false);
  }, []);

  const resetState = useCallback(() => {
    updateKeyword("");
    setActiveTab("netease");
    clearResults();
  }, [clearResults, updateKeyword]);

  useEffect(() => {
    if (!isOpen) return;
    const playItem = getPlayItem();
    if (playItem) {
      const rawTitle = (playItem.pageTitle || playItem.title).trim();
      // 自动提取的歌名有时会选错；把其他候选、UP 主和完整原标题摆出来，点一下就搜，不用退出去查歌名
      const { title, candidates, aliases } = extractSongInfo(rawTitle);
      const choices = [...new Set([...candidates, playItem.ownerName?.trim() ?? "", rawTitle])].filter(Boolean);
      // 默认词确实搜空时只补查一个标题候选，不连带查 UP 主。手选、手输的词以用户为准。
      updateKeyword(title, {
        empty: candidates.slice(1, 2),
        mismatch: (aliases ?? choices).filter(text => text !== title).slice(0, 2),
      });
      setSuggestions(choices);
      clearResults();
    }
  }, [playId, cacheKey, isOpen, getPlayItem, clearResults, updateKeyword]);

  const handleSubmit = useCallback(
    async (tab: SearchTab) => {
      const submitted = keywordRef.current;
      const query = submitted.value.trim();
      if (query === "") return;
      const search = ++searchRef.current;

      if (isProviderTab(tab)) {
        setNeteaseLoading(false);
        setLrclibLoading(false);
        setProviderError(undefined);
        setProviderLoading(true);
        try {
          const res = await platform.searchProviderLyrics({ provider: tab, title: query });
          if (search !== searchRef.current) return;
          setProviderCandidates(res.ok ? res.data : []);
          setProviderError(res.ok ? undefined : describeProviderError(res.error));
        } catch (err) {
          if (search !== searchRef.current) return;
          setProviderCandidates([]);
          setProviderError(`${PROVIDER_LABELS[tab]}搜索失败：${err instanceof Error ? err.message : String(err)}`);
        } finally {
          if (search === searchRef.current) setProviderLoading(false);
        }
        return;
      }

      if (tab === "netease") {
        setLrclibLoading(false);
        try {
          setNeteaseLoading(true);
          let songs = await searchNetease(query);
          if (search !== searchRef.current) return;
          if (submitted.alternatives && !songsMatchTitle(songs, query)) {
            const { mismatch, empty } = submitted.alternatives;
            for (const alt of songs.length ? mismatch : empty) {
              if (keywordRef.current !== submitted) break;
              const altSongs = await searchNetease(alt);
              if (search !== searchRef.current) return;
              if (keywordRef.current !== submitted) break;
              if (songsMatchTitle(altSongs, alt)) {
                songs = altSongs;
                updateKeyword(alt);
                break;
              }
            }
          }
          setNeteaseSongs(songs);
        } catch (err) {
          if (search !== searchRef.current) return;
          setNeteaseSongs([]);
          addToast({ title: err instanceof Error ? err.message : "网易云搜索失败", color: "danger" });
        } finally {
          if (search === searchRef.current) setNeteaseLoading(false);
        }
      } else {
        setNeteaseLoading(false);
        try {
          setLrclibLoading(true);
          const res = await platform.searchLrclibLyrics({ q: query });
          if (search !== searchRef.current) return;
          setLrclibSongs(res ?? []);
        } catch {
          if (search !== searchRef.current) return;
          setLrclibSongs([]);
          addToast({ title: "LrcLib 搜索失败", color: "danger" });
        } finally {
          if (search === searchRef.current) setLrclibLoading(false);
        }
      }
    },
    [updateKeyword],
  );

  const saveLyrics = useCallback(
    async (selection: LyricsSelection) => {
      if (!("empty" in selection) && !selection.lyrics && !selection.tLyrics) return false;
      if (!cacheKey) {
        addToast({ title: "当前曲目还没加载完成，稍后再试", color: "warning" });
        return false;
      }
      const isCurrent = () => lyricsCacheKey(getPlayItem()) === cacheKey;

      try {
        const entry = await updateLyricsEntry(cacheKey, previous => {
          if (!isCurrent()) return;
          // 换歌词时不继承旧的时间轴、来源或跳过对齐的设置。
          const preferences = { fontSize: previous?.fontSize, offset: previous?.offset };
          if ("empty" in selection) {
            return selection.empty === "instrumental"
              ? { ...preferences, source: "manual", instrumental: true, offset: 0 }
              : { ...preferences, source: "manual", noLyrics: true, offset: 0 };
          }
          return { ...preferences, source: "manual", ...selection };
        });
        if (!entry) {
          addToast({ title: "已切到另一首歌，请重新选择", color: "warning" });
          return false;
        }
        if (isCurrent()) onLyricsAdopted?.(entry);
        return true;
      } catch {
        addToast({ title: "empty" in selection ? "无歌词选项保存失败" : "歌词保存失败", color: "danger" });
        return false;
      }
    },
    [cacheKey, getPlayItem, onLyricsAdopted],
  );

  const handleAdoptLyrics = useCallback<AdoptLyricsHandler>(
    (lyrics, tLyrics, nativeTiming) => saveLyrics({ lyrics, tLyrics, nativeTiming }),
    [saveLyrics],
  );

  const handleAdoptProviderLyrics = useCallback<AdoptProviderLyricsHandler>(
    adoption => saveLyrics(adoption),
    [saveLyrics],
  );
  const handleAdoptEmpty = useCallback<AdoptEmptyLyricsHandler>(empty => saveLyrics({ empty }), [saveLyrics]);

  const handleOpenChange = useCallback(
    (open: boolean) => {
      onOpenChange(open);
      if (!open) {
        resetState();
      }
    },
    [onOpenChange, resetState],
  );

  return (
    <Modal isOpen={isOpen} onOpenChange={handleOpenChange} scrollBehavior="inside" size="4xl" disableAnimation>
      <ModalContent key={cacheKey ?? playId}>
        <ModalHeader className="flex flex-col gap-1">搜索歌词</ModalHeader>
        <ModalBody className="pb-6">
          <div className="flex gap-2">
            <Input
              value={keyword}
              onValueChange={value => updateKeyword(value)}
              placeholder="请输入歌曲或歌手名称"
              onKeyDown={e => {
                // Safari 确认输入法候选时可能已清掉 isComposing，但仍会报告 229。
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) {
                  e.preventDefault();
                  void handleSubmit(activeTab);
                }
              }}
            />
            <Button color="primary" onPress={() => handleSubmit(activeTab)}>
              搜索
            </Button>
          </div>
          {suggestions.length > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <span className="text-default-500 text-xs">试试：</span>
              {suggestions.map(text => (
                <Chip
                  key={text}
                  as="button"
                  type="button"
                  size="sm"
                  variant="flat"
                  className="max-w-[22rem] cursor-pointer"
                  classNames={{ content: "truncate" }}
                  onClick={() => {
                    updateKeyword(text);
                    void handleSubmit(activeTab);
                  }}
                >
                  {text}
                </Chip>
              ))}
            </div>
          )}
          <Tabs
            selectedKey={activeTab}
            onSelectionChange={key => {
              const tab = key as SearchTab;
              if (tab === activeTab) return;
              setActiveTab(tab);
              clearResults();
              void handleSubmit(tab);
            }}
            classNames={{
              panel: "py-0",
            }}
          >
            <Tab key="netease" title="网易云" />
            <Tab key="lrclib" title="LrcLib" />
            {PROVIDER_TABS.map(provider => (
              <Tab key={provider} title={PROVIDER_LABELS[provider]} />
            ))}
          </Tabs>
          {activeTab === "netease" ? (
            <NeteaseTab
              songs={neteaseSongs}
              loading={neteaseLoading}
              onAdoptLyrics={handleAdoptLyrics}
              onAdoptEmpty={handleAdoptEmpty}
            />
          ) : activeTab === "lrclib" ? (
            <LrclibTab
              songs={lrclibSongs}
              loading={lrclibLoading}
              onAdoptLyrics={handleAdoptLyrics}
              onAdoptEmpty={handleAdoptEmpty}
            />
          ) : (
            <ProviderTab
              provider={activeTab}
              candidates={providerCandidates}
              loading={providerLoading}
              error={providerError}
              onAdopt={handleAdoptProviderLyrics}
              onAdoptEmpty={handleAdoptEmpty}
            />
          )}
        </ModalBody>
      </ModalContent>
    </Modal>
  );
};

export default LyricsSearchModal;
