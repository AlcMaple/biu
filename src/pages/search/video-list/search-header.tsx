import React from "react";

import { Tab, Tabs, Switch } from "@heroui/react";
import { RiPlayFill } from "@remixicon/react";

import type { WebSearchTypeVideoParams } from "@/service/web-interface-search-type";

import { useIsMobileLayout } from "@/common/hooks/use-responsive";
import AsyncButton from "@/components/async-button";

export type SortOrder = WebSearchTypeVideoParams["order"];

interface SearchHeaderProps {
  order: SortOrder;
  onOrderChange: (order: SortOrder) => void;
  musicOnly: boolean;
  onMusicOnlyChange: (value: boolean) => void;
  onPlayAll: () => void;
  playAllDisabled?: boolean;
}

const sortOptions: { label: string; short: string; value: SortOrder }[] = [
  { label: "综合排序", short: "综合", value: "totalrank" },
  { label: "最多播放", short: "播放量", value: "click" },
  { label: "最新发布", short: "最新", value: "pubdate" },
  { label: "最多弹幕", short: "弹幕量", value: "dm" },
  { label: "最多收藏", short: "收藏量", value: "stow" },
];

export default function SearchHeader({
  order,
  onOrderChange,
  musicOnly,
  onMusicOnlyChange,
  onPlayAll,
  playAllDisabled,
}: SearchHeaderProps) {
  const isMobileLayout = useIsMobileLayout();

  if (isMobileLayout) {
    return (
      <div className="flex flex-col gap-2 px-4 pb-4">
        <div className="min-w-0">
          <Tabs
            variant="light"
            radius="md"
            classNames={{
              cursor: "rounded-medium",
              tabList: "w-full gap-0 p-0",
              tab: "min-w-0 flex-1 px-0 text-sm",
            }}
            className="w-full"
            selectedKey={order}
            onSelectionChange={key => onOrderChange(key as SortOrder)}
          >
            {sortOptions.map(option => (
              <Tab key={option.value} aria-label={option.label} title={option.short} />
            ))}
          </Tabs>
        </div>
        <div className="flex items-center justify-between gap-3">
          <Switch isSelected={musicOnly} onValueChange={onMusicOnlyChange} size="sm">
            仅音乐分区
          </Switch>
          <AsyncButton
            color="primary"
            size="sm"
            startContent={<RiPlayFill size={18} />}
            isDisabled={playAllDisabled}
            onPress={onPlayAll}
            className="dark:text-black"
          >
            全部播放
          </AsyncButton>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-y-2 px-4 pb-4">
      <Tabs
        variant="light"
        radius="md"
        classNames={{
          cursor: "rounded-medium",
        }}
        className="-ml-1"
        selectedKey={order}
        onSelectionChange={key => onOrderChange(key as SortOrder)}
      >
        {sortOptions.map(option => (
          <Tab key={option.value} title={option.label} />
        ))}
      </Tabs>

      <div className="flex items-center gap-4">
        <AsyncButton
          color="primary"
          size="sm"
          startContent={<RiPlayFill size={18} />}
          isDisabled={playAllDisabled}
          onPress={onPlayAll}
          className="dark:text-black"
        >
          全部播放
        </AsyncButton>
        <Switch isSelected={musicOnly} onValueChange={onMusicOnlyChange} size="sm">
          仅音乐分区
        </Switch>
      </div>
    </div>
  );
}
