import { beforeEach, expect, test, vi } from "vitest";

import { createTestUser } from "@/common/constants/test-account";
import { createPlaybackRequests } from "@/common/utils/playback-requests";
import { useUser } from "@/store/user";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(settle => {
    resolve = settle;
  });
  return { promise, resolve };
}

beforeEach(() => useUser.getState().clear());

test("切走时撤销前台等待，保留同一首的预取", async () => {
  const share = createPlaybackRequests<string>();
  const upstream = deferred<string>();
  const load = vi.fn<(signal: AbortSignal) => Promise<string>>(() => upstream.promise);
  const prefetch = share("B", new AbortController().signal, load);
  const selection = new AbortController();
  const foreground = share("B", selection.signal, load);
  const canceled = expect(foreground).rejects.toMatchObject({ name: "AbortError" });
  selection.abort();
  await canceled;

  expect(load).toHaveBeenCalledTimes(1);
  expect(load.mock.calls[0][0].aborted).toBe(false);
  upstream.resolve("B");
  await expect(prefetch).resolves.toBe("B");
});

test("最后一个等待者取消后，迟到的旧响应不影响新的同曲请求", async () => {
  const share = createPlaybackRequests<string>();
  const old = deferred<string>();
  const fresh = deferred<string>();
  const load = vi.fn<(signal: AbortSignal) => Promise<string>>(() => fresh.promise).mockReturnValueOnce(old.promise);
  const controller = new AbortController();
  const canceled = expect(share("B", controller.signal, load)).rejects.toMatchObject({ name: "AbortError" });
  controller.abort();
  expect(load.mock.calls[0][0].aborted).toBe(true);

  const next = share("B", new AbortController().signal, load);
  old.resolve("obsolete");
  await old.promise;
  await canceled;
  const joined = share("B", new AbortController().signal, load);
  fresh.resolve("fresh");
  await expect(Promise.all([next, joined])).resolves.toEqual(["fresh", "fresh"]);
  expect(load).toHaveBeenCalledTimes(2);
});

test("同一账号换会话后，同一首也需要新的请求", async () => {
  const share = createPlaybackRequests<string>();
  const old = deferred<string>();
  const fresh = deferred<string>();
  const load = vi.fn<(signal: AbortSignal) => Promise<string>>(() => fresh.promise).mockReturnValueOnce(old.promise);
  useUser.setState({ user: createTestUser() });
  const canceled = expect(share("B", new AbortController().signal, load)).rejects.toMatchObject({ name: "AbortError" });

  await useUser.getState().updateUser({ sessionChanged: true });
  await canceled;
  expect(load.mock.calls[0][0].aborted).toBe(true);
  const next = share("B", new AbortController().signal, load);
  old.resolve("obsolete");
  fresh.resolve("fresh");
  await expect(next).resolves.toBe("fresh");
  expect(load).toHaveBeenCalledTimes(2);
});
