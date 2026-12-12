import ScreenCaptureKit

struct CameraPreviewIdentity: Decodable {
    let title: String
    let ownerPid: Int
}

protocol RecordingWindow {
    var windowID: CGWindowID { get }
    var title: String? { get }
    var ownerPid: Int? { get }
}

@available(macOS 13.0, *)
extension SCWindow: RecordingWindow {
    var ownerPid: Int? { owningApplication.map { Int($0.processID) } }
}

// The HUD and optional frame are already visible. If a snapshot can't
// account for both, it cannot safely start a stream. The camera preview
// stays hidden until the active stream acknowledges its own exclusion.
func recordingExclusions<Window: RecordingWindow>(
    windows: [Window], required: Set<CGWindowID>, preview: CameraPreviewIdentity?
) -> (windows: [Window], previewExcluded: Bool)? {
    guard !required.isEmpty, !required.contains(0) else { return nil }
    var missing = required
    var previewExcluded = false
    let excluded = windows.filter { window in
        let overlay = missing.remove(window.windowID) != nil
        if let preview, window.ownerPid == preview.ownerPid, window.title == preview.title {
            previewExcluded = true
            return true
        }
        return overlay
    }
    guard missing.isEmpty else { return nil }
    return (excluded, previewExcluded)
}
