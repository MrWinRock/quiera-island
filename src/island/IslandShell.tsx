import { useEffect, useRef, type PointerEvent, type ReactNode } from "react";
import { animate, motion, useMotionValue, useTransform } from "motion/react";
import { containsPointer, type Box, type ShellTarget } from "./geometry";
import { bodyPath, FLARE, leftFlarePath, rightFlarePath, silhouetteWidth } from "./shell";
import { DURATIONS, slowed, SPRINGS, type Spring } from "./springs";

interface IslandShellProps {
  /** Where the shell is heading. A new target can interrupt an animation. */
  target: ShellTarget;
  /** Shape at mount, before moving toward `target`. */
  initial: ShellTarget;
  /** 1 = normal speed; 4 = four times slower (debug). */
  timeScale: number;
  reducedMotion: boolean;
  hoverBox?: Box | null;
  onPointerEnter(): void;
  onPointerLeave(): void;
  onPress(): void;
  children?: ReactNode;
}

/**
 * Resize from the current bounds without inheriting spring velocity when a
 * hover or rapid tab switch interrupts a transition. The clip follows the same values.
 */
export function IslandShell({
  target,
  initial,
  timeScale,
  reducedMotion,
  hoverBox,
  onPointerEnter,
  onPointerLeave,
  onPress,
  children,
}: IslandShellProps) {
  const width = useMotionValue(initial.width);
  const height = useMotionValue(initial.height);
  const topRadius = useMotionValue(initial.topRadius);
  const bottomRadius = useMotionValue(initial.bottomRadius);
  const flares = useMotionValue(initial.flares);
  const fill = useMotionValue(initial.fill);
  const y = useMotionValue(initial.y);

  const { width: tw, height: th, topRadius: ttr, bottomRadius: tbr, flares: tf, fill: tfill, y: ty } = target;
  useEffect(() => {
    const spring = (s: Spring) => (reducedMotion ? { duration: 0.12 } : slowed(s, timeScale));
    const tween = (seconds: number) => ({ duration: seconds * timeScale, ease: "easeOut" as const });
    const resize = {
      type: "tween" as const,
      duration: reducedMotion ? 0.12 : DURATIONS.resize * timeScale,
      ease: [0.22, 1, 0.36, 1] as const,
    };
    animate(width, tw, resize);
    animate(height, th, resize);
    animate(topRadius, ttr, resize);
    animate(bottomRadius, tbr, resize);
    animate(y, ty, spring(SPRINGS.y));
    animate(flares, tf, tween(DURATIONS.flares));
    animate(fill, tfill, tween(DURATIONS.fill));
  }, [tw, th, ttr, tbr, tf, tfill, ty, timeScale, reducedMotion, width, height, topRadius, bottomRadius, flares, fill, y]);

  // A shrinking shell can receive enter before the pointer reaches the compact notch.
  const pendingEnter = useRef(false);
  function tryEnter(event: PointerEvent) {
    const { clientX: x, clientY: y } = event;
    pendingEnter.current = hoverBox !== undefined && !containsPointer(hoverBox, x, y);
    if (!pendingEnter.current) onPointerEnter();
  }

  const total = useTransform(width, silhouetteWidth);
  const body = useTransform([width, height, topRadius, bottomRadius], ([w, h, t, b]: number[]) =>
    bodyPath({ width: w, height: h, topRadius: t, bottomRadius: b }),
  );
  const rightFlare = useTransform(width, rightFlarePath);

  return (
    <motion.div
      className="island"
      style={{ width: total, height, y }}
      onPointerEnter={tryEnter}
      onPointerMove={(event) => {
        if (pendingEnter.current) tryEnter(event);
      }}
      onPointerLeave={onPointerLeave}
      onClick={onPress}
    >
      <svg className="island-svg" aria-hidden="true">
        <motion.g style={{ opacity: fill }}>
          <motion.path d={body} />
          <motion.path d={leftFlarePath()} style={{ opacity: flares }} />
          <motion.path d={rightFlare} style={{ opacity: flares }} />
        </motion.g>
      </svg>
      <motion.div
        className="island-clip"
        style={{
          left: FLARE,
          width,
          height,
          borderTopLeftRadius: topRadius,
          borderTopRightRadius: topRadius,
          borderBottomLeftRadius: bottomRadius,
          borderBottomRightRadius: bottomRadius,
        }}
      >
        {children}
      </motion.div>
    </motion.div>
  );
}
