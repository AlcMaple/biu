import { contextBridge, ipcRenderer } from "electron";

import { channel } from "./ipc/channel";

let playerPrevHandler: ((_: Electron.IpcRendererEvent) => void) | null = null;
let playerNextHandler: ((_: Electron.IpcRendererEvent) => void) | null = null;
let playerToggleHandler: ((_: Electron.IpcRendererEvent) => void) | null = null;

const api: ElectronAPI = {
  preparePlaylistAccount: (mid, claim) => ipcRenderer.invoke(channel.store.preparePlaylistAccount, mid, claim),
  getStore: (name, owner) => ipcRenderer.invoke(channel.store.get, name, owner),
  rankingLocal: action => ipcRenderer.invoke(channel.store.rankingLocal, action),
  setStore: (name, value, owner) => ipcRenderer.invoke(channel.store.set, name, value, owner),
  clearStore: (name, owner) => ipcRenderer.invoke(channel.store.clear, name, owner),
  selectDirectory: (title?: string) => ipcRenderer.invoke(channel.dialog.selectDirectory, title),
  selectFile: () => ipcRenderer.invoke(channel.dialog.selectFile),
  selectImages: () => ipcRenderer.invoke(channel.dialog.selectImages),
  openDirectory: path => ipcRenderer.invoke(channel.dialog.openDirectory, path),
  showFileInFolder: filePath => ipcRenderer.invoke(channel.dialog.showFileInFolder, filePath),
  openExternal: url => ipcRenderer.invoke(channel.dialog.openExternal, url),
  getFonts: () => ipcRenderer.invoke(channel.font.getFonts),
  getCookie: key => ipcRenderer.invoke(channel.cookie.get, key),
  setCookie: (name, value, expirationDate) => ipcRenderer.invoke(channel.cookie.set, { name, value, expirationDate }),
  searchNeteaseSongs: params => ipcRenderer.invoke(channel.lyrics.searchNeteaseSongs, params),
  getNeteaseSimilarSongs: params => ipcRenderer.invoke(channel.lyrics.getNeteaseSimilarSongs, params),
  getNeteaseLyrics: params => ipcRenderer.invoke(channel.lyrics.getNeteaseLyrics, params),
  neteaseAudioMatch: params => ipcRenderer.invoke(channel.lyrics.neteaseAudioMatch, params),
  searchLrclibLyrics: params => ipcRenderer.invoke(channel.lyrics.searchLrclib, params),
  searchProviderLyrics: params => ipcRenderer.invoke(channel.lyrics.searchProvider, params),
  getProviderLyrics: params => ipcRenderer.invoke(channel.lyrics.getProvider, params),
  getAiSubtitle: url => ipcRenderer.invoke(channel.lyrics.aiSubtitle, url),
  alignRequest: req => ipcRenderer.invoke(channel.lyrics.alignRequest, req),
  alignLocalSong: req => ipcRenderer.invoke(channel.lyrics.alignLocalSong, req),
  setProxySettings: proxySettings => ipcRenderer.invoke(channel.app.setProxySettings, proxySettings),
  getPlaybackMediaStatus: url => ipcRenderer.invoke(channel.app.getPlaybackMediaStatus, url),
  probePlaybackSource: url => ipcRenderer.invoke(channel.app.probePlaybackSource, url),
  scanLocalMusic: dirs => ipcRenderer.invoke(channel.localMusic.scan, dirs),
  deleteLocalMusicFile: filePath => ipcRenderer.invoke(channel.localMusic.deleteFile, filePath),
  peekFancyPlayerThumb: sourcePath => ipcRenderer.invoke(channel.fancyPlayer.peekThumb, sourcePath),
  readFancyPlayerSourceFile: sourcePath => ipcRenderer.invoke(channel.fancyPlayer.readSourceFile, sourcePath),
  saveFancyPlayerThumb: (sourcePath, data) => ipcRenderer.invoke(channel.fancyPlayer.saveThumb, sourcePath, data),
  removeFancyPlayerThumb: sourcePath => ipcRenderer.invoke(channel.fancyPlayer.removeThumb, sourcePath),
  prepareFancyVideo: request => ipcRenderer.invoke(channel.fancyVideo.prepare, request),
  writeFancyVideo: (id, frames, count) => ipcRenderer.invoke(channel.fancyVideo.write, id, frames, count),
  finishFancyVideo: id => ipcRenderer.invoke(channel.fancyVideo.finish, id),
  cancelFancyVideo: id => ipcRenderer.invoke(channel.fancyVideo.cancel, id),
  // 监听来自主进程的导航事件，并将路径回调给渲染端
  navigate: cb => {
    const navigateHandler = (_: Electron.IpcRendererEvent, path: string) => {
      try {
        cb(path);
      } catch (error) {
        console.error("[preload] 导航回调失败:", error);
      }
    };

    ipcRenderer.on(channel.router.navigate, navigateHandler);

    return () => ipcRenderer.removeListener(channel.router.navigate, navigateHandler);
  },
  // 返回当前应用运行的平台（macos/windows/linux）
  getPlatform: () => {
    const platform: AppPlatForm =
      process.platform === "darwin" ? "macos" : process.platform === "win32" ? "windows" : "linux";

    return platform;
  },
  // 上报当前播放状态（播放/暂停）给主进程，用于更新任务栏缩略按钮
  updatePlaybackState: isPlaying => {
    try {
      ipcRenderer.send(channel.player.state, isPlaying);
    } catch (error) {
      console.error("[preload] 上报播放状态失败:", error);
    }
  },
  // 订阅主进程下发的快捷键命令
  onShortcutCommand: cb => {
    const handler = (_: Electron.IpcRendererEvent, cmd: ShortcutCommand) => {
      try {
        cb(cmd);
      } catch (error) {
        console.error("[preload] shortcut command callback failed:", error);
      }
    };

    ipcRenderer.on(channel.shortcut.triggered, handler);

    return () => ipcRenderer.removeListener(channel.shortcut.triggered, handler);
  },
  // 注册快捷键，返回是否注册成功
  registerShortcut: ({ id, accelerator }) => ipcRenderer.invoke(channel.shortcut.register, { id, accelerator }),
  // 注销指定快捷键
  unregisterShortcut: id => ipcRenderer.invoke(channel.shortcut.unregister, id),
  // 注册所有快捷键
  registerAllShortcuts: () => ipcRenderer.invoke(channel.shortcut.registerAll),
  // 注销所有快捷键
  unregisterAllShortcuts: () => ipcRenderer.invoke(channel.shortcut.unregisterAll),
  // 订阅主进程下发的播放器命令（上一首、下一首、播放/暂停）
  onPlayerCommand: cb => {
    // 先移除旧的监听，避免重复
    if (playerPrevHandler) {
      try {
        ipcRenderer.removeListener(channel.player.prev, playerPrevHandler);
      } catch (error) {
        console.error("[preload] 移除上一首监听器失败:", error);
      }
      playerPrevHandler = null;
    }
    if (playerNextHandler) {
      try {
        ipcRenderer.removeListener(channel.player.next, playerNextHandler);
      } catch (error) {
        console.error("[preload] 移除下一首监听器失败:", error);
      }
      playerNextHandler = null;
    }
    if (playerToggleHandler) {
      try {
        ipcRenderer.removeListener(channel.player.toggle, playerToggleHandler);
      } catch (error) {
        console.error("[preload] 移除播放/暂停监听器失败:", error);
      }
      playerToggleHandler = null;
    }
    playerPrevHandler = () => {
      try {
        cb("prev");
      } catch (error) {
        console.error("[preload] player prev 回调失败:", error);
      }
    };
    playerNextHandler = () => {
      try {
        cb("next");
      } catch (error) {
        console.error("[preload] player next 回调失败:", error);
      }
    };
    playerToggleHandler = () => {
      try {
        cb("toggle");
      } catch (error) {
        console.error("[preload] player toggle 回调失败:", error);
      }
    };

    ipcRenderer.on(channel.player.prev, playerPrevHandler);
    ipcRenderer.on(channel.player.next, playerNextHandler);
    ipcRenderer.on(channel.player.toggle, playerToggleHandler);

    return () => {
      if (playerPrevHandler) {
        ipcRenderer.removeListener(channel.player.prev, playerPrevHandler);
        playerPrevHandler = null;
      }
      if (playerNextHandler) {
        ipcRenderer.removeListener(channel.player.next, playerNextHandler);
        playerNextHandler = null;
      }
      if (playerToggleHandler) {
        ipcRenderer.removeListener(channel.player.toggle, playerToggleHandler);
        playerToggleHandler = null;
      }
    };
  },
  // 获取应用版本
  getAppVersion: () => ipcRenderer.invoke(channel.app.getVersion),
  isDev: () => ipcRenderer.invoke(channel.app.isDev),
  // 检查应用更新
  checkAppUpdate: () => ipcRenderer.invoke(channel.app.checkUpdate),
  // 监听应用更新事件
  onUpdateAvailable: cb => {
    const handler = (_, payload: AppUpdateReleaseInfo) => cb(payload);
    ipcRenderer.on(channel.app.onUpdateAvailable, handler);
    return () => ipcRenderer.removeListener(channel.app.onUpdateAvailable, handler);
  },
  // 检查是否支持自动更新
  isSupportAutoUpdate: () => {
    const platform = process.platform;
    if (platform === "darwin") return false;
    if (platform === "win32") {
      const isPortable = Boolean(process.env.PORTABLE_EXECUTABLE_DIR || process.env.PORTABLE_EXECUTABLE_FILE);
      return !isPortable;
    }
    const isAppImage = Boolean(process.env.APPIMAGE);
    return isAppImage;
  },
  // 下载应用更新
  downloadAppUpdate: () => ipcRenderer.invoke(channel.app.downloadUpdate),
  // 监听应用更新进度事件
  onDownloadAppProgress: cb => {
    const handler = (_, payload: DownloadAppMessage) => cb(payload);
    ipcRenderer.on(channel.app.updateMessage, handler);
    return () => ipcRenderer.removeListener(channel.app.updateMessage, handler);
  },
  // 退出并安装更新
  quitAndInstall: () => ipcRenderer.invoke(channel.app.quitAndInstall),
  // 切换 mini/主窗口
  toggleMiniPlayer: () => ipcRenderer.invoke(channel.window.toggleMini),
  // 显示/隐藏桌面歌词窗口，返回新的可见状态
  toggleDesktopLyrics: () => ipcRenderer.invoke(channel.window.toggleDesktopLyrics),
  // 设置桌面歌词窗口鼠标穿透
  setDesktopLyricsIgnoreMouseEvents: (ignore, options) => {
    ipcRenderer.send(channel.window.desktopLyricsSetIgnoreMouseEvents, ignore, options);
  },
  // 获取桌面歌词窗口位置和大小
  getDesktopLyricsBounds: () => ipcRenderer.invoke(channel.window.desktopLyricsGetBounds),
  // 设置桌面歌词窗口位置和大小
  setDesktopLyricsBounds: bounds => ipcRenderer.invoke(channel.window.desktopLyricsSetBounds, bounds),
  // 获取光标相对桌面歌词窗口左上角的坐标（光标在窗口外返回 null）
  // 用于锁定模式下兜底轮询，避免 setIgnoreMouseEvents forward 在 Windows 丢事件
  getDesktopLyricsCursorRelative: () => ipcRenderer.invoke(channel.window.desktopLyricsGetCursorRelative),
  // 订阅桌面歌词窗口可见性变化（窗口被内部关闭时通知）
  onDesktopLyricsVisibilityChange: cb => {
    const handler = (_: Electron.IpcRendererEvent, visible: boolean) => cb(visible);
    ipcRenderer.on(channel.window.desktopLyricsVisibilityChanged, handler);
    return () => ipcRenderer.removeListener(channel.window.desktopLyricsVisibilityChanged, handler);
  },
  // 最小化窗口
  minimizeWindow: () => ipcRenderer.send(channel.window.minimize),
  // 最大化/还原窗口
  toggleMaximizeWindow: () => ipcRenderer.send(channel.window.toggleMaximize),
  // 关闭窗口
  closeWindow: () => ipcRenderer.send(channel.window.close),
  // 判断窗口是否最大化
  isMaximized: () => ipcRenderer.invoke(channel.window.isMaximized),
  // 监听窗口最大化状态变化
  onWindowMaximizeChange: cb => {
    const maximizeHandler = () => cb(true);
    const unmaximizeHandler = () => cb(false);

    ipcRenderer.on(channel.window.maximize, maximizeHandler);
    ipcRenderer.on(channel.window.unmaximize, unmaximizeHandler);

    return () => {
      ipcRenderer.removeListener(channel.window.maximize, maximizeHandler);
      ipcRenderer.removeListener(channel.window.unmaximize, unmaximizeHandler);
    };
  },
  // 判断窗口是否全屏
  isFullScreen: () => ipcRenderer.invoke(channel.window.isFullScreen),
  // 监听窗口全屏状态变化
  onWindowFullScreenChange: cb => {
    const enterFullScreenHandler = () => cb(true);
    const leaveFullScreenHandler = () => cb(false);

    ipcRenderer.on(channel.window.enterFullScreen, enterFullScreenHandler);
    ipcRenderer.on(channel.window.leaveFullScreen, leaveFullScreenHandler);

    return () => {
      ipcRenderer.removeListener(channel.window.enterFullScreen, enterFullScreenHandler);
      ipcRenderer.removeListener(channel.window.leaveFullScreen, leaveFullScreenHandler);
    };
  },
  // 获取下载任务列表
  getMediaDownloadTaskList: () => ipcRenderer.invoke(channel.download.getList),
  // 添加文件下载任务
  addMediaDownloadTask: media => ipcRenderer.invoke(channel.download.add, media),
  /** 添加下载任务列表 */
  addMediaDownloadTaskList: mediaList => ipcRenderer.invoke(channel.download.addList, mediaList),
  // 暂停文件下载任务
  pauseMediaDownloadTask: id => ipcRenderer.invoke(channel.download.pause, id),
  // 恢复文件下载任务
  resumeMediaDownloadTask: id => ipcRenderer.invoke(channel.download.resume, id),
  // 重试文件下载任务
  retryMediaDownloadTask: id => ipcRenderer.invoke(channel.download.retry, id),
  // 取消文件下载任务
  cancelMediaDownloadTask: id => ipcRenderer.invoke(channel.download.cancel, id),
  // 监听文件下载任务状态变化
  syncMediaDownloadTaskList: cb => {
    const handler = (_, payload: MediaDownloadBroadcastPayload) => cb(payload);
    ipcRenderer.on(channel.download.sync, handler);
    return () => ipcRenderer.removeListener(channel.download.sync, handler);
  },
  // 清除文件下载任务列表
  clearMediaDownloadTaskList: () => ipcRenderer.invoke(channel.download.clear),
  // 切换开发者工具
  toggleDevTools: () => ipcRenderer.send(channel.window.toggleDevTools),
  // 【调试】私人FM 日志：reset=true 开新一轮（新文件），song=刚切走的一首、seq=它在队列里的序号（追加一行）
  heartbeatDebugLog: payload => ipcRenderer.invoke(channel.heartbeat.debugLog, payload),
  // 识别音频
  recognizeSong: (audioBuffer: ArrayBuffer) => ipcRenderer.invoke(channel.shazam.recognize, audioBuffer),
  // 获取桌面捕获源
  getDesktopSources: () => ipcRenderer.invoke(channel.shazam.getDesktopSources),
  // 申请麦克风权限（macOS 首次使用时触发系统授权弹窗）
  requestMicPermission: () => ipcRenderer.invoke(channel.shazam.requestMicPermission),
  // 检查 demucs + whisperx 依赖是否已安装
  checkWhisperXDeps: () => ipcRenderer.invoke(channel.lyrics.checkWhisperXDeps),
  // 自动安装 demucs + whisperx
  installWhisperXDeps: () => ipcRenderer.invoke(channel.lyrics.installWhisperXDeps),
  // 后台启动 demucs + whisperx 歌词时间轴对齐（fire-and-forget）
  startSyncLyricsWithWhisperX: params => ipcRenderer.send(channel.lyrics.syncWithWhisperXStart, params),
  // 订阅歌词同步完成事件（主进程推送）
  onSyncLyricsWithWhisperXDone: cb => {
    const handler = (
      _: Electron.IpcRendererEvent,
      result: { syncedLrc: string | null; originalLrc: string; error: string | null },
    ) => cb(result);
    ipcRenderer.on(channel.lyrics.syncWithWhisperXDone, handler);
    return () => ipcRenderer.removeListener(channel.lyrics.syncWithWhisperXDone, handler);
  },
  // 订阅歌词同步进度事件（主进程推送）
  onSyncLyricsWithWhisperXProgress: cb => {
    const handler = (
      _: Electron.IpcRendererEvent,
      progress: { stage: "download" | "demucs" | "whisperx"; pct: number },
    ) => cb(progress);
    ipcRenderer.on(channel.lyrics.syncWithWhisperXProgress, handler);
    return () => ipcRenderer.removeListener(channel.lyrics.syncWithWhisperXProgress, handler);
  },
};

contextBridge.exposeInMainWorld("electron", api);
