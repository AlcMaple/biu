import type { IpcHandlerProps } from "./types";

import { registerFancyPlayerThumbHandlers } from "./api/fancy-player-thumb";
import { registerAppHandlers } from "./app";
import { registerCookieIpcHandlers } from "./cookie";
import { registerDialogHandlers } from "./dialog";
import { registerDownloadHandlers } from "./download";
import { registerFancyVideoHandlers } from "./fancy-video";
import { registerFontHandlers } from "./font";
import { registerHeartbeatHandlers } from "./heartbeat";
import { registerLocalMusicHandlers } from "./local-music";
import { registerLyricsHandlers } from "./lyrics";
import { registerLyricsAlignHandlers } from "./lyrics-align";
import { registerShazamHandlers } from "./shazam";
import { registerShortcutHandlers } from "./shortcut";
import { registerStoreHandlers } from "./store";
import { registerWindowHandlers } from "./window";

export function registerIpcHandlers(props: IpcHandlerProps) {
  const readLocalFavorites = registerStoreHandlers();
  registerDialogHandlers();
  registerFontHandlers();
  registerDownloadHandlers(props);
  registerAppHandlers();
  registerCookieIpcHandlers();
  registerWindowHandlers(props);
  registerShortcutHandlers(props);
  registerLyricsHandlers();
  registerLyricsAlignHandlers(readLocalFavorites);
  registerLocalMusicHandlers();
  registerShazamHandlers();
  registerFancyPlayerThumbHandlers();
  registerFancyVideoHandlers(props, readLocalFavorites);
  registerHeartbeatHandlers();
}
