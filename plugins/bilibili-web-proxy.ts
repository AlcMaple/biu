import type { RequestHandler } from "@rsbuild/core";

import { createWebApplicationHandler, type WebApplicationHandlerOptions } from "../web-server/application";
import { openPlaybackMemory } from "../web-server/playback-memory-db";

export function createBilibiliWebMiddleware(options: WebApplicationHandlerOptions = {}): RequestHandler {
  const handler = createWebApplicationHandler({
    ...options,
    playbackMemory: options.playbackMemory ?? openPlaybackMemory(":memory:"),
  });

  return (request, response, next) => {
    void handler(request, response, next).catch(next);
  };
}
