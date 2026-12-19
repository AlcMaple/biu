import React, { useCallback, useState } from "react";

import { Divider, Modal, ModalBody, ModalContent, ModalHeader, Tab, Tabs, addToast } from "@heroui/react";
import moment from "moment";

import { useIsMobileLayout } from "@/common/hooks/use-responsive";
import { isWeb } from "@/platform";
import { useFavoritesStore } from "@/store/favorite";
import { useToken } from "@/store/token";
import { useUser } from "@/store/user";

import CodeLogin from "./code-login";
import PasswordLogin from "./password-login";
import QrcodeLogin from "./qrcode-login";

interface Props {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
}

const Login = ({ isOpen, onOpenChange }: Props) => {
  const updateUser = useUser(state => state.updateUser);
  const updateToken = useToken(state => state.updateToken);
  const updateCreatedFavorites = useFavoritesStore(state => state.updateCreatedFavorites);
  const updateCollectedFavorites = useFavoritesStore(state => state.updateCollectedFavorites);

  const isMobileLayout = useIsMobileLayout();
  const [webLoginMethod, setWebLoginMethod] = useState<"qrcode" | "sms">("qrcode");

  const onClose = () => onOpenChange(false);

  const updateUserData = useCallback(
    async (refreshToken?: string) => {
      try {
        if (refreshToken) {
          updateToken({
            tokenData: { refresh_token: refreshToken },
            nextCheckRefreshTime: moment().add(2, "days").unix(),
          });
        }

        await updateUser({ sessionChanged: true });

        const user = useUser.getState().user;

        if (!user?.isLogin || !user.mid) return false;
        await Promise.allSettled([updateCreatedFavorites(user.mid), updateCollectedFavorites(user.mid)]);
        return true;
      } catch {
        addToast({ title: "更新用户信息失败", color: "danger" });
        return false;
      }
    },
    [updateCollectedFavorites, updateCreatedFavorites, updateToken, updateUser],
  );

  if (isMobileLayout) {
    return (
      <Modal
        size="sm"
        placement="center"
        isOpen={isOpen}
        isDismissable={false}
        onOpenChange={onOpenChange}
        classNames={{ base: "mx-4" }}
      >
        <ModalContent>
          <ModalHeader className="justify-center pb-2 text-lg">登录</ModalHeader>
          <ModalBody className="px-4 pt-0 pb-6">
            <Tabs
              aria-label="登录方式"
              classNames={{ cursor: "rounded-medium", tabContent: "text-medium font-medium" }}
              fullWidth
              size="md"
              variant="underlined"
            >
              <Tab key="code" title="短信登录">
                <CodeLogin onClose={onClose} updateUserData={updateUserData} />
              </Tab>
              <Tab key="password" title="密码登录">
                <PasswordLogin onClose={onClose} updateUserData={updateUserData} />
              </Tab>
            </Tabs>
          </ModalBody>
        </ModalContent>
      </Modal>
    );
  }

  if (isWeb) {
    return (
      <Modal size="sm" radius="md" isOpen={isOpen} isDismissable={false} onOpenChange={onOpenChange}>
        <ModalContent>
          <ModalHeader className="justify-center pb-0 text-lg">登录</ModalHeader>
          <ModalBody className="pt-0 pb-6">
            <Tabs
              aria-label="登录方式"
              classNames={{ cursor: "rounded-medium", tabContent: "text-medium font-medium" }}
              fullWidth
              selectedKey={webLoginMethod}
              size="md"
              variant="underlined"
              onSelectionChange={key => setWebLoginMethod(key === "sms" ? "sms" : "qrcode")}
            >
              <Tab key="qrcode" title="扫码登录">
                {webLoginMethod === "qrcode" && <QrcodeLogin onClose={onClose} updateUserData={updateUserData} />}
              </Tab>
              <Tab key="sms" title="手机号验证码登录">
                {webLoginMethod === "sms" && <CodeLogin onClose={onClose} updateUserData={updateUserData} />}
              </Tab>
            </Tabs>
          </ModalBody>
        </ModalContent>
      </Modal>
    );
  }

  return (
    <Modal size="2xl" radius="md" isOpen={isOpen} isDismissable={false} onOpenChange={onOpenChange}>
      <ModalContent>
        <ModalBody className="flex-row items-center justify-center gap-8 py-8">
          <QrcodeLogin onClose={onClose} updateUserData={updateUserData} />
          <Divider className="h-42" orientation="vertical" />
          <div className="w-[320px]">
            <Tabs
              aria-label="登录方式"
              classNames={{ cursor: "rounded-medium", tabContent: "text-lg font-medium mb-4" }}
              fullWidth
              size="lg"
              variant="underlined"
            >
              <Tab key="code" title="短信登录">
                <CodeLogin onClose={onClose} updateUserData={updateUserData} />
              </Tab>
              <Tab key="password" title="密码登录">
                <PasswordLogin onClose={onClose} updateUserData={updateUserData} />
              </Tab>
            </Tabs>
          </div>
        </ModalBody>
      </ModalContent>
    </Modal>
  );
};

export default Login;
