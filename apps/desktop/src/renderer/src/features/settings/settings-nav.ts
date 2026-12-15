// Child rows under an expandable Settings sidebar group, and the title-bar
// crumb for them. Two kinds, ported from PwrAgnt's settings nav:
//
//   - AI Providers: one SCREEN per provider, each carrying a status (dot +
//     chip) so the operator can read what is installed and configured
//     without opening anything.
//   - AI Features: one SECTION per card. A section sub keeps the page
//     rendered and scrolls it to that card — a "jump to" link, like
//     PwrAgnt's Messaging → Routes. Sections have no status of their own.
//
// Which pages expand is not decided here: it is exactly the pages that own
// subs in `SETTINGS_PAGE_SUBS` (@pwrsnap/shared), the same allowlist main
// validates `settings:open` deep links against.

import {
  APPLE_FM_SETTINGS_SUB,
  NEW_CONNECTION_SETTINGS_SUB,
  SETTINGS_PAGE_SUBS,
  type AiFeaturesSettingsSub,
  type SettingsPage
} from "@pwrsnap/shared";
import type { AiProviderStatus } from "./ai-provider-status";
import type { ConnectionStatus } from "./direct-api-status";

export type SettingsNavChild = {
  sub: string;
  label: string;
  /** Set on a provider or connection screen; absent on a jump-to section. */
  status?: Pick<AiProviderStatus, "tone" | "chip" | "badge">;
  /** A small group label rendered above this child. */
  heading?: string;
  /** The trailing "+ Add connection" row: an action, with no status. */
  add?: true;
};

/** Pages whose sidebar row expands into child rows. */
export const SETTINGS_NAV_GROUPS: ReadonlySet<SettingsPage> = new Set(
  // The GNOME picker is a tray deep link, with no global sidebar group.
  (Object.keys(SETTINGS_PAGE_SUBS) as SettingsPage[]).filter(page => page !== "hotkeys")
);

/** Sidebar label for each AI Features section. The page titles its cards
 *  from this too, so a jump link always names the card it lands on. */
export const AI_FEATURE_SECTION_LABELS: Readonly<Record<AiFeaturesSettingsSub, string>> = {
  // "Jobs", not "Default agents": it lists jobs, and an agent is only one
  // kind of provider. The `default-agents` id stays for deep links.
  "default-agents": "Jobs",
  enrichment: "Enrichment",
  usage: "Usage",
  guidance: "Guidance"
};

/** DOM id of the element a section sub scrolls to. */
export function settingsSectionId(page: SettingsPage, sub: string): string {
  return `pss-section-${page}-${sub}`;
}

/** The child rows for `page`, in the order the page reads. On AI
 *  Providers: the installed agents, then a "Direct API" group of one row per
 *  connection, always closed by "+ Add connection". */
export function settingsNavChildren(
  page: SettingsPage,
  providerStatuses: readonly AiProviderStatus[],
  connections: readonly ConnectionStatus[] = []
): readonly SettingsNavChild[] {
  switch (page) {
    case "ai":
      return [
        ...providerStatuses.map((status) => ({
          sub: status.sub,
          label: status.label,
          status,
          // Neither an installed agent nor a connection: it is the Mac.
          ...(status.sub === APPLE_FM_SETTINGS_SUB ? { heading: "On this Mac" } : {})
        })),
        ...connections.map((status, i) => ({
          sub: status.sub,
          label: status.label,
          status,
          ...(i === 0 ? { heading: "Direct API" } : {})
        })),
        {
          sub: NEW_CONNECTION_SETTINGS_SUB,
          label: "Add connection",
          add: true as const,
          ...(connections.length === 0 ? { heading: "Direct API" } : {})
        }
      ];
    case "ai-features":
      return SETTINGS_PAGE_SUBS["ai-features"].map((sub) => ({
        sub,
        label: AI_FEATURE_SECTION_LABELS[sub]
      }));
    default:
      return [];
  }
}

/** Pages whose subs are SECTIONS of one scrolling page, not separate
 *  screens. A section sub scrolls its card into view (see `Card`'s
 *  `focusRequest`); a screen sub replaces the page's content. */
export const SETTINGS_SECTION_PAGES: ReadonlySet<SettingsPage> = new Set<SettingsPage>([
  "ai-features"
]);

export type PaneRoute = { page: SettingsPage; sub: string | null; request: number };

/**
 * What the Settings pane's own scroll does when the route moves from
 * `prev` to `next`:
 *
 * - `"top"`: a different page, or a different provider SCREEN, replaces the
 *   content, so it starts at the top.
 * - `"none"`: a SECTION positions the pane itself — its card scrolls into
 *   view from wherever the pane already is. Resetting to the top first is
 *   what made every jump link leap to the top and then scroll all the way
 *   back down.
 * - `"travel-top"`: back to a section page's top (its sidebar parent row)
 *   from further down the same page travels up rather than cutting there.
 */
export function paneScrollForRoute(
  prev: PaneRoute,
  next: PaneRoute
): "top" | "none" | "travel-top" {
  // Picker setup uses the card’s focus request on every tray invocation.
  if (next.page === "hotkeys" && next.sub === "gnome-picker") return "none";
  const sectionPage = SETTINGS_SECTION_PAGES.has(next.page);
  if (sectionPage && next.sub !== null) return "none";
  if (sectionPage && prev.page === next.page) {
    // Same page, now at its top: from a section, or a re-click of the
    // parent row while scrolled down (only the request moved).
    return prev.sub !== null || prev.request !== next.request ? "travel-top" : "none";
  }
  if (prev.page === next.page && prev.sub === next.sub) return "none";
  return "top";
}

/** Smooth, unless the operator asked the OS for reduced motion. */
export function settingsScrollBehavior(): ScrollBehavior {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches === true
    ? "auto"
    : "smooth";
}
