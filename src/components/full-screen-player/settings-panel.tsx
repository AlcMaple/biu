import { useEffect, useId, useState } from "react";
import { Controller, useForm, useWatch } from "react-hook-form";

import { Switch } from "@heroui/react";
import { useShallow } from "zustand/shallow";

import { useIsMobileLayout } from "@/common/hooks/use-responsive";
import { isHex } from "@/common/utils/color";
import ColorPicker from "@/components/color-picker";
import { isWeb } from "@/platform";
import { useFullScreenPlayerSettings } from "@/store/full-screen-player-settings";
import { usePlayList } from "@/store/play-list";

const FullScreenPlayerSettingsPanel = ({
  isUiVisible = true,
  fancy = false,
  fancyColors,
}: {
  isUiVisible?: boolean;
  fancy?: boolean;
  fancyColors?: { lyrics: string; spectrum: string };
}) => {
  const isMobileLayout = useIsMobileLayout();
  const labels = useId();
  const switchClasses = fancy
    ? { wrapper: "fancy-player-switch-track", thumb: "fancy-player-switch-thumb" }
    : undefined;
  const { playId, list } = usePlayList(
    useShallow(state => ({
      playId: state.playId,
      list: state.list,
    })),
  );
  const playItem = list.find(item => item.id === playId);
  const isLocal = playItem?.source === "local";
  const {
    showLyrics,
    showSpectrum,
    showFancySpectrum,
    showCover,
    showBlurredBackground,
    backgroundColor,
    spectrumColor,
    lyricsColor,
    useFancyPlayer,
    update,
  } = useFullScreenPlayerSettings(
    useShallow(s => ({
      showLyrics: s.showLyrics,
      showSpectrum: s.showSpectrum,
      showFancySpectrum: s.showFancySpectrum,
      showCover: s.showCover,
      showBlurredBackground: s.showBlurredBackground,
      backgroundColor: s.backgroundColor,
      spectrumColor: s.spectrumColor,
      lyricsColor: s.lyricsColor,
      useFancyPlayer: s.useFancyPlayer,
      update: s.update,
    })),
  );

  const { control, setValue } = useForm({
    defaultValues: {
      showLyrics,
      showSpectrum,
      showFancySpectrum,
      showCover,
      showBlurredBackground,
      backgroundColor,
      spectrumColor,
      lyricsColor,
      useFancyPlayer,
    },
    mode: "onChange",
  });

  const [lyricsPickerOpen, setLyricsPickerOpen] = useState(false);
  const [spectrumPickerOpen, setSpectrumPickerOpen] = useState(false);
  const [backgroundPickerOpen, setBackgroundPickerOpen] = useState(false);

  useEffect(() => {
    if (!isUiVisible) {
      setLyricsPickerOpen(false);
      setSpectrumPickerOpen(false);
      setBackgroundPickerOpen(false);
    }
  }, [isUiVisible]);

  useEffect(() => {
    setValue("showLyrics", showLyrics);
    setValue("showSpectrum", showSpectrum);
    setValue("showFancySpectrum", showFancySpectrum);
    setValue("showCover", showCover);
    setValue("showBlurredBackground", showBlurredBackground);
    setValue("backgroundColor", backgroundColor);
    setValue("spectrumColor", spectrumColor);
    setValue("lyricsColor", lyricsColor);
    setValue("useFancyPlayer", useFancyPlayer);
  }, [
    setValue,
    showLyrics,
    showSpectrum,
    showFancySpectrum,
    showCover,
    showBlurredBackground,
    backgroundColor,
    spectrumColor,
    lyricsColor,
    useFancyPlayer,
  ]);

  const values = useWatch({ control });

  useEffect(() => {
    if (!values || typeof values !== "object") return;
    update({
      showLyrics: values.showLyrics,
      showSpectrum: values.showSpectrum,
      showFancySpectrum: values.showFancySpectrum,
      showCover: values.showCover,
      showBlurredBackground: values.showBlurredBackground,
      useFancyPlayer: values.useFancyPlayer,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    values?.showLyrics,
    values?.showSpectrum,
    values?.showFancySpectrum,
    values?.showCover,
    values?.showBlurredBackground,
    values?.useFancyPlayer,
    update,
  ]);

  useEffect(() => {
    if (!values || typeof values !== "object") return;
    const sanitizeLyricsColor = (v?: string) => (isHex(v) ? v! : "#ffffff");
    const sanitizeSpectrumColor = (v?: string) => (v === "currentColor" || isHex(v) ? v! : "currentColor");
    const sanitizeBackgroundColor = (v?: string) => (isHex(v) ? v! : "#ffffff");
    const id = window.setTimeout(() => {
      update({
        spectrumColor: sanitizeSpectrumColor(values.spectrumColor),
        lyricsColor: sanitizeLyricsColor(values.lyricsColor),
        backgroundColor: sanitizeBackgroundColor(values.backgroundColor),
      });
    }, 200);
    return () => window.clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [values?.spectrumColor, values?.lyricsColor, values?.backgroundColor, update]);

  return (
    <div className={isMobileLayout ? "w-[min(82vw,340px)] min-w-0 space-y-4" : "min-w-[320px] space-y-4"}>
      {!isWeb && (
        <div className="flex items-center justify-between">
          <div className="mr-6 space-y-0.5">
            <div id={`${labels}-fancy`} className="text-medium">
              精美全屏播放器
            </div>
            <div className="text-xs text-zinc-500">使用艺术风格的沉浸式界面</div>
          </div>
          <Controller
            control={control}
            name="useFancyPlayer"
            render={({ field }) => (
              <Switch
                aria-labelledby={`${labels}-fancy`}
                classNames={switchClasses}
                isSelected={field.value}
                onValueChange={field.onChange}
              />
            )}
          />
        </div>
      )}

      <div className="flex items-center justify-between">
        <div id={`${labels}-lyrics`} className="text-medium mr-6">
          显示歌词
        </div>
        <Controller
          control={control}
          name="showLyrics"
          render={({ field }) => (
            <Switch
              aria-labelledby={`${labels}-lyrics`}
              classNames={switchClasses}
              isSelected={field.value}
              onValueChange={field.onChange}
            />
          )}
        />
      </div>
      {values?.showLyrics && (
        <div className="flex items-center justify-between">
          <div className="text-medium mr-6">歌词字体颜色</div>
          <Controller
            control={control}
            name="lyricsColor"
            render={({ field }) => {
              const v = field.value;
              const pickerValue = fancyColors?.lyrics ?? (isHex(v) ? v : "#ffffff");
              return (
                <ColorPicker
                  value={pickerValue}
                  onChange={hex => field.onChange(hex)}
                  isOpen={lyricsPickerOpen && isUiVisible}
                  onOpenChange={setLyricsPickerOpen}
                >
                  <div
                    className="border-default h-8 w-12 rounded-full border"
                    style={{ backgroundColor: fancyColors ? pickerValue : field.value || undefined }}
                  />
                </ColorPicker>
              );
            }}
          />
        </div>
      )}

      <div className="flex items-center justify-between">
        <div id={`${labels}-spectrum`} className="text-medium mr-6">
          显示频谱图
        </div>
        <Controller
          control={control}
          name={fancy ? "showFancySpectrum" : "showSpectrum"}
          render={({ field }) => (
            <Switch
              aria-labelledby={`${labels}-spectrum`}
              classNames={switchClasses}
              isSelected={field.value}
              onValueChange={field.onChange}
            />
          )}
        />
      </div>
      {(fancy ? values?.showFancySpectrum : values?.showSpectrum) && (
        <div className="flex items-center justify-between">
          <div className="text-medium mr-6">频谱图颜色</div>
          <Controller
            control={control}
            name="spectrumColor"
            render={({ field }) => {
              const v = field.value;
              const pickerValue = isHex(v) ? v : (fancyColors?.spectrum ?? "#ffffff");
              return (
                <ColorPicker
                  value={pickerValue}
                  onChange={hex => field.onChange(hex)}
                  isOpen={spectrumPickerOpen && isUiVisible}
                  onOpenChange={setSpectrumPickerOpen}
                >
                  <div
                    className="border-default h-8 w-12 rounded-full border"
                    style={{ backgroundColor: isHex(v) || fancyColors ? pickerValue : undefined }}
                  />
                </ColorPicker>
              );
            }}
          />
        </div>
      )}

      <div className="flex items-center justify-between">
        <div id={`${labels}-cover`} className="text-medium mr-6">
          显示封面
        </div>
        <Controller
          control={control}
          name="showCover"
          render={({ field }) => (
            <Switch
              aria-labelledby={`${labels}-cover`}
              classNames={switchClasses}
              isSelected={field.value}
              onValueChange={field.onChange}
              isDisabled={isLocal}
            />
          )}
        />
      </div>

      <div className="flex items-center justify-between">
        <div id={`${labels}-background`} className="text-medium mr-6">
          {fancy ? "显示封面背景" : "显示虚化背景"}
        </div>
        <Controller
          control={control}
          name="showBlurredBackground"
          render={({ field }) => (
            <Switch
              aria-labelledby={`${labels}-background`}
              classNames={switchClasses}
              isSelected={field.value}
              onValueChange={field.onChange}
            />
          )}
        />
      </div>
      {!values?.showBlurredBackground && (
        <div className="flex items-center justify-between">
          <div className="text-medium mr-6">背景颜色</div>
          <Controller
            control={control}
            name="backgroundColor"
            render={({ field }) => {
              return (
                <ColorPicker
                  value={field.value}
                  onChange={hex => field.onChange(hex)}
                  isOpen={backgroundPickerOpen && isUiVisible}
                  onOpenChange={setBackgroundPickerOpen}
                >
                  <div
                    className="border-default h-8 w-12 rounded-full border"
                    style={{ backgroundColor: field.value }}
                  />
                </ColorPicker>
              );
            }}
          />
        </div>
      )}
    </div>
  );
};

export default FullScreenPlayerSettingsPanel;
