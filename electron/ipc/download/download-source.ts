import got, { HTTPError, RequestError, type Response } from "got";
import { once } from "node:events";

import { UserAgent } from "../../network/user-agent";

export class DownloadSourceError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
  }
}

export function describeDownloadRequestError(error: unknown) {
  if (error instanceof HTTPError) {
    const status = error.response.statusCode;
    if (status === 412 || status === 429) {
      return new DownloadSourceError(`下载请求受到限制，请稍后重试（HTTP ${status}）`, status);
    }
    if (status >= 500) {
      return new DownloadSourceError(`下载服务暂时不可用，请稍后重试（HTTP ${status}）`, status);
    }
    return new DownloadSourceError(`HTTP ${status}`, status);
  }
  if (error instanceof RequestError) {
    return new DownloadSourceError(`连接失败（${error.code ?? error.name}）`);
  }
  return error;
}

export function stopsDownloadSourceFallback(error: DownloadSourceError) {
  const status = error.status ?? 0;
  return status === 412 || status === 429 || status >= 500;
}

export async function openDownloadRange(
  url: string,
  start: number,
  end: number,
  signal?: AbortSignal,
  expectedSize?: number,
) {
  const stream = got.stream(url, {
    headers: {
      Origin: "https://www.bilibili.com",
      Referer: "https://www.bilibili.com",
      "User-Agent": UserAgent,
      "Accept-Encoding": "identity",
      Range: `bytes=${start}-${end}`,
    },
    timeout: { response: 10_000, socket: 15_000 },
    retry: { limit: 0 },
    followRedirect: false,
    decompress: false,
    signal,
  });

  try {
    const [response] = (await once(stream, "response")) as [Response];
    if (response.statusCode === 200 && start === 0) {
      const length = Number(response.headers["content-length"]);
      const contentType = response.headers["content-type"] ?? "";
      const isMedia = /^(?:audio\/|video\/|application\/octet-stream(?:;|$))/i.test(contentType);
      if (
        isMedia &&
        Number.isSafeInteger(length) &&
        length > 0 &&
        (expectedSize === undefined || (length === expectedSize && end + 1 === length))
      ) {
        return { stream, size: length, ranged: false };
      }
    }
    const range = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.headers["content-range"] ?? "");
    const size = Number(range?.[3]);
    if (
      response.statusCode !== 206 ||
      Number(range?.[1]) !== start ||
      Number(range?.[2]) !== end ||
      !Number.isSafeInteger(size) ||
      size <= end
    ) {
      throw new DownloadSourceError("分段响应无效");
    }
    return { stream, size, ranged: true };
  } catch (error) {
    stream.destroy();
    throw describeDownloadRequestError(error);
  }
}

export async function probeDownloadSource(url: string, signal?: AbortSignal) {
  const source = await openDownloadRange(url, 0, 0, signal);
  const { stream, ranged, size } = source;
  try {
    const first = await stream[Symbol.asyncIterator]().next();
    if (first.done || (ranged && Buffer.byteLength(first.value) !== 1)) {
      throw new DownloadSourceError("首字节响应无效");
    }
    return { size, ranged };
  } catch (error) {
    throw describeDownloadRequestError(error);
  } finally {
    stream.destroy();
  }
}
