import { type CSSProperties, useRef, useState } from "react";

import { Button, Modal, ModalBody, ModalContent, ModalHeader, addToast } from "@heroui/react";
import { RiAddLine, RiCheckLine, RiCropLine, RiImageLine } from "@remixicon/react";

import type { FancyCoverCrop } from "@/common/utils/fancy-player-crop";

import { fancyPlayerImageSrc } from "@/common/utils/fancy-player-image";
import platform from "@/platform";
import { useFancyPlayerImages } from "@/store/fancy-player-images";

import CoverCropEditor from "./cover-crop-editor";

interface Props {
  current: string;
  coverAspect: number;
  themeStyle: CSSProperties;
  isOpen: boolean;
  onClose: () => void;
  onSelect: (path: string, crop?: FancyCoverCrop | null) => void;
}

export default function CoverPicker({ current, coverAspect, themeStyle, isOpen, onClose, onSelect }: Props) {
  const images = useFancyPlayerImages(s => s.images);
  const thumbs = useFancyPlayerImages(s => s.thumbs);
  const coverCrops = useFancyPlayerImages(s => s.coverCrops);
  const [isAdding, setIsAdding] = useState(false);
  const [editPath, setEditPath] = useState<string | null>(null);
  const returnFocus = useRef<string | null>(null);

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

  const close = () => {
    setEditPath(null);
    returnFocus.current = null;
    onClose();
  };

  return (
    <Modal isOpen={isOpen} onClose={close} scrollBehavior="inside" placement="center" size="2xl">
      <ModalContent
        className="fancy-player-cover-picker dark"
        style={{ ...themeStyle, "--fancy-cover-aspect": coverAspect } as CSSProperties}
      >
        <ModalHeader>{editPath ? "裁切封面" : "更换封面"}</ModalHeader>
        <ModalBody className="pb-5">
          {editPath ? (
            <CoverCropEditor
              key={editPath}
              path={editPath}
              frameAspect={coverAspect}
              savedCrop={coverCrops[editPath]}
              onBack={() => {
                returnFocus.current = editPath;
                setEditPath(null);
              }}
              onApply={crop => {
                setEditPath(null);
                onSelect(editPath, crop);
              }}
            />
          ) : images.length ? (
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {images.map(path => {
                const name = path.split(/[/\\]/).at(-1) || "图片";
                const selected = current === path;
                const source = fancyPlayerImageSrc(path);
                const thumb = thumbs[path] ? fancyPlayerImageSrc(thumbs[path]) : undefined;
                return (
                  <div key={path} className="relative min-w-0">
                    <button
                      type="button"
                      aria-pressed={selected}
                      onClick={() => onSelect(path)}
                      className="fancy-player-cover-choice w-full min-w-0 cursor-pointer rounded-xl border p-1.5 text-left"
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
                          <span className="fancy-player-cover-check absolute top-1.5 right-1.5 rounded-full p-0.5">
                            <RiCheckLine size={16} aria-hidden />
                          </span>
                        )}
                      </span>
                      <span className="block truncate px-0.5 pt-1.5 pb-0.5 text-xs">{name}</span>
                    </button>
                    <button
                      type="button"
                      aria-label={`裁切 ${name}`}
                      className="fancy-player-cover-edit absolute bottom-9 left-3 inline-flex min-h-8 items-center gap-1 rounded-full px-2.5 text-xs"
                      ref={button => {
                        if (button && returnFocus.current === path) {
                          returnFocus.current = null;
                          button.focus();
                        }
                      }}
                      onClick={() => setEditPath(path)}
                    >
                      <RiCropLine size={14} aria-hidden />
                      裁切
                    </button>
                  </div>
                );
              })}
            </div>
          ) : (
            <div className="flex flex-col items-center gap-3 py-8 text-sm">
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
