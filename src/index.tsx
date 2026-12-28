import { createRoot } from "react-dom/client";
import { HashRouter } from "react-router";

import { App } from "./app";
import { installIosKeyboardFocus } from "./common/utils/ios-keyboard-focus";
import { isWeb } from "./platform/detect";
import { readInvite } from "./platform/mac-helper";

async function bootstrap() {
  const invite = isWeb && readInvite();
  if (invite) {
    const { MacPairing } = await import("./components/shazam-modal/mac-pairing");
    createRoot(document.getElementById("root") as Element).render(<MacPairing invite={invite} />);
    return;
  }

  let captureRecoverableError: ((error: unknown, componentStack?: string) => void) | undefined;
  if (__BIU_SENTRY_ENABLED__) {
    try {
      const monitoring = await import("./monitoring");
      if (monitoring.initBrowserMonitoring()) captureRecoverableError = monitoring.captureRecoverableReactError;
    } catch (error) {
      console.error("[monitoring] browser initialization failed", error);
    }
  }

  if (isWeb) document.documentElement.dataset.platform = "web";
  else document.documentElement.dataset.hoverEffects = "enabled";

  installIosKeyboardFocus();
  if (process.env.BIU_SANDBOX === "true") void import("./common/sandbox-veil").then(m => m.resumeSandboxVeil());

  createRoot(document.getElementById("root") as Element, {
    onRecoverableError: captureRecoverableError
      ? (error, info) => captureRecoverableError?.(error, info.componentStack ?? undefined)
      : undefined,
  }).render(
    <HashRouter>
      <App />
    </HashRouter>,
  );
}

void bootstrap();
