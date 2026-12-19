import React, { useState } from "react";

import { Button, Listbox, ListboxItem, Popover, PopoverContent, PopoverTrigger } from "@heroui/react";
import { RiMore2Line } from "@remixicon/react";
import { twMerge } from "tailwind-merge";

import type { ContextMenuItem } from "@/components/context-menu";

import { useWebGuest } from "@/common/hooks/use-web-guest";

export interface OperationMenuProps {
  heading?: React.ReactNode;
  items: ContextMenuItem[];
  onAction?: (key: string) => void;
}

const OperationMenu = ({ items, onAction, heading }: OperationMenuProps) => {
  const guest = useWebGuest();
  const [isOpen, setIsOpen] = useState(false);

  return (
    <span
      className="flex flex-none"
      // MusicListItem is a pressable div. Keep the nested menu trigger from
      // bubbling into the row press (especially on touch, where pointerdown
      // starts the parent press before the popover gets a chance to open).
      onPointerDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}
    >
      <Popover radius="md" isOpen={isOpen} onOpenChange={setIsOpen} placement="bottom-end" offset={4} disableAnimation>
        <PopoverTrigger>
          <Button isIconOnly variant="light" size="sm" aria-label="操作菜单">
            <RiMore2Line size={16} />
          </Button>
        </PopoverTrigger>
        <PopoverContent
          className={
            heading
              ? "max-h-[calc(100dvh-40px-var(--safe-bottom))] w-[min(320px,calc(100vw-32px))] items-stretch overflow-y-auto overscroll-contain p-0"
              : "min-w-[140px] p-0"
          }
        >
          {heading && (
            <div className="border-divider shrink-0 border-b px-4 py-3 text-sm leading-5 [overflow-wrap:anywhere] whitespace-normal">
              {heading}
            </div>
          )}
          {/* @ts-ignore 忽略 ListboxItem 的 key 类型错误 */}
          <Listbox
            aria-label="操作菜单"
            selectionMode="none"
            onAction={key => {
              onAction?.(key as string);
              setIsOpen(false);
            }}
            className="p-2"
          >
            {items
              .filter(item => !item.hidden && !(guest && item.key.startsWith("download-")))
              .map(item => (
                <ListboxItem
                  key={item.key}
                  startContent={item.icon}
                  className={twMerge("rounded-medium", item.className)}
                  color={item.color}
                >
                  {item.label}
                </ListboxItem>
              ))}
          </Listbox>
        </PopoverContent>
      </Popover>
    </span>
  );
};

export default OperationMenu;
