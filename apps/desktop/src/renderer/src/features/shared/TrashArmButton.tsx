// "Move to Trash" for one snap, on the float-over toast, the edge-tab
// peek and the tray popover. Two clicks and no dialog: the first arms it
// (red, "Trash?", a bar running down), the second moves the snap to the
// Library's Trash. Leaving the button, or waiting TRASH_ARM_MS, disarms
// it. A dialog would take keyboard focus from the app the user is in,
// which the toast and the dock never do. The snap is recoverable from
// the Library's Trash; nothing here purges.

import { useEffect, useRef, useState } from "react";
import { PsIcon } from "./PsIcon";

/** How long the first click keeps the button armed. */
export const TRASH_ARM_MS = 3000;

export type ArmedAction = {
  readonly armed: boolean;
  /** A click: arms, or, when armed, confirms. */
  readonly press: () => void;
  readonly disarm: () => void;
};

/** Arm-then-confirm for an action that must not run on a stray click. */
export function useArmedAction(onConfirm: () => void, armMs = TRASH_ARM_MS): ArmedAction {
  const [armed, setArmed] = useState(false);
  const confirmRef = useRef(onConfirm);
  confirmRef.current = onConfirm;
  useEffect(() => {
    if (!armed) return undefined;
    const timer = setTimeout(() => setArmed(false), armMs);
    return () => clearTimeout(timer);
  }, [armed, armMs]);
  return {
    armed,
    press: () => {
      if (!armed) {
        setArmed(true);
        return;
      }
      setArmed(false);
      confirmRef.current();
    },
    disarm: () => setArmed(false)
  };
}

export type TrashArmButtonProps = {
  readonly onConfirm: () => void;
  /** The surface's own button class; the armed look comes from
   *  `.ps-trash-arm.is-armed`. */
  readonly className: string;
  readonly iconSize?: number;
  /** Reported so a surface can hold what an armed button needs held
   *  (the toast's countdown). */
  readonly onArmedChange?: (armed: boolean) => void;
  readonly testId?: string;
};

export function TrashArmButton({
  onConfirm,
  className,
  iconSize = 12,
  onArmedChange,
  testId
}: TrashArmButtonProps): React.ReactElement {
  const action = useArmedAction(onConfirm);
  const reportRef = useRef(onArmedChange);
  reportRef.current = onArmedChange;
  useEffect(() => {
    reportRef.current?.(action.armed);
  }, [action.armed]);
  return (
    <button
      type="button"
      className={`${className} ps-trash-arm${action.armed ? " is-armed" : ""}`}
      data-tip={action.armed ? "Click again to move to Trash" : "Move to Trash"}
      aria-label={action.armed ? "Confirm: move to Trash" : "Move to Trash"}
      data-testid={testId}
      onClick={(event) => {
        // A preview or card under the button opens the snap on click.
        event.stopPropagation();
        action.press();
      }}
      onMouseLeave={action.disarm}
      onBlur={action.disarm}
    >
      <PsIcon name="trash" size={iconSize} line={1.4} />
      {action.armed ? (
        <>
          <span className="ps-trash-arm__label">Trash?</span>
          <span
            className="ps-trash-arm__bar"
            style={{ animationDuration: `${TRASH_ARM_MS}ms` }}
            aria-hidden="true"
          />
        </>
      ) : null}
    </button>
  );
}
