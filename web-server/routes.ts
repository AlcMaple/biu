import {
  BILIBILI_MEDIA_PROXY_PREFIX,
  BILIBILI_UPSTREAMS,
  type BilibiliUpstream,
} from "../shared/bilibili-web-proxy.js";

export { isAllowedBilibiliMediaUrl, normalizeBilibiliMediaSource } from "../shared/bilibili-media-source.js";

export function matchBilibiliApiProxyRequest(requestUrl: string) {
  const url = new URL(requestUrl, "http://biu.local");

  for (const [upstream, endpoint] of Object.entries(BILIBILI_UPSTREAMS)) {
    if (url.pathname !== endpoint.proxyPrefix && !url.pathname.startsWith(`${endpoint.proxyPrefix}/`)) continue;

    const upstreamUrl = new URL(endpoint.origin);
    upstreamUrl.pathname = url.pathname.slice(endpoint.proxyPrefix.length) || "/";
    upstreamUrl.search = url.search;

    return {
      upstream: upstream as BilibiliUpstream,
      target: upstreamUrl,
    };
  }

  return undefined;
}

export function matchBilibiliMediaProxyToken(requestUrl: string): string | undefined {
  const url = new URL(requestUrl, "http://biu.local");
  // 只允许携带到期提示 `?e=<秒>`，其他查询参数一律拒绝
  const hasOnlyExpiry = url.search === "" || /^\?e=\d+$/.test(url.search);
  if (!hasOnlyExpiry || !url.pathname.startsWith(`${BILIBILI_MEDIA_PROXY_PREFIX}/`)) return undefined;

  const token = url.pathname.slice(BILIBILI_MEDIA_PROXY_PREFIX.length + 1);
  return /^[-_0-9A-Za-z]{32,128}$/.test(token) ? token : undefined;
}
