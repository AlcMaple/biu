import { useRef, useEffect, useState } from "react";

import { RiCheckLine, RiMacbookLine } from "@remixicon/react";

import { connectHelper, helperMessage } from "@/platform/mac-helper";

export function MacPairing({ invite }: { invite: string }) {
  const [code, setCode] = useState("");
  const [error, setError] = useState("");
  const [paired, setPaired] = useState(false);
  const [busy, setBusy] = useState(false);
  const pending = useRef<AbortController | null>(null);
  useEffect(() => {
    const cancel = () => pending.current?.abort();
    window.addEventListener("pagehide", cancel);
    return () => {
      cancel();
      window.removeEventListener("pagehide", cancel);
    };
  }, []);
  const link = async () => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setBusy(true);
    try {
      await connectHelper(invite, setCode, controller.signal);
      if (!controller.signal.aborted) setPaired(true);
    } catch (err) {
      if (!controller.signal.aborted) setError(helperMessage(err));
    } finally {
      pending.current = null;
      setBusy(false);
    }
  };

  return (
    <main className="flex min-h-full items-center justify-center bg-[#0b110e] p-5 text-[#ececf8]">
      <section className="w-full max-w-md rounded-3xl border border-[#264735] bg-[#14191b] p-8">
        <div className="mb-6 flex items-center gap-2 font-semibold text-[#40d88b]">
          {paired ? <RiCheckLine size={26} /> : <RiMacbookLine size={24} />} Biu Mac 识曲助手
        </div>
        <h1 className="text-xl font-bold">
          {paired ? "已连接，可以开始识曲了" : error ? "未完成连接" : busy ? "请在 Mac 上核对配对码" : "连接这台 Mac？"}
        </h1>
        <p role="status" className="mt-3 text-sm leading-6 text-[#bec8c3]">
          {paired
            ? "打开听歌识曲，点击「系统音频」，不必再选共享屏幕。"
            : error ||
              (busy
                ? "配对码相同再点「连接」。如未显示，请允许浏览器访问本机。"
                : "连接后，点击「系统音频」即可识曲。首次使用需要授权。声音留在 Mac，网页只接收指纹和识曲状态。")}
        </p>
        {busy && code && (
          <div className="mt-5 rounded-xl bg-black/30 py-3 text-center font-mono text-3xl tracking-[.2em]">{code}</div>
        )}
        <div className="mt-7 flex items-center gap-5 text-sm">
          {!paired && !error && (
            <button
              type="button"
              className="rounded-xl bg-[#27d476] px-5 py-3 font-bold text-[#0b110e]"
              disabled={busy}
              onClick={e => {
                if (e.isTrusted) void link();
              }}
            >
              {busy ? "等待确认…" : "连接助手"}
            </button>
          )}
          <a className="underline underline-offset-4" href="/" onClick={() => pending.current?.abort()}>
            {paired ? "打开 Biu 网页版" : error ? "返回 Biu" : "取消"}
          </a>
        </div>
      </section>
    </main>
  );
}
