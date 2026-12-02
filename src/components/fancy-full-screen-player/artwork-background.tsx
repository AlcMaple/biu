import { useLayoutEffect, useRef, useSyncExternalStore } from "react";

import { useAnimate } from "framer-motion/mini";

import { artworkRoamDuration, artworkRoamStops } from "./artwork-motion";

const center = "translate3d(0px, 0px, 0px) scale(1.012)";
const firstEdge = "translate3d(var(--fancy-image-pan-x), var(--fancy-image-pan-y), 0px) scale(1)";
const lastEdge = "translate3d(calc(-1 * var(--fancy-image-pan-x)), calc(-1 * var(--fancy-image-pan-y)), 0px) scale(1)";
const motionQuery = "(prefers-reduced-motion: reduce)";
const reducedMotion = () => window.matchMedia?.(motionQuery).matches ?? false;
const subscribeMotion = (onChange: () => void) => {
  const query = window.matchMedia?.(motionQuery);
  query?.addEventListener("change", onChange);
  return () => query?.removeEventListener("change", onChange);
};

export default function ArtworkBackground({ backgroundImage, running }: { backgroundImage: string; running: boolean }) {
  const reduced = useSyncExternalStore(subscribeMotion, reducedMotion, () => false);
  const [scope, animate] = useAnimate<HTMLDivElement>();
  const controls = useRef<ReturnType<typeof animate> | null>(null);

  useLayoutEffect(() => {
    if (reduced || !scope.current?.animate) return;
    const animation = animate(
      scope.current,
      { transform: [center, firstEdge, firstEdge, lastEdge, lastEdge, center] },
      {
        autoplay: false,
        duration: artworkRoamDuration,
        ease: ["easeInOut", "linear", "easeInOut", "linear", "easeInOut"],
        times: artworkRoamStops,
        repeat: Infinity,
      },
    );
    controls.current = animation;
    return () => {
      controls.current = null;
      animation.cancel();
    };
  }, [animate, reduced, scope]);

  useLayoutEffect(() => {
    if (running) controls.current?.play();
    else controls.current?.pause();
  }, [running, reduced]);

  return <div ref={scope} className="fancy-player-background" style={{ backgroundImage }} />;
}
