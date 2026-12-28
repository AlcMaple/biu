import { isAppleMobileWebKit, isElectron } from "./detect";

export const helperSite = "https://music.alcmaple.cn";
export const helperDownload = "https://biu.alcmaple.cn/biu/#mac-helper";
export type Pair = { privateKey: CryptoKey; server: CryptoKey };
export type HelperState = { pair?: Pair; notice: boolean };

export function canUseHelper() {
  return (
    !isElectron &&
    window.isSecureContext &&
    location.origin === helperSite &&
    window.top === window &&
    /Macintosh/.test(navigator.userAgent) &&
    !isAppleMobileWebKit() &&
    /Chrome\//.test(navigator.userAgent) &&
    !/Edg\/|OPR\//.test(navigator.userAgent) &&
    !!window.crypto?.subtle
  );
}

// 仅属于这台电脑的浏览器配置，私钥不能经过 JSON、账户备份或云同步。
async function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("biu-mac-audio", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("device");
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
    request.onblocked = () => reject(new Error("浏览器存储正在使用中。"));
  });
}

async function transaction<T>(start: (store: IDBObjectStore, finish: (value: T) => void) => void): Promise<T> {
  const db = await database();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction("device", "readwrite");
      let result: T;
      tx.oncomplete = () => resolve(result);
      tx.onabort = () => reject(tx.error ?? new Error("浏览器未保存助手设置。"));
      start(tx.objectStore("device"), value => {
        result = value;
      });
    });
  } finally {
    db.close();
  }
}

let noticeUnavailable = false;

async function supportedVersion() {
  const ua = navigator as Navigator & {
    userAgentData?: { getHighEntropyValues(hints: string[]): Promise<{ platformVersion?: string }> };
  };
  if (!ua.userAgentData) return true;
  try {
    const { platformVersion } = await ua.userAgentData.getHighEntropyValues(["platformVersion"]);
    if (!platformVersion) return true;
    const [major, minor = 0] = platformVersion.split(".").map(Number);
    return major > 14 || (major === 14 && minor >= 2);
  } catch {
    return false;
  }
}

export async function openHelperState(): Promise<HelperState> {
  if (!canUseHelper()) return { notice: false };
  const offer = !noticeUnavailable && (await supportedVersion());
  try {
    // 同时打开两个标签时也只由一个弹窗领到推荐。忽略推荐跟点关闭一样有效。
    return await transaction<HelperState>((store, finish) => {
      const pair = store.get("pair");
      const seen = store.get("offered");
      seen.onsuccess = () => {
        const notice = offer && !pair.result && !seen.result;
        if (notice) store.put(true, "offered");
        finish({ pair: pair.result, notice });
      };
    });
  } catch (err) {
    noticeUnavailable = true;
    console.warn("[mac-helper] 本机设置读取失败，保留浏览器共享", (err as Error).name);
    return { notice: false };
  }
}

export async function saveHelperPair(pair?: Pair) {
  await transaction<void>((store, finish) => {
    if (pair) store.put(pair, "pair");
    else store.delete("pair");
    store.put(true, "offered");
    finish();
  });
  if (typeof BroadcastChannel !== "undefined") {
    const channel = new BroadcastChannel("biu-mac-helper");
    channel.postMessage("updated");
    channel.close();
  }
}
