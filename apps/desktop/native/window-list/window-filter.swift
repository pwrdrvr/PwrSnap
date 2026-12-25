import CoreGraphics
import Foundation

struct WindowBounds: Encodable, Equatable {
    let x: Int
    let y: Int
    let width: Int
    let height: Int
}

struct WindowInfo: Encodable, Equatable {
    let windowId: Int
    let pid: Int
    let bundleId: String?
    let appName: String?
    let title: String?
    let bounds: WindowBounds
    let layer: Int
    let alpha: Double
    /// True when this window is the frontmost on-screen of its app
    /// (best-effort — first hit per pid in z-order). The selector
    /// uses this to skip an app's auxiliary panels that sit at
    /// layer 0 alongside the user-visible main window.
    let isFrontmostInApp: Bool
}

struct RawWindowCandidate {
    let windowId: Int
    let pid: Int
    let bundleId: String?
    let appName: String?
    let title: String?
    let bounds: CGRect
    let layer: Int
    let alpha: Double
}

/// Work counters recorded during filtering so scaling tests can assert
/// linear `O(N * D)` bounds directly.
struct WindowFilterStats {
    var containmentChecks: Int = 0
}

/// Bundle ids whose windows must NEVER appear as snap targets — they
/// are system chrome (status bar items, menu bar agents, accessibility
/// prompts, login/screen-saver surfaces) that the user can't sensibly
/// capture as an app window.
let bundleBlocklist: Set<String> = [
    "com.apple.controlcenter",
    "com.apple.accessibility.universalAccessAuthWarn",
    "com.apple.WindowManager",
    "com.apple.dock",
    "com.apple.notificationcenterui",
    "com.apple.systemuiserver",
    "com.apple.MenuBarAgent",
    "com.apple.loginwindow",
    "com.apple.ScreenSaver.Engine"
]

/// Bundle ids whose elevated (`layer > 0`) windows are always overlay chrome
/// (recording frame, HUD, float-over dock, tray popover, selector) rather than
/// capturable full-display app content. Their normal `layer == 0` windows
/// (Library, Editor, Settings) remain capturable.
let elevatedOverlayBundleBlocklist: Set<String> = [
    "com.pwrdrvr.pwrsnap"
]

/// Titles of PwrSnap's elevated overlay windows so dev builds (whose bundle id
/// is `com.github.Electron` rather than `com.pwrdrvr.pwrsnap`) are excluded too.
let elevatedOverlayTitleBlocklist: Set<String> = [
    "PwrSnap Recording Frame",
    "PwrSnap Region Selector"
]

/// Allowed edge drift (in points) when matching an elevated full-display
/// window against a display's `CGDisplayBounds` or checking whether a
/// same-PID Space anchor sits inside that full-display window. Matches
/// the ±2 px rounding tolerance used elsewhere in PwrSnap (`boundsApproxEqual`).
private let displayMatchTolerance: CGFloat = 2.0

/// Sanity ceiling for CG coordinate values before converting to `Int`
/// (prevents traps on corrupt/overflowing CoreGraphics floats).
private let maxCoordinateMagnitude: CGFloat = 1_000_000_000.0

private func isValidFiniteRect(_ rect: CGRect) -> Bool {
    // Check `rect.size.width` / `rect.size.height` (NOT `CGRect.width` / `height`,
    // which return `abs(size.*)` and would admit negative-sized rects).
    rect.origin.x.isFinite
        && rect.origin.y.isFinite
        && rect.size.width.isFinite
        && rect.size.height.isFinite
        && abs(rect.origin.x) <= maxCoordinateMagnitude
        && abs(rect.origin.y) <= maxCoordinateMagnitude
        && rect.size.width >= 0
        && rect.size.height >= 0
        && rect.size.width <= maxCoordinateMagnitude
        && rect.size.height <= maxCoordinateMagnitude
}

private func rectMatchesDisplay(_ rect: CGRect, display: CGRect) -> Bool {
    guard isValidFiniteRect(display), display.size.width > 0, display.size.height > 0 else {
        return false
    }
    return abs(rect.origin.x - display.origin.x) <= displayMatchTolerance
        && abs(rect.origin.y - display.origin.y) <= displayMatchTolerance
        && abs(rect.size.width - display.size.width) <= displayMatchTolerance
        && abs(rect.size.height - display.size.height) <= displayMatchTolerance
}

private func rectContainedIn(_ inner: CGRect, outer: CGRect) -> Bool {
    inner.minX >= outer.minX - displayMatchTolerance
        && inner.minY >= outer.minY - displayMatchTolerance
        && inner.maxX <= outer.maxX + displayMatchTolerance
        && inner.maxY <= outer.maxY + displayMatchTolerance
}

func filterOnScreenWindows(
    candidates: [RawWindowCandidate],
    displays: [CGRect]
) -> [WindowInfo] {
    var stats = WindowFilterStats()
    return filterOnScreenWindows(candidates: candidates, displays: displays, stats: &stats)
}

