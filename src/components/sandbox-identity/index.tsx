import { useEffect, useState, type Key } from "react";
import { useLocation, useNavigate } from "react-router";

import {
  addToast,
  Button,
  Dropdown,
  DropdownItem,
  DropdownMenu,
  DropdownSection,
  DropdownTrigger,
} from "@heroui/react";
import { RiFlaskLine, RiFolderMusicLine, RiMusic2Line, RiRestartLine } from "@remixicon/react";

import { raiseSandboxVeil } from "@/common/sandbox-veil";
import { clearSandboxBrowserData } from "@/platform/web";
import { createWebQrCode, logoutWebAuthSession, pollWebQrCode } from "@/service/web-auth";
import { invalidateSandboxPrefetch } from "@/store/play-list";
import { useUser } from "@/store/user";
import {
  SANDBOX_CONTROL_ROOT,
  SANDBOX_IDENTITIES,
  type SandboxFault,
  type SandboxIdentityId,
  type SandboxMusicStatus,
  type SandboxUpstreamState,
} from "@shared/sandbox";

import { reviewFolderId } from "../../../biu-align-server/src/lib/review-catalog";

const CLEAR_KEY = "clear";
const RESET_FAULTS_KEY = "faults:none";

// 每一项对应一类真实出过的失败，见 AGENTS.md「网络请求」
const FAULT_PRESETS: { key: string; label: string; fault: SandboxFault }[] = [
  { key: "fault:fav-reset", label: "收藏夹接口断开", fault: { match: "/x/v3/fav/", kind: "reset" } },
  { key: "fault:playurl-412", label: "播放地址被风控（412）", fault: { match: "playurl", kind: "412" } },
  { key: "fault:search-429", label: "搜索被限流（429）", fault: { match: "/x/web-interface/wbi/search", kind: "429" } },
  { key: "fault:view-500", label: "视频详情 5xx", fault: { match: "/x/web-interface/view", kind: "500" } },
  { key: "fault:nav-timeout", label: "用户信息超时", fault: { match: "/x/web-interface/nav", kind: "timeout" } },
];

