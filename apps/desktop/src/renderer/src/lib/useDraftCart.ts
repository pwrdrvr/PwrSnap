import { useEffect, useState } from "react";
import { EVENT_CHANNELS, type DraftCart } from "@pwrsnap/shared";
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

function isDraftCart(value: unknown): value is DraftCart {
  if (typeof value !== "object" || value === null) return false;
  const r = value as Record<string, unknown>;
  return (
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
    let current: DraftCart | null = null;
    let reading = false;
    let revision = 0;
    const install = (next: DraftCart): void => {
      current = next;
      setCart(next);
      setLoading(false);
    };
    const refresh = (): void => {
      if (reading) return;
      reading = true;
      const started = revision;
      void dispatch("cart:get", {}).then((r) => {
        if (!active) return;
        reading = false;
        if (started !== revision) {
          if (current === null) refresh();
          return;
        }
        if (r.ok && isDraftCart(r.value)) install(r.value);
        else setLoading(false);
      });
    };
    const unsubscribe = subscribe(EVENT_CHANNELS.cartChanged, (payload) => {
      if (typeof payload !== "object" || payload === null) return;
      if ("cart" in payload && isDraftCart(payload.cart)) {
        revision++;
        install(payload.cart);
        return;
      }
      if (!("membership" in payload)) return;
      const change = payload.membership as Record<string, unknown> | null;
      if (!change || typeof change.captureId !== "string" || typeof change.present !== "boolean" ||
          typeof change.modifiedAt !== "string" || typeof change.count !== "number") return;
      revision++;
      if (current === null) return refresh();
      const { captureId, present, count, modifiedAt } = change;
      const ids = current.captureIds;
      const captureIds = present === ids.includes(captureId)
        ? ids
        : present ? [...ids, captureId] : ids.filter((id) => id !== captureId);
      if (captureIds.length !== count) {
        current = null;
        return refresh();
      }
      install({ ...current, captureIds, modifiedAt });
    });
    refresh();
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  return { cart, loading };
}