/// Filters raw `CGWindowListCopyWindowInfo` entries (front-to-back z-order)
/// into capturable application windows.
///
/// Rules:
/// - Non-finite `alpha` or `bounds` entries are dropped safely so JSON
///   encoding and `Int` conversion can never trap or fail.
/// - Standard app windows at `kCGNormalWindowLevel` (0) are kept when visible
///   (`alpha > 0`), at least 4×4 pt, and not system chrome.
/// - Over-notch / borderless fullscreen app windows (such as remote-desktop
///   viewers that pair a native fullscreen anchor at layer 0 with a promoted
///   full-display viewer at `NSNormalWindowLevel + 1` or `NSMainMenuWindowLevel + 1`)
///   are kept when `0 < layer <= kCGStatusWindowLevel` (25), opaque (`alpha >= 0.99`),
///   not system chrome / Window Server, and their bounds match an active display.
///   Non-fullscreen elevated windows (status items, menu bars, floating docks,
///   popovers, HUDs) and translucent dimmers (`alpha < 0.99`) remain excluded.
/// - Any subsequent `layer == 0` window owned by the same PID whose bounds sit
///   entirely within a display already covered by that PID's elevated full-display
///   window (the hidden native Space anchor behind it) is suppressed so snapping
///   and Tab cycling never land on the occluded backing anchor. Coverage is
///   deduplicated by display index so work stays strictly `O(N * D)`.
func filterOnScreenWindows(
    candidates: [RawWindowCandidate],
    displays: [CGRect],
    stats: inout WindowFilterStats
) -> [WindowInfo] {
    let normalLayer = Int(CGWindowLevelForKey(.normalWindow))
    let maxElevatedFullscreenLayer = Int(CGWindowLevelForKey(.statusWindow))

    var out: [WindowInfo] = []
    out.reserveCapacity(candidates.count)
    var seenFrontmostByPid: Set<Int> = []
    // Bounded by display count D per PID (never grows with duplicate windows).
    var coveredDisplaysByPid: [Int: Set<Int>] = [:]

    for win in candidates {
        guard win.alpha.isFinite, win.alpha > 0 else { continue }
        // Drop non-finite, negative-size, or sub-pixel dimensions — typical
        // menu strips are 1×1 tracking shadows.
        guard isValidFiniteRect(win.bounds),
              win.bounds.size.width >= 4,
              win.bounds.size.height >= 4
        else { continue }
        // Window Server owns the menu bar and compositor surfaces (bundleId == nil).
        if win.appName == "Window Server" { continue }
        // Drop blocklisted system bundles (control center pieces,
        // menu bar agents, accessibility prompts, etc.).
        if let bid = win.bundleId, bundleBlocklist.contains(bid) { continue }

        if win.layer == normalLayer {
            // Suppress an occluded native fullscreen Space anchor sitting behind
            // the same app's opaque elevated full-display window.
            if let coveredIndices = coveredDisplaysByPid[win.pid] {
                var covered = false
                for displayIdx in coveredIndices {
                    stats.containmentChecks += 1
                    if rectContainedIn(win.bounds, outer: displays[displayIdx]) {
                        covered = true
                        break
                    }
                }
                if covered { continue }
            }
        } else if win.layer > normalLayer && win.layer <= maxElevatedFullscreenLayer {
            // Only opaque full-display app windows qualify at elevated layers;
            // PwrSnap's own elevated overlay chrome (e.g. transparent click-through
            // recording frame at layer 3), translucent dimmers, floating docks,
            // and menu-bar status items are rejected here.
            guard win.alpha >= 0.99 else { continue }
            if let bid = win.bundleId, elevatedOverlayBundleBlocklist.contains(bid) { continue }
            if let title = win.title, elevatedOverlayTitleBlocklist.contains(title) { continue }
            guard let matchedDisplayIdx = displays.indices.first(where: {
                rectMatchesDisplay(win.bounds, display: displays[$0])
            }) else {
                continue
            }
            coveredDisplaysByPid[win.pid, default: []].insert(matchedDisplayIdx)
        } else {
            continue
        }

        // First entry per pid (in z-order) is the user-visible main
        // window of that app. Subsequent entries are panels /
        // toolbars / popovers that share the pid — usually not what
        // a user means by "snap to that app's window."
        let isFrontmost = !seenFrontmostByPid.contains(win.pid)
        seenFrontmostByPid.insert(win.pid)

        out.append(
            WindowInfo(
                windowId: win.windowId,
                pid: win.pid,
                bundleId: win.bundleId,
                appName: win.appName,
                title: win.title,
                bounds: WindowBounds(
                    x: Int(win.bounds.origin.x),
                    y: Int(win.bounds.origin.y),
                    width: Int(win.bounds.size.width),
                    height: Int(win.bounds.size.height)
                ),
                layer: win.layer,
                alpha: win.alpha,
                isFrontmostInApp: isFrontmost
            )
        )
    }
    return out
}
