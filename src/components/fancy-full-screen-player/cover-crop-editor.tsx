import { type CSSProperties, type PointerEvent, useEffect, useId, useRef, useState } from "react";

import { Button } from "@heroui/react";
import { RiArrowLeftSLine } from "@remixicon/react";

import {
  type FancyCoverCrop,
  coverCropBounds,
  coverCropStyle,
  defaultCoverCrop,
  maxCoverZoom,
} from "@/common/utils/fancy-player-crop";
import { fancyPlayerImageSrc } from "@/common/utils/fancy-player-image";

interface Props {
  path: string;
  frameAspect: number;
  savedCrop?: FancyCoverCrop;
  onBack: () => void;
  onApply: (crop: FancyCoverCrop | null) => void;
}

const direction = new Map<string, [number, number]>([
  ["ArrowLeft", [-1, 0]],
  ["ArrowRight", [1, 0]],
  ["ArrowUp", [0, -1]],
  ["ArrowDown", [0, 1]],
]);

function sourcePoint(event: PointerEvent<HTMLButtonElement>) {
  const rect = event.currentTarget.getBoundingClientRect();
  return { x: (event.clientX - rect.left) / rect.width, y: (event.clientY - rect.top) / rect.height };
}

export default function CoverCropEditor({ path, frameAspect, savedCrop, onBack, onApply }: Props) {
  const [imageAspect, setImageAspect] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [draft, setDraft] = useState<FancyCoverCrop | null>(savedCrop ?? null);
  const backButton = useRef<HTMLButtonElement>(null);
  const drag = useRef<{ id: number; x: number; y: number } | null>(null);
  const zoomId = useId();
  const src = fancyPlayerImageSrc(path);
  const crop = draft ?? defaultCoverCrop(imageAspect ?? 1, frameAspect);
  const bounds = coverCropBounds(crop, imageAspect ?? 1, frameAspect);
  const ready = imageAspect !== null && !failed;
  const position = (left: number, top: number) => {
    const center = (edge: number, size: number) => Math.max(0, Math.min(1 - size, edge)) + size / 2;
    setDraft({
      zoom: crop.zoom,
      x: bounds.width < 1 ? center(left, bounds.width) : crop.x,
      y: bounds.height < 1 ? center(top, bounds.height) : crop.y,
    });
  };

  useEffect(() => {
    backButton.current?.focus({ preventScroll: true });
  }, []);

  return (
    <>
      <div className="grid items-center gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(120px,27%)]">
        <div className="fancy-player-crop-area">
          {!ready && (
            <p role="status" className="col-start-1 row-start-1 p-4 text-center text-sm">
              {failed ? "无法打开这张图片，请检查原文件或选另一张" : "正在加载图片…"}
            </p>
          )}
          <button
            type="button"
            aria-label="移动裁切框"
            aria-keyshortcuts="ArrowLeft ArrowRight ArrowUp ArrowDown"
            disabled={!ready}
            className="fancy-player-crop-board col-start-1 row-start-1"
            style={
              { "--fancy-source-aspect": imageAspect ?? 1, visibility: ready ? "visible" : "hidden" } as CSSProperties
            }
            onPointerDown={event => {
              if (event.button !== 0 || drag.current) return;
              const point = sourcePoint(event);
              const inside =
                point.x >= bounds.left &&
                point.x <= bounds.left + bounds.width &&
                point.y >= bounds.top &&
                point.y <= bounds.top + bounds.height;
              const x = inside ? point.x - bounds.left : bounds.width / 2;
              const y = inside ? point.y - bounds.top : bounds.height / 2;
              drag.current = { id: event.pointerId, x, y };
              event.currentTarget.setPointerCapture(event.pointerId);
              if (!inside) position(point.x - x, point.y - y);
            }}
            onPointerMove={event => {
              if (drag.current?.id !== event.pointerId) return;
              const point = sourcePoint(event);
              position(point.x - drag.current.x, point.y - drag.current.y);
            }}
            onLostPointerCapture={() => {
              drag.current = null;
            }}
            onKeyDown={event => {
              const step = direction.get(event.key);
              if (!step) return;
              event.preventDefault();
              position(bounds.left + step[0] * 0.035, bounds.top + step[1] * 0.035);
            }}
          >
            <img
              src={src}
              alt=""
              referrerPolicy="no-referrer"
              draggable={false}
              className="fancy-player-crop-source pointer-events-none absolute inset-0 size-full"
              onLoad={event => {
                const { naturalWidth, naturalHeight } = event.currentTarget;
                if (naturalWidth && naturalHeight) setImageAspect(naturalWidth / naturalHeight);
                else setFailed(true);
              }}
              onError={() => setFailed(true)}
            />
            <span
              aria-hidden="true"
              className="fancy-player-crop-selection"
              style={{
                left: `${bounds.left * 100}%`,
                top: `${bounds.top * 100}%`,
                width: `${bounds.width * 100}%`,
                height: `${bounds.height * 100}%`,
              }}
            />
          </button>
        </div>
        <div className="mx-auto flex w-full max-w-36 items-center gap-2 sm:max-w-none sm:flex-col">
          <span className="text-xs">预览</span>
          <div className="fancy-player-crop-preview w-full overflow-hidden rounded-lg">
            {ready && (
              <img
                src={src}
                alt=""
                referrerPolicy="no-referrer"
                draggable={false}
                className="size-full object-cover"
                style={coverCropStyle(draft ?? undefined, imageAspect, frameAspect)}
              />
            )}
          </div>
        </div>
      </div>
      <div className="flex min-h-9 items-center gap-3 text-sm">
        <label htmlFor={zoomId}>缩放</label>
        <input
          id={zoomId}
          type="range"
          min={1}
          max={maxCoverZoom}
          step={0.01}
          value={crop.zoom}
          aria-valuetext={`${Math.round(crop.zoom * 100)}%`}
          className="fancy-player-crop-zoom min-w-0 flex-1"
          disabled={!ready}
          onChange={event => setDraft({ ...crop, zoom: event.currentTarget.valueAsNumber })}
        />
        <span aria-hidden="true" className="w-11 text-end tabular-nums">
          {Math.round(crop.zoom * 100)}%
        </span>
      </div>
      <div className="flex flex-wrap justify-between gap-2">
        <Button
          ref={backButton}
          variant="light"
          onPress={onBack}
          startContent={<RiArrowLeftSLine size={17} aria-hidden />}
        >
          返回图片册
        </Button>
        <div className="flex gap-2">
          <Button variant="light" isDisabled={!ready || !draft} onPress={() => setDraft(null)}>
            重置
          </Button>
          <Button color="primary" isDisabled={!ready} onPress={() => onApply(draft)}>
            使用封面
          </Button>
        </div>
      </div>
    </>
  );
}
