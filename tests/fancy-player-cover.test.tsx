import { act } from "react";
import { createRoot, type Root } from "react-dom/client";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  isPlayerOpen: true,
  closePlayer: vi.fn(),
  selectImages: vi.fn(),
  peekFancyPlayerThumb: vi.fn(),
  addToast: vi.fn(),
}));

vi.mock("@heroui/react", async importOriginal => ({
  ...(await importOriginal<typeof import("@heroui/react")>()),
  addToast: mocks.addToast,
}));
vi.mock("@/platform", () => ({
  default: {
    getPlatform: () => "windows",
    selectImages: mocks.selectImages,
    peekFancyPlayerThumb: mocks.peekFancyPlayerThumb,
  },
  isElectron: true,
  isWeb: false,
}));
vi.mock("@/store/play-list", async () => {
  const { create } = await import("zustand");
  return {
    usePlayList: create(() => ({
      playId: "one",
      isPlaying: false,
      list: [
        { id: "one", title: "正在播放的歌曲" },
        { id: "two", title: "下一首歌" },
      ],
    })),
  };
});
vi.mock("@/store/modal", () => ({
  useModalStore: (
    selector: (state: { isFullScreenPlayerOpen: boolean; closeFullScreenPlayer: () => void }) => unknown,
  ) => selector({ isFullScreenPlayerOpen: mocks.isPlayerOpen, closeFullScreenPlayer: mocks.closePlayer }),
}));
vi.mock("@/store/local-fav-items", () => ({ useLocalFavItemsStore: {} }));
vi.mock("@/components/fancy-full-screen-player/cinematic-stage", () => ({ default: () => null }));
vi.mock("@/components/fancy-full-screen-player/artwork-palette", async importOriginal => {
  const palette = await importOriginal<typeof import("@/components/fancy-full-screen-player/artwork-palette")>();
  return { ...palette, readArtworkPalette: async () => palette.defaultArtworkPalette };
});
vi.mock("@/components/full-screen-player/settings-panel", () => ({ default: () => null }));
vi.mock("@/components/lyrics", () => ({ default: () => null }));
vi.mock("@/components/music-play-control", () => ({ default: () => null }));
vi.mock("@/components/window-action", () => ({ default: () => null }));

import FancyFullScreenPlayer from "@/components/fancy-full-screen-player";
import { useFancyPlayerImages } from "@/store/fancy-player-images";
import { usePlayList } from "@/store/play-list";

const first = "C:/图片册/初始.png";
const chosen = "C:/图片册/海边 #1.png";
const thumbnail = "C:/缩略图/海边.jpg";
const firstUrl = "file:///C:/%E5%9B%BE%E7%89%87%E5%86%8C/%E5%88%9D%E5%A7%8B.png";
const chosenUrl = "file:///C:/%E5%9B%BE%E7%89%87%E5%86%8C/%E6%B5%B7%E8%BE%B9%20%231.png";
const thumbnailUrl = "file:///C:/%E7%BC%A9%E7%95%A5%E5%9B%BE/%E6%B5%B7%E8%BE%B9.jpg";

let root: Root;
let host: HTMLDivElement;
let requests: HTMLImageElement[];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  mocks.isPlayerOpen = true;
  const OriginalImage = window.Image;
  requests = [];
  vi.stubGlobal("Image", function () {
    const image = new OriginalImage();
    vi.spyOn(image, "naturalWidth", "get").mockImplementation(() => (image.src === firstUrl ? 640 : 360));
    vi.spyOn(image, "naturalHeight", "get").mockImplementation(() => (image.src === firstUrl ? 360 : 640));
    requests.push(image);
    return image;
  });
  vi.spyOn(Math, "random").mockReturnValue(0);
  usePlayList.setState({ playId: "one" });
  useFancyPlayerImages.setState({ images: [first, chosen], thumbs: { [chosen]: thumbnail }, coverCrops: {} });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

