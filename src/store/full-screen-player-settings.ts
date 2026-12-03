import { create } from "zustand";
import { persist } from "zustand/middleware";

export interface FullScreenPlayerSettingsState {
  showLyrics: boolean;
  showSpectrum: boolean;
  showFancySpectrum: boolean;
  showCover: boolean;
  showBlurredBackground: boolean;
  backgroundColor?: string;
  spectrumColor?: string;
  lyricsColor?: string;
  /** 是否使用精美全屏播放器 */
  useFancyPlayer: boolean;
  /** 歌词下方是否显示译文 / 罗马音 */
  showTranslation: boolean;
  showRomanization: boolean;
}

interface Actions {
  update: (patch: Partial<FullScreenPlayerSettingsState>) => void;
  reset: () => void;
}

const defaultSettings: FullScreenPlayerSettingsState = {
  showLyrics: true,
  showSpectrum: false,
  showFancySpectrum: true,
  showCover: true,
  showBlurredBackground: true,
  backgroundColor: undefined,
  spectrumColor: "currentColor",
  lyricsColor: "#ffffff",
  useFancyPlayer: false,
  showTranslation: true,
  showRomanization: true,
};

export const useFullScreenPlayerSettings = create<FullScreenPlayerSettingsState & Actions>()(
  persist(
    set => ({
      ...defaultSettings,
      update: patch => set(patch),
      reset: () => set(defaultSettings),
    }),
    {
      name: "full-screen-player-settings",
      partialize: state => ({
        showLyrics: state.showLyrics,
        showSpectrum: state.showSpectrum,
        showFancySpectrum: state.showFancySpectrum,
        showCover: state.showCover,
        showBlurredBackground: state.showBlurredBackground,
        backgroundColor: state.backgroundColor,
        spectrumColor: state.spectrumColor,
        lyricsColor: state.lyricsColor,
        useFancyPlayer: state.useFancyPlayer,
        showTranslation: state.showTranslation,
        showRomanization: state.showRomanization,
      }),
    },
  ),
);