async function control<T>(name: "approve" | "state" | "music", body?: unknown): Promise<T> {
  const response = await fetch(`${SANDBOX_CONTROL_ROOT}/${name}`, {
    method: body === undefined ? "GET" : "POST",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await response.json()) as T & { message?: string };
  if (!response.ok) throw new Error(data.message || `沙盒控制面返回 HTTP ${response.status}`);
  return data;
}

// 走和登录弹窗同一套 BFF 接口：退出 → 生成二维码 → 让假 B 站「扫码确认」→ 轮询拿到会话
async function loginAs(id: SandboxIdentityId) {
  await logoutWebAuthSession();
  if (id === "guest") return;
  const qr = await createWebQrCode();
  if (qr.code !== 0 || !qr.data) throw new Error(qr.message || "二维码生成失败");
  const authCode = new URL(qr.data.url).searchParams.get("auth_code");
  await control("approve", { authCode, account: id });
  const poll = await pollWebQrCode(qr.data.loginId);
  if (poll.code !== 0) throw new Error(poll.message || `扫码登录失败（${poll.code}）`);
}

// 只在 `pnpm sandbox` 里出现。换身份后刷新页面，和真实「换账号」一样所有数据按新会话重新取
const SandboxIdentitySwitcher = () => {
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const mid = useUser(s => s.user?.mid);
  const current = SANDBOX_IDENTITIES.find(i => (i.mid ? Number(i.mid) === mid : !mid)) ?? SANDBOX_IDENTITIES[0];
  const [music, setMusic] = useState<SandboxMusicStatus>();
  const [importing, setImporting] = useState(false);
  const [upstream, setUpstream] = useState<SandboxUpstreamState>();

  useEffect(() => {
    control<SandboxUpstreamState>("state").then(setUpstream, error =>
      addToast({ title: "读取假 B 站状态失败", description: String(error), color: "danger" }),
    );
  }, []);

  const refreshMusic = () => {
    control<SandboxMusicStatus>("music").then(setMusic, error =>
      addToast({ title: "读取沙盒音乐库失败", description: String(error), color: "danger" }),
    );
  };

  const updateUpstream = async (next: Partial<SandboxUpstreamState>) => {
    setUpstream(await control<SandboxUpstreamState>("state", next));
  };

  const onAction = async (key: Key) => {
    const name = String(key);
    try {
      if (name === "pick-music" || name === "pick-folder" || name === "builtin") {
        if (importing) return;
        setImporting(true);
        try {
          const status = await control<SandboxMusicStatus>("music", { action: name });
          setMusic(status);
          if (status.cancelled) return;
          invalidateSandboxPrefetch();
          addToast({
            title: name === "builtin" ? "已恢复内置音乐" : `已保存 ${status.count} 首自选音乐`,
            color: "success",
          });
        } finally {
          setImporting(false);
        }
        return;
      }
      if (name === "review") {
        const path = "/local-collection/" + reviewFolderId;
        if (mid) {
          navigate(path);
          return;
        }
        await loginAs("userA");
        raiseSandboxVeil();
        window.location.replace("#" + path);
        window.location.reload();
        return;
      }
      if (name === RESET_FAULTS_KEY) return await updateUpstream({ faults: [], pcdn: false, zeroPlay: false });
      if (name === "toggle:pcdn") return await updateUpstream({ pcdn: !upstream?.pcdn });
      if (name === "toggle:zeroPlay") return await updateUpstream({ zeroPlay: !upstream?.zeroPlay });
      const preset = FAULT_PRESETS.find(p => p.key === name);
      if (preset) {
        const faults = upstream?.faults ?? [];
        const active = faults.some(f => f.match === preset.fault.match);
        return await updateUpstream({
          faults: active ? faults.filter(f => f.match !== preset.fault.match) : [...faults, preset.fault],
        });
      }

      if (name === CLEAR_KEY) await clearSandboxBrowserData();
      else await loginAs(name as SandboxIdentityId);
      raiseSandboxVeil();
      window.location.reload();
    } catch (error) {
      addToast({
        title: "沙盒操作失败",
        description: error instanceof Error ? error.message : String(error),
        color: "danger",
      });
    }
  };

  const activeKeys = new Set<string>([current.id]);
  if (upstream?.pcdn) activeKeys.add("toggle:pcdn");
  if (upstream?.zeroPlay) activeKeys.add("toggle:zeroPlay");
  for (const preset of FAULT_PRESETS) {
    if (upstream?.faults.some(f => f.match === preset.fault.match)) activeKeys.add(preset.key);
  }
  const faultCount = (upstream?.faults.length ?? 0) + (upstream?.pcdn ? 1 : 0) + (upstream?.zeroPlay ? 1 : 0);

  const musicLabel = importing
    ? "正在选择或导入…"
    : !music
      ? "读取中…"
      : music.source === "synthetic"
        ? "合成测试音"
        : `${music.source === "builtin" ? "内置音乐" : "自选音乐"} · ${music.count} 首`;

  return (
    <div className="flex flex-none justify-center pb-2">
      <div className="flex flex-wrap justify-center gap-1">
        {(!mid || pathname !== "/local-collection/" + reviewFolderId) && (
          <Button size="sm" variant="flat" onPress={() => void onAction("review")}>
            失效歌曲演示
          </Button>
        )}
        <Dropdown
          placement="bottom"
          onOpenChange={open => {
            if (open) refreshMusic();
          }}
        >
          <DropdownTrigger>
            <Button size="sm" variant="flat" color="warning" startContent={<RiFlaskLine size={16} />}>
              沙盒 · {current.label}
              {importing && " · 导入中…"}
              {faultCount > 0 ? ` · ${faultCount} 个故障` : ""}
            </Button>
          </DropdownTrigger>
          <DropdownMenu
            className="max-h-[70dvh] overflow-y-auto"
            aria-label="沙盒菜单"
            selectionMode="multiple"
            selectedKeys={activeKeys}
            closeOnSelect
            onAction={key => void onAction(key)}
          >
            <DropdownSection title={`沙盒音乐库 · ${musicLabel}`} showDivider>
              <DropdownItem key="pick-music" isDisabled={importing} startContent={<RiMusic2Line size={16} />}>
                选择歌曲
              </DropdownItem>
              <DropdownItem key="pick-folder" isDisabled={importing} startContent={<RiFolderMusicLine size={16} />}>
                选择文件夹
              </DropdownItem>
              <DropdownItem key="builtin" isDisabled={importing} startContent={<RiRestartLine size={16} />}>
                恢复内置音乐
              </DropdownItem>
            </DropdownSection>
            <DropdownSection title="切换身份（走真实扫码登录）" showDivider>
              {SANDBOX_IDENTITIES.map(identity => (
                <DropdownItem key={identity.id} description={identity.mid ? `mid ${identity.mid}` : undefined}>
                  {identity.label}
                </DropdownItem>
              ))}
            </DropdownSection>
            <DropdownSection title="假 B 站故障（所有窗口生效）" showDivider>
              {[
                ...FAULT_PRESETS.map(preset => <DropdownItem key={preset.key}>{preset.label}</DropdownItem>),
                <DropdownItem key="toggle:pcdn">播放主地址给 PCDN</DropdownItem>,
                <DropdownItem key="toggle:zeroPlay">收藏夹播放量返回 0</DropdownItem>,
                <DropdownItem key={RESET_FAULTS_KEY}>清除所有故障</DropdownItem>,
              ]}
            </DropdownSection>
            <DropdownSection>
              <DropdownItem key={CLEAR_KEY} description="设置、歌单、播放列表；服务端数据用 pnpm sandbox --reset">
                清空本页数据
              </DropdownItem>
            </DropdownSection>
          </DropdownMenu>
        </Dropdown>
      </div>
    </div>
  );
};

export default SandboxIdentitySwitcher;