const renderPlayer = () => act(async () => root.render(<FancyFullScreenPlayer />));
const coverButton = () => document.querySelector<HTMLButtonElement>('button[aria-label="更换封面"]')!;
const openPicker = () => act(async () => coverButton().click());
const option = (name: string) =>
  Array.from(document.querySelectorAll<HTMLButtonElement>("button")).find(button => button.textContent === name)!;
const choose = (name: string) => act(async () => option(name).click());
const finishImage = (image = requests.at(-1)!, event = "load") =>
  act(async () => image.dispatchEvent(new Event(event)));

function expectArtwork(src: string) {
  const cover = Array.from(coverButton().querySelectorAll("img")).find(
    image => image.parentElement?.style.opacity === "1",
  );
  const background = Array.from(document.querySelectorAll<HTMLElement>(".fancy-player-background")).find(
    image => image.parentElement?.style.opacity === "1",
  );
  expect(cover).toHaveAttribute("src", src);
  expect(cover?.style.objectPosition).toBe(src === firstUrl ? "center" : "50% 40%");
  expect(background?.style.backgroundImage).toContain(src);
}

it("selects an imported image from the cover and switches both layers after the original loads", async () => {
  await renderPlayer();
  await finishImage();
  expectArtwork(firstUrl);

  await openPicker();
  const preview = option("海边 #1.png").querySelector("img")!;
  expect(preview).toHaveAttribute("src", thumbnailUrl);
  await act(async () => preview.dispatchEvent(new Event("error")));
  expect(preview).toHaveAttribute("src", chosenUrl);
  expect(option("初始.png")).toHaveAttribute("aria-pressed", "true");
  await choose("海边 #1.png");
  expect(requests.at(-1)?.src).toBe(chosenUrl);
  expectArtwork(firstUrl);

  await finishImage();
  expectArtwork(chosenUrl);
  const previousCover = Array.from(coverButton().querySelectorAll("img")).find(image => image.src === firstUrl);
  expect(previousCover?.style.objectPosition).toBe("center");
  await openPicker();
  expect(option("海边 #1.png")).toHaveAttribute("aria-pressed", "true");
  await act(async () =>
    option("海边 #1.png").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
  );
  expect(coverButton()).toHaveAttribute("aria-expanded", "false");
  expect(mocks.closePlayer).not.toHaveBeenCalled();
  await act(async () => usePlayList.setState({ playId: "two" }));
  await finishImage();
  expectArtwork(firstUrl);
});

it("keeps the current cover when an image is missing or a new song supersedes the selection", async () => {
  await renderPlayer();
  await finishImage();
  await openPicker();
  await choose("海边 #1.png");
  await finishImage(requests.at(-1), "error");
  expectArtwork(firstUrl);
  expect(mocks.addToast).toHaveBeenCalledWith(expect.objectContaining({ title: expect.stringContaining("原文件") }));

  await openPicker();
  await choose("海边 #1.png");
  const manual = requests.at(-1)!;
  await act(async () => usePlayList.setState({ playId: "two" }));
  expect(requests.at(-1)).not.toBe(manual);
  await finishImage(manual);
  expectArtwork(firstUrl);
  await finishImage();
  expectArtwork(chosenUrl);
});

