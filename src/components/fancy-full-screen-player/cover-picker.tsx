import { useState } from "react";

import { Button, Modal, ModalBody, ModalContent, ModalHeader, addToast } from "@heroui/react";
import { RiAddLine, RiCheckLine, RiImageLine } from "@remixicon/react";
import clsx from "classnames";

import { fancyPlayerImageSrc } from "@/common/utils/fancy-player-image";
import platform from "@/platform";
import { useFancyPlayerImages } from "@/store/fancy-player-images";

interface Props {
  current: string;
  isOpen: boolean;
  onClose: () => void;
  onSelect: (path: string) => void;
}

export default function CoverPicker({ current, isOpen, onClose, onSelect }: Props) {
  const images = useFancyPlayerImages(s => s.images);
  const thumbs = useFancyPlayerImages(s => s.thumbs);
  const [isAdding, setIsAdding] = useState(false);

  const addImages = async () => {
    setIsAdding(true);
    try {
      const paths = await platform.selectImages();
      if (paths.length) await useFancyPlayerImages.getState().addImages(paths);
    } catch {
      addToast({ title: "无法添加图片，请重试", color: "warning" });
    } finally {
      setIsAdding(false);
    }
  };

  return (
    <Modal isOpen={isOpen} onClose={onClose} scrollBehavior="inside" placement="center" size="2xl">
      <ModalContent className="dark border border-white/10 bg-zinc-900 text-white">
        <ModalHeader>更换封面</ModalHeader>
        <ModalBody className="pb-5">
          {images.length ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {images.map(path => {
                const name = path.split(/[/\\]/).at(-1) || "图片";
                const selected = current === path;
                const source = fancyPlayerImageSrc(path);
                const thumb = thumbs[path] ? fancyPlayerImageSrc(thumbs[path]) : undefined;
                return (
                  <button
                    key={path}
                    type="button"
                    aria-pressed={selected}
                    onClick={() => onSelect(path)}
                    className={clsx(
                      "min-w-0 cursor-pointer rounded-xl border bg-white/5 p-1.5 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-amber-100",
                      selected ? "border-amber-200/80" : "border-transparent hover:border-white/30",
                    )}
                  >
                    <span className="relative block aspect-square overflow-hidden rounded-lg bg-black/20">
                      <img
                        src={thumb ?? source}
                        alt=""
                        loading="lazy"
                        decoding="async"
                        onError={event => {
                          if (thumb && thumb !== source && event.currentTarget.getAttribute("src") === thumb) {
                            event.currentTarget.src = source;
                          }
                        }}
                        className="size-full object-cover"
                        draggable={false}
                      />
                      {selected && (
                        <span className="absolute right-1.5 bottom-1.5 rounded-full bg-amber-100 p-0.5 text-zinc-900">
                          <RiCheckLine size={16} aria-hidden />
                        </span>
                      )}
                    </span>
                    <span className="block truncate px-0.5 pt-1.5 pb-0.5 text-xs text-zinc-300">{name}</span>
                  </button>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-col items-center gap-3 py-8 text-sm text-zinc-400">
              <RiImageLine size={28} aria-hidden />
              <p>图片册还是空的</p>
              <Button
                variant="flat"
                onPress={addImages}
                isLoading={isAdding}
                startContent={<RiAddLine size={16} aria-hidden />}
              >
                添加图片
              </Button>
            </div>
          )}
        </ModalBody>
      </ModalContent>
    </Modal>
  );
}
