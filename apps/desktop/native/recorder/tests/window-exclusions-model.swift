import ScreenCaptureKit

private struct Window: RecordingWindow {
    let windowID: CGWindowID
    let title: String?
    let ownerPid: Int?
}

@main
struct VerifyWindowExclusions {
    static func main() {
        // The Library shares an owner with the overlays. Another app has
        // the preview's exact title. Neither is ever a filter target.
        let catalog = [
            Window(windowID: 101, title: nil, ownerPid: 7),
            Window(windowID: 102, title: nil, ownerPid: 7),
            Window(windowID: 103, title: "Library", ownerPid: 7),
            Window(windowID: 104, title: "Camera", ownerPid: 8),
            Window(windowID: 105, title: "Camera", ownerPid: 7)
        ]
        let camera = CameraPreviewIdentity(title: "Camera", ownerPid: 7)
        for mask in 0..<(1 << catalog.count) {
            let snapshot = catalog.indices.filter { mask & (1 << $0) != 0 }.map { catalog[$0] }
            for frame in [false, true] {
                for preview in [nil, camera] {
                    let result = recordingExclusions(
                        windows: snapshot, required: frame ? [101, 102] : [101], preview: preview
                    )
                    if mask & 1 == 0 || (frame && mask & 2 == 0) {
                        precondition(result == nil)
                        continue
                    }
                    let showCamera = preview != nil && mask & 16 != 0
                    var expected: [CGWindowID] = [101]
                    if frame { expected.append(102) }
                    if showCamera { expected.append(105) }
                    precondition(result?.windows.map { $0.windowID } == expected)
                    precondition(result?.previewExcluded == showCamera)
                }
            }
        }
        precondition(recordingExclusions(windows: catalog, required: [], preview: camera) == nil)
        print("window exclusions: ok")
    }
}