it("saves the crop from the album preview for that cover without changing the background framing", async () => {
  await renderPlayer();
  await finishImage();
  const openCrop = async () => {
    await openPicker();
    await act(async () => document.querySelector<HTMLButtonElement>('button[aria-label="裁切 初始.png"]')!.click());
    const image = document.querySelector<HTMLImageElement>(".fancy-player-crop-source")!;
    vi.spyOn(image, "naturalWidth", "get").mockReturnValue(640);
    vi.spyOn(image, "naturalHeight", "get").mockReturnValue(360);
    await finishImage(image);
  };
  const preview = () => document.querySelector<HTMLImageElement>(".fancy-player-crop-preview img")!;
  const moveRight = () =>
    act(async () => {
      document
        .querySelector(".fancy-player-crop-board")!
        .dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });

  await openCrop();
  await moveRight();
  await act(async () => {
    const zoom = document.querySelector<HTMLInputElement>(".fancy-player-crop-zoom")!;
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(zoom, "1.5");
    zoom.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const position = preview().style.objectPosition;
  expect(position).not.toBe("center");
  expect(preview().style.transform).toBe("scale(1.5)");
  expect(useFancyPlayerImages.getState().coverCrops[first]).toBeUndefined();
  await choose("使用封面");
  const applied = useFancyPlayerImages.getState().coverCrops[first];
  expect(applied.zoom).toBe(1.5);
  expect(requests).toHaveLength(1);
  expect(coverButton().querySelector("img")?.style.objectPosition).toBe(position);
  const background = document.querySelector<HTMLElement>(".fancy-player-background")!;
  expect(background.style.backgroundImage).toContain(firstUrl);
  expect(background.style.transform).toBe("");

  await openCrop();
  expect(preview().style.objectPosition).toBe(position);
  await moveRight();
  expect(preview().style.objectPosition).not.toBe(position);
  await choose("返回图片册");
  expect(useFancyPlayerImages.getState().coverCrops[first]).toEqual(applied);
  expect(option("初始.png")).toHaveAttribute("aria-pressed", "true");
});

it("imports images from the empty picker into the same album", async () => {
  useFancyPlayerImages.setState({ images: [], thumbs: {} });
  mocks.selectImages.mockResolvedValueOnce([chosen]);
  mocks.peekFancyPlayerThumb.mockResolvedValueOnce(thumbnail);
  await renderPlayer();
  await openPicker();
  expect(document.body).toHaveTextContent("图片册还是空的");
  await choose("添加图片");
  expect(useFancyPlayerImages.getState().images).toEqual([chosen]);
  await choose("海边 #1.png");
  await finishImage();
  expectArtwork(chosenUrl);
});

it("keeps preparing the next cover while the player is closed", async () => {
  mocks.isPlayerOpen = false;
  await renderPlayer();
  await finishImage();
  await act(async () => usePlayList.setState({ playId: "two" }));
  expect(requests.at(-1)?.src).toBe(chosenUrl);
  await finishImage();
  mocks.isPlayerOpen = true;
  await renderPlayer();
  expectArtwork(chosenUrl);
  expect(requests).toHaveLength(2);
});

it("uses a neutral frame when the album is empty even if the track has a cover", async () => {
  useFancyPlayerImages.setState({ images: [] });
  const initialList = usePlayList.getState().list;
  usePlayList.setState({ list: initialList.map(item => ({ ...item, cover: first })) });
  try {
    await renderPlayer();
    expect(requests).toHaveLength(0);
    expect(coverButton().querySelector(".fancy-player-cover-placeholder")).not.toBeNull();
    expect(document.querySelector(".fancy-player-background")).toBeNull();
  } finally {
    await act(async () => usePlayList.setState({ list: initialList }));
  }
});

it("tries the next album image after a missing original", async () => {
  const initialList = usePlayList.getState().list;
  usePlayList.setState({ list: initialList.map(item => ({ ...item, cover: "https://example.invalid/cover.png" })) });
  try {
    await renderPlayer();
    await finishImage(requests.at(-1), "error");
    expect(requests.map(image => image.src)).toEqual([firstUrl, chosenUrl]);
    await finishImage();
    expectArtwork(chosenUrl);
  } finally {
    await act(async () => usePlayList.setState({ list: initialList }));
  }
});

it("shows the selected track duration while the audio element is switching tracks", async () => {
  const initial = usePlayList.getState();
  usePlayList.setState({
    duration: 225,
    list: initial.list.map(item => (item.id === "two" ? { ...item, duration: 8 } : item)),
    playId: "two",
  });
  try {
    await renderPlayer();
    expect(document.querySelector(".fancy-player-time-total")).toHaveTextContent("00:08");
  } finally {
    await act(async () => usePlayList.setState({ list: initial.list, duration: initial.duration }));
  }
});
