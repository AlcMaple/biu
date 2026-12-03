type MediaRequest = {
  id: number;
  url: string;
  resourceType: string;
  webContentsId?: number;
};

const MAX_RECORDS = 96;
const MAX_AGE_MS = 30_000;
const records = new Map<
  number,
  {
    url: string;
    webContentsId: number;
    updatedAt: number;
    status: PlaybackMediaStatus;
  }
>();

export function rememberMediaRequest({ id, url, resourceType, webContentsId }: MediaRequest) {
  if (resourceType !== "media" || webContentsId === undefined || url.length > 8192 || records.has(id)) return;
  records.set(id, { url, webContentsId, updatedAt: Date.now(), status: {} });
  if (records.size > MAX_RECORDS) {
    const oldest = records.keys().next().value;
    if (oldest !== undefined) records.delete(oldest);
  }
}

export function rememberMediaStatus(id: number, status: PlaybackMediaStatus) {
  const record = records.get(id);
  if (!record) return;
  record.updatedAt = Date.now();
  Object.assign(record.status, status);
}

export function getPlaybackMediaStatus(webContentsId: number, url: unknown): PlaybackMediaStatus | undefined {
  if (typeof url !== "string" || url.length > 8192) return undefined;
  const recent = Array.from(records.values()).reverse();
  const record = recent.find(entry => entry.webContentsId === webContentsId && entry.url === url);
  if (!record || Date.now() - record.updatedAt > MAX_AGE_MS) return undefined;
  return record.status;
}
