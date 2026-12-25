import CoreGraphics
import Foundation

private struct SplitMix64 {
    var state: UInt64

    mutating func next() -> UInt64 {
        state &+= 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }

    mutating func nextInt(_ upperBound: Int) -> Int {
        Int(next() % UInt64(upperBound))
    }

    mutating func nextBool() -> Bool {
        (next() & 1) == 1
    }
}

private let oracleBlocklist: Set<String> = [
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

private func oracleRectMatchesDisplay(_ rect: CGRect, _ display: CGRect) -> Bool {
    abs(rect.origin.x - display.origin.x) <= 2.0
        && abs(rect.origin.y - display.origin.y) <= 2.0
        && abs(rect.width - display.width) <= 2.0
        && abs(rect.height - display.height) <= 2.0
}

private func oracleRectContainedIn(_ inner: CGRect, _ outer: CGRect) -> Bool {
    inner.minX >= outer.minX - 2.0
        && inner.minY >= outer.minY - 2.0
        && inner.maxX <= outer.maxX + 2.0
        && inner.maxY <= outer.maxY + 2.0
}

private func oracleFilter(
    candidates: [RawWindowCandidate],
    displays: [CGRect]
) -> [WindowInfo] {
    let normalLayer = Int(CGWindowLevelForKey(.normalWindow))
    let maxElevatedLayer = Int(CGWindowLevelForKey(.statusWindow))
    var elevatedByPid: [Int: [CGRect]] = [:]
    var seenPid: Set<Int> = []
    var out: [WindowInfo] = []

    for c in candidates {
        if c.alpha <= 0 { continue }
        if c.bounds.width < 4 || c.bounds.height < 4 { continue }
        if c.appName == "Window Server" { continue }
        if let bid = c.bundleId, oracleBlocklist.contains(bid) { continue }

        if c.layer == normalLayer {
            if let covers = elevatedByPid[c.pid],
               covers.contains(where: { oracleRectContainedIn(c.bounds, $0) }) {
                continue
            }
        } else if c.layer > normalLayer && c.layer <= maxElevatedLayer {
            guard c.alpha >= 0.99 else { continue }
            guard c.bundleId != "com.pwrdrvr.pwrsnap" else { continue }
            guard c.title != "PwrSnap Recording Frame" && c.title != "PwrSnap Region Selector" else {
                continue
            }
            guard displays.contains(where: { oracleRectMatchesDisplay(c.bounds, $0) }) else {
                continue
            }
            elevatedByPid[c.pid, default: []].append(c.bounds)
        } else {
            continue
        }

        let frontmost = !seenPid.contains(c.pid)
        seenPid.insert(c.pid)
        out.append(
            WindowInfo(
                windowId: c.windowId,
                pid: c.pid,
                bundleId: c.bundleId,
                appName: c.appName,
                title: c.title,
                bounds: WindowBounds(
                    x: Int(c.bounds.origin.x),
                    y: Int(c.bounds.origin.y),
                    width: Int(c.bounds.width),
                    height: Int(c.bounds.height)
                ),
                layer: c.layer,
                alpha: c.alpha,
                isFrontmostInApp: frontmost
            )
        )
    }
    return out
}

private func check(_ condition: @autoclosure () -> Bool, _ message: String) {
    if !condition() {
        FileHandle.standardError.write("FAIL: \(message)\n".data(using: .utf8) ?? Data())
        exit(1)
    }
}

private func runNamedRegressions() {
    let notchedDisplay = CGRect(x: 0, y: 0, width: 1496, height: 967)
    let externalDisplay = CGRect(x: 1496, y: 0, width: 2560, height: 1440)
    let displays = [notchedDisplay, externalDisplay]

    // Exact live Dormer over-notch Space snapshot (active at layer 25):
    // - Dormer promoted viewer covers the entire display (0,0 1496x967) at layer 25.
    // - MenuBarAgent and Window Server own the 28pt top strip at layers 25 and 24.
    // - PwrSnap float-over dock (18x206) and focus-sink (1x1) sit at layer 3.
    // - DormerSpaceAnchor sits behind at layer 0, clamped below the notch (0,28 1496x939).
    let liveDormerActive: [RawWindowCandidate] = [
        RawWindowCandidate(
            windowId: 34563, pid: 700, bundleId: "com.pwrdrvr.dormer",
            appName: "Dormer", title: "Remote Mac",
            bounds: CGRect(x: 0, y: 0, width: 1496, height: 967), layer: 25, alpha: 1.0
        ),
        RawWindowCandidate(
            windowId: 34895, pid: 201, bundleId: "com.apple.MenuBarAgent",
            appName: "MenuBarAgent", title: nil,
            bounds: CGRect(x: 0, y: 0, width: 1496, height: 28), layer: 25, alpha: 1.0
        ),
        RawWindowCandidate(
            windowId: 34896, pid: 888, bundleId: "com.example.tray",
            appName: "TrayApp", title: nil,
            bounds: CGRect(x: 1320, y: 0, width: 28, height: 28), layer: 25, alpha: 1.0
        ),
        RawWindowCandidate(
            windowId: 34569, pid: 100, bundleId: nil,
            appName: "Window Server", title: "Menubar",
            bounds: CGRect(x: 0, y: 0, width: 1496, height: 28), layer: 24, alpha: 1.0
        ),
        RawWindowCandidate(
            windowId: 8275, pid: 500, bundleId: "com.pwrdrvr.pwrsnap",
            appName: "PwrSnap", title: "PwrSnap",
            bounds: CGRect(x: 1478, y: 309, width: 18, height: 206), layer: 3, alpha: 1.0
        ),
        RawWindowCandidate(
            windowId: 8044, pid: 500, bundleId: "com.pwrdrvr.pwrsnap",
            appName: "PwrSnap", title: "PwrSnap",
            bounds: CGRect(x: 0, y: 28, width: 1, height: 1), layer: 3, alpha: 1.0
        ),
        RawWindowCandidate(
            windowId: 34564, pid: 700, bundleId: "com.pwrdrvr.dormer",
            appName: "Dormer", title: "Remote Mac",
            bounds: CGRect(x: 0, y: 28, width: 1496, height: 939), layer: 0, alpha: 1.0
        )
    ]

    let activeOut = filterOnScreenWindows(candidates: liveDormerActive, displays: displays)
    check(
        activeOut.map(\.windowId) == [34563],
        "active Dormer fullscreen should return only the promoted viewer (34563), got \(activeOut.map(\.windowId))"
    )
    check(
        activeOut[0].bounds == WindowBounds(x: 0, y: 0, width: 1496, height: 967),
        "promoted Dormer viewer bounds should cover y=0 full display, got \(activeOut[0].bounds)"
    )

    // Dormer lowered to NSNormalWindowLevel + 1 (layer 1) while inactive or menu bar revealed,
    // plus Dormer's main dashboard window visible on the second display at layer 0.
    let liveDormerLowered: [RawWindowCandidate] = [
        RawWindowCandidate(
            windowId: 34563, pid: 700, bundleId: "com.pwrdrvr.dormer",
            appName: "Dormer", title: "Remote Mac",
            bounds: CGRect(x: 0, y: 0, width: 1496, height: 967), layer: 1, alpha: 1.0
        ),
        RawWindowCandidate(
            windowId: 34564, pid: 700, bundleId: "com.pwrdrvr.dormer",
            appName: "Dormer", title: "Remote Mac",
            bounds: CGRect(x: 0, y: 28, width: 1496, height: 939), layer: 0, alpha: 1.0
        ),
        RawWindowCandidate(
            windowId: 34570, pid: 700, bundleId: "com.pwrdrvr.dormer",
            appName: "Dormer", title: "Dormer",
            bounds: CGRect(x: 1600, y: 100, width: 1160, height: 730), layer: 0, alpha: 1.0
        )
    ]

    let loweredOut = filterOnScreenWindows(candidates: liveDormerLowered, displays: displays)
    check(
        loweredOut.map(\.windowId) == [34563, 34570],
        "lowered Dormer fullscreen should keep viewer + second-display window and drop anchor, got \(loweredOut.map(\.windowId))"
    )
    check(
        loweredOut.map(\.isFrontmostInApp) == [true, false],
        "isFrontmostInApp should be [true, false] for same-pid viewer + second-display window"
    )

    // Translucent full-display screen dimmer (layer 25, alpha 0.35), Window Server full-display
    // backdrop (layer 24, alpha 1.0), and PwrSnap screen-saver selector overlay (layer 1000)
    // must all be rejected so the normal app window underneath survives.
    let overlayInterference: [RawWindowCandidate] = [
        RawWindowCandidate(
            windowId: 9001, pid: 500, bundleId: "com.pwrdrvr.pwrsnap",
            appName: "PwrSnap", title: "PwrSnap Region Selector",
            bounds: notchedDisplay, layer: 1000, alpha: 1.0
        ),
        RawWindowCandidate(
            windowId: 9002, pid: 601, bundleId: "com.example.dimmer",
            appName: "Dimmer", title: nil,
            bounds: notchedDisplay, layer: 25, alpha: 0.35
        ),
        RawWindowCandidate(
            windowId: 9003, pid: 100, bundleId: nil,
            appName: "Window Server", title: "Backdrop",
            bounds: notchedDisplay, layer: 24, alpha: 1.0
        ),
        RawWindowCandidate(
            windowId: 9004, pid: 400, bundleId: "com.example.editor",
            appName: "Editor", title: "main.swift",
            bounds: CGRect(x: 100, y: 80, width: 1000, height: 700), layer: 0, alpha: 1.0
        )
    ]

    let overlayOut = filterOnScreenWindows(candidates: overlayInterference, displays: displays)
    check(
        overlayOut.map(\.windowId) == [9004],
        "overlays/dimmers/Window Server must never shadow normal windows, got \(overlayOut.map(\.windowId))"
    )

    // Non-finite alpha or bounds (NaN / Inf) must be dropped cleanly without
    // crashing Int(...) conversion or leaking NaN into JSON encoding.
    let nonFiniteCandidates: [RawWindowCandidate] = [
        RawWindowCandidate(
            windowId: 9101, pid: 401, bundleId: "com.example.bad",
            appName: "BadApp", title: "NaN alpha",
            bounds: CGRect(x: 10, y: 10, width: 400, height: 300), layer: 0, alpha: .nan
        ),
        RawWindowCandidate(
            windowId: 9102, pid: 401, bundleId: "com.example.bad",
            appName: "BadApp", title: "Inf alpha",
            bounds: CGRect(x: 10, y: 10, width: 400, height: 300), layer: 0, alpha: .infinity
        ),
        RawWindowCandidate(
            windowId: 9103, pid: 401, bundleId: "com.example.bad",
            appName: "BadApp", title: "NaN bounds",
            bounds: CGRect(x: CGFloat.nan, y: 10, width: 400, height: 300), layer: 0, alpha: 1.0
        ),
        RawWindowCandidate(
            windowId: 9104, pid: 401, bundleId: "com.example.bad",
            appName: "BadApp", title: "Inf width",
            bounds: CGRect(x: 10, y: 10, width: CGFloat.infinity, height: 300), layer: 0, alpha: 1.0
        ),
        RawWindowCandidate(
            windowId: 9105, pid: 402, bundleId: "com.example.good",
            appName: "GoodApp", title: "Healthy",
            bounds: CGRect(x: 20, y: 40, width: 500, height: 400), layer: 0, alpha: 1.0
        )
    ]

    let nonFiniteOut = filterOnScreenWindows(candidates: nonFiniteCandidates, displays: displays)
    check(
        nonFiniteOut.map(\.windowId) == [9105],
        "non-finite alpha/bounds must be dropped safely, got \(nonFiniteOut.map(\.windowId))"
    )

    // Negative CGRect size dimensions must be rejected (CGRect.width/height
    // returns abs(size.*), which would otherwise shift the rect onto the wrong
    // side of origin).
    let negativeSizeCandidates: [RawWindowCandidate] = [
        RawWindowCandidate(
            windowId: 9201, pid: 403, bundleId: "com.example.neg",
            appName: "NegApp", title: "Negative width",
            bounds: CGRect(x: 500, y: 100, width: -400, height: 300), layer: 0, alpha: 1.0
        ),
        RawWindowCandidate(
            windowId: 9202, pid: 403, bundleId: "com.example.neg",
            appName: "NegApp", title: "Negative height",
            bounds: CGRect(x: 100, y: 500, width: 400, height: -300), layer: 0, alpha: 1.0
        ),
        RawWindowCandidate(
            windowId: 9203, pid: 404, bundleId: "com.example.pos",
            appName: "PosApp", title: "Valid",
            bounds: CGRect(x: 100, y: 100, width: 400, height: 300), layer: 0, alpha: 1.0
        )
    ]
    let negativeSizeOut = filterOnScreenWindows(candidates: negativeSizeCandidates, displays: displays)
    check(
        negativeSizeOut.map(\.windowId) == [9203],
        "negative rect.size dimensions must be rejected, got \(negativeSizeOut.map(\.windowId))"
    )

    // PwrSnap's transparent click-through recording-frame overlay sits at
    // layer 3 with alpha 1.0 and bounds == display.bounds during full-display
    // recordings when workArea matches display bounds (auto-hidden menu bar/Dock
    // or fullscreen Space). It must never be admitted (in packaged OR dev builds)
    // and must never suppress PwrSnap's own layer-0 Library window.
    let recordingFrameInterference: [RawWindowCandidate] = [
        RawWindowCandidate(
            windowId: 9301, pid: 500, bundleId: "com.pwrdrvr.pwrsnap",
            appName: "PwrSnap", title: "PwrSnap Recording Frame",
            bounds: notchedDisplay, layer: 3, alpha: 1.0
        ),
        RawWindowCandidate(
            windowId: 9302, pid: 501, bundleId: "com.github.Electron",
            appName: "Electron", title: "PwrSnap Recording Frame",
            bounds: externalDisplay, layer: 3, alpha: 1.0
        ),
        RawWindowCandidate(
            windowId: 9303, pid: 500, bundleId: "com.pwrdrvr.pwrsnap",
            appName: "PwrSnap", title: "PwrSnap",
            bounds: CGRect(x: 80, y: 80, width: 1100, height: 760), layer: 0, alpha: 1.0
        ),
        RawWindowCandidate(
            windowId: 9304, pid: 700, bundleId: "com.pwrdrvr.dormer",
            appName: "Dormer", title: "Remote Mac",
            bounds: notchedDisplay, layer: 1, alpha: 1.0
        )
    ]
    let recordingFrameOut = filterOnScreenWindows(
        candidates: recordingFrameInterference, displays: displays
    )
    check(
        recordingFrameOut.map(\.windowId) == [9303, 9304],
        "PwrSnap recording-frame overlays must be excluded without suppressing PwrSnap layer-0 windows, got \(recordingFrameOut.map(\.windowId))"
    )
}

private func runScalingAudit() {
    let displays = [
        CGRect(x: 0, y: 0, width: 1496, height: 967),
        CGRect(x: 1496, y: 0, width: 2560, height: 1440)
    ]

    func measureChecks(n: Int) -> Int {
        var candidates: [RawWindowCandidate] = []
        candidates.reserveCapacity(n * 2)
        // n elevated full-display windows of one PID on display 0 followed by
        // n layer-0 windows of the same PID on display 1 (worst-case non-matching
        // containment scan if covers per PID are not deduplicated by display).
        for i in 0..<n {
            candidates.append(
                RawWindowCandidate(
                    windowId: 10000 + i, pid: 700, bundleId: "com.pwrdrvr.dormer",
                    appName: "Dormer", title: "Viewer \(i)",
                    bounds: displays[0], layer: 25, alpha: 1.0
                )
            )
        }
        for i in 0..<n {
            candidates.append(
                RawWindowCandidate(
                    windowId: 20000 + i, pid: 700, bundleId: "com.pwrdrvr.dormer",
                    appName: "Dormer", title: "Dashboard \(i)",
                    bounds: CGRect(x: 1600, y: 100, width: 800, height: 600), layer: 0, alpha: 1.0
                )
            )
        }
        var stats = WindowFilterStats()
        let out = filterOnScreenWindows(candidates: candidates, displays: displays, stats: &stats)
        check(out.count == n * 2, "scaling fixture expected \(n * 2) windows, got \(out.count)")
        return stats.containmentChecks
    }

    let c1 = measureChecks(n: 200)
    let c2 = measureChecks(n: 400)
    let c4 = measureChecks(n: 800)
    // Linear O(N * D): doubling N doubles containmentChecks (c4 == 4 * c1).
    // Quadratic O(N^2) would make c4 == 16 * c1 (640,000 vs 40,000).
    check(
        c1 > 0 && c2 <= c1 * 2 && c4 <= c1 * 4,
        "containmentChecks must scale linearly with N, got n=200:\(c1) n=400:\(c2) n=800:\(c4)"
    )
}

private func runPropertyOracle() {
    var rng = SplitMix64(state: 0xD04E_F117_E401_0001)
    let layers = [-2147483601, -1, 0, 0, 0, 1, 3, 20, 24, 25, 101, 1000]
    let bundles: [(String?, String?)] = [
        ("com.pwrdrvr.dormer", "Dormer"),
        ("com.pwrdrvr.pwrsnap", "PwrSnap"),
        ("com.apple.finder", "Finder"),
        (nil, "cli-viewer"),
        (nil, "Window Server"),
        ("com.apple.MenuBarAgent", "MenuBarAgent"),
        ("com.apple.dock", "Dock"),
        ("com.apple.controlcenter", "Control Center"),
        ("com.apple.systemuiserver", "SystemUIServer"),
        ("com.apple.loginwindow", "loginwindow")
    ]
    let alphas = [0.0, 0.3, 0.95, 1.0, 1.0, 1.0]

    for trial in 0..<500 {
        let displayCount = 1 + rng.nextInt(3)
        var displays: [CGRect] = []
        var cursorX: CGFloat = 0
        for d in 0..<displayCount {
            let w = CGFloat([1280, 1496, 1920, 2560][rng.nextInt(4)])
            let h = CGFloat([800, 967, 1080, 1440][rng.nextInt(4)])
            let originX = d == 0 ? 0 : (rng.nextBool() ? cursorX : -w)
            displays.append(CGRect(x: originX, y: 0, width: w, height: h))
            cursorX += w
        }

        let candidateCount = rng.nextInt(18)
        var candidates: [RawWindowCandidate] = []
        for idx in 0..<candidateCount {
            let display = displays[rng.nextInt(displays.count)]
            let layer = layers[rng.nextInt(layers.count)]
            let pid = 100 + rng.nextInt(6)
            let (bid, app) = bundles[rng.nextInt(bundles.count)]
            let alpha = alphas[rng.nextInt(alphas.count)]

            let rect: CGRect
            switch rng.nextInt(6) {
            case 0:
                // Exact full display (with optional ±1pt jitter)
                let jx = CGFloat(rng.nextInt(3) - 1)
                let jy = CGFloat(rng.nextInt(3) - 1)
                rect = CGRect(
                    x: display.origin.x + jx,
                    y: display.origin.y + jy,
                    width: display.width,
                    height: display.height
                )
            case 1:
                // Native fullscreen anchor clamped below notch/menu bar
                let inset = CGFloat([24, 28, 37][rng.nextInt(3)])
                rect = CGRect(
                    x: display.origin.x,
                    y: display.origin.y + inset,
                    width: display.width,
                    height: display.height - inset
                )
            case 2:
                // Menu bar strip
                rect = CGRect(x: display.origin.x, y: display.origin.y, width: display.width, height: 28)
            case 3:
                // Status bar icon or floating dock
                rect = CGRect(x: display.origin.x + 1200, y: display.origin.y, width: 28, height: 28)
            case 4:
                // Sub-pixel / tiny helper
                rect = CGRect(x: display.origin.x, y: display.origin.y + 28, width: 1, height: 1)
            default:
                // Normal floating/app window inside display
                rect = CGRect(
                    x: display.origin.x + CGFloat(rng.nextInt(200)),
                    y: display.origin.y + 40 + CGFloat(rng.nextInt(120)),
                    width: CGFloat(200 + rng.nextInt(600)),
                    height: CGFloat(150 + rng.nextInt(400))
                )
            }

            candidates.append(
                RawWindowCandidate(
                    windowId: 1000 + idx,
                    pid: pid,
                    bundleId: bid,
                    appName: app,
                    title: rng.nextBool() ? "Window \(idx)" : nil,
                    bounds: rect,
                    layer: layer,
                    alpha: alpha
                )
            )
        }

        let actual = filterOnScreenWindows(candidates: candidates, displays: displays)
        let expected = oracleFilter(candidates: candidates, displays: displays)
        check(
            actual == expected,
            "trial \(trial) mismatch:\nactual=\(actual.map { ($0.windowId, $0.layer, $0.isFrontmostInApp) })\nexpected=\(expected.map { ($0.windowId, $0.layer, $0.isFrontmostInApp) })"
        )

        // Independent invariants on every output
        var seenPids: Set<Int> = []
        for win in actual {
            check(win.alpha > 0, "trial \(trial): output contained zero-alpha window \(win.windowId)")
            check(win.bounds.width >= 4 && win.bounds.height >= 4, "trial \(trial): tiny window \(win.windowId)")
            check(win.appName != "Window Server", "trial \(trial): Window Server leaked")
            if let bid = win.bundleId {
                check(!oracleBlocklist.contains(bid), "trial \(trial): blocklisted \(bid) leaked")
            }
            let expectedFrontmost = !seenPids.contains(win.pid)
            check(win.isFrontmostInApp == expectedFrontmost, "trial \(trial): wrong isFrontmostInApp")
            seenPids.insert(win.pid)
        }
    }
}

@main
struct VerifyWindowFilter {
    static func main() {
        runNamedRegressions()
        runPropertyOracle()
        runScalingAudit()
        print("window filter: ok")
    }
}
