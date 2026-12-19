import { isWeb } from "@/platform/detect";
import { useUser } from "@/store/user";

export const useWebGuest = () => useUser(state => isWeb && !state.user?.isLogin);
