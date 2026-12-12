import { useEffect, useState } from "react";
import { EVENT_CHANNELS, type DraftCart, type DraftCartSnapshot } from "@pwrsnap/shared";
import { dispatch, subscribe } from "./pwrsnap";

// Note: the broadcast PRODUCER (cart-handlers.ts) uses `EventPayloads`
// in `@pwrsnap/shared/src/ipc.ts` to type-check the payload at send
// time. The consumer side (this hook) STILL shape-checks at runtime
// because `subscribe()` hands callbacks `unknown` by design — the
// preload bridge can't enforce types across the IPC boundary. Same
// pattern as `useSizzleProjects`.

const EMPTY_CART: DraftCart = {
  name: "Untitled draft",
  captureIds: [],
  createdAt: "",
  modifiedAt: ""
};

function isSequence(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isDraftCart(value: unknown): value is DraftCartSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
    isSequence(r.sequence) &&
    typeof r.name === "string" &&
    Array.isArray(r.captureIds) &&
    r.captureIds.every((id) => typeof id === "string")
  );
}

/**
 * Subscribe to the single global Project Asset Cart. Fetches once on
 * mount via `cart:get`, then listens to `events:cart:changed` for live
 * updates pushed by the main process on every cart mutation (toggle /
 * reorder / remove / rename / clear / commit).
 *
 * A full snapshot replaces local state. Membership events apply in send
 * order, with a fresh read if one arrives before hydration or reveals a gap.
 * Returns the cart + a loading flag so consumers can avoid flashing an
 * empty cart before the first read returns.
 */
export function useDraftCart(): { cart: DraftCart; loading: boolean } {
  const [cart, setCart] = useState<DraftCart>(EMPTY_CART);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;
    let current: DraftCartSnapshot | null = null;
    let reading = false;
    // A gap invalidates the local draft. Keep the highest observed
    // sequence so neither late events nor old reads can roll it back.
    let latest = -1;
    const install = (next: DraftCartSnapshot): void => {
      latest = next.sequence;
      current = next;
      setCart(next);
      setLoading(false);
    };
    const refresh = (): void => {
      if (reading) return;
      reading = true;
      const started = latest;
      void dispatch("cart:get", {}).catch(() => null).then((r) => {
        reading = false;
        if (!active) return;
        if (r?.ok && isDraftCart(r.value) && r.value.sequence >= latest) {
          install(r.value);
        } else if (current === null && started !== latest) {
          // A change arrived during a stale or failed read. Coalesce
          // that burst into one follow-up read, even on IPC rejection.
          refresh();
        } else {
          setLoading(false);
        }
      });
    };
    const unsubscribe = subscribe(EVENT_CHANNELS.cartChanged, (payload) => {
      if (typeof payload !== "object" || payload === null) return;
      if ("cart" in payload && isDraftCart(payload.cart)) {
        if (payload.cart.sequence > latest) install(payload.cart);
        return;
      }
      if (!("membership" in payload)) return;
      const change = payload.membership as Record<string, unknown> | null;
      if (!change || typeof change.captureId !== "string" || typeof change.present !== "boolean" ||
          typeof change.modifiedAt !== "string" || typeof change.count !== "number" ||
          !isSequence(change.sequence) || change.sequence <= latest) return;
      const { captureId, present, count, modifiedAt, sequence } = change;
      latest = sequence;
      if (current === null || sequence !== current.sequence + 1) {
        current = null;
        return refresh();
      }
      const ids = current.captureIds;
      const captureIds = present === ids.includes(captureId)
        ? ids
        : present ? [...ids, captureId] : ids.filter((id) => id !== captureId);
      if (captureIds.length !== count) {
        current = null;
        return refresh();
      }
      install({ ...current, captureIds, modifiedAt, sequence });
    });
    refresh();
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  return { cart, loading };
}
