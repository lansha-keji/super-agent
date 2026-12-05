import AppKit
import ScreenCaptureKit
import Vision

struct ChatWindow: Encodable {
    let channel: String
    let id: UInt32
    let pid: Int32
    let title: String
    let width: Int
    let height: Int
}

struct ReaderError: LocalizedError {
    let errorDescription: String?
    init(_ text: String) { errorDescription = text }
}

@main struct ChatWindowReader {
    static let channels = ["com.tencent.xinWeChat":"wechat", "com.tencent.qq":"qq", "com.tencent.mqq":"qq"]

    static func record(_ window: SCWindow) -> ChatWindow? {
        guard let app = window.owningApplication, let channel = channels[app.bundleIdentifier],
              window.windowLayer == 0, window.isOnScreen, window.frame.width >= 240, window.frame.height >= 160 else { return nil }
        return ChatWindow(channel:channel, id:window.windowID, pid:app.processID, title:window.title ?? "",
                          width:Int(window.frame.width), height:Int(window.frame.height))
    }
    static func output<T: Encodable>(_ value: T) throws {
        FileHandle.standardOutput.write(try JSONEncoder().encode(value))
    }
    static func run(_ args: [String]) async throws {
        guard let command = args.first else { throw ReaderError("缺少操作") }
        if command == "desktop" { try await DesktopActions.run(args); return }
        guard CGPreflightScreenCaptureAccess() || (command == "list" && CGRequestScreenCaptureAccess()) else {
            throw ReaderError("请在系统设置 → 隐私与安全性 → 屏幕与系统音频录制中允许 Super Agent，按系统提示重新打开后再选择窗口。")
        }
        let content = try await SCShareableContent.excludingDesktopWindows(true, onScreenWindowsOnly:true)
        if command == "list" { try output(content.windows.compactMap(record)); return }
        guard args.count >= 4, let window = content.windows.first(where: { String($0.windowID) == args[2] }),
              let info = record(window), info.channel == args[1], String(info.pid) == args[3] else {
            throw ReaderError("所选聊天窗口已关闭、隐藏或最小化。请重新选择窗口。")
        }
        guard args.count >= 7, Int(args[4]) == info.width, Int(args[5]) == info.height, args[6] == info.title else {
            throw ReaderError("窗口标题或大小已改变，请重新选择聊天窗口。")
        }
        let filter = SCContentFilter(desktopIndependentWindow:window)
        let config = SCStreamConfiguration()
        config.ignoreShadowsSingleWindow = true
        config.showsCursor = false
        config.width = min(3200, info.width * 2)
        config.height = max(1, config.width * info.height / info.width)
        if command == "preview" {
            config.width = min(900, config.width)
            config.height = max(1, config.width * info.height / info.width)
        }
        let image = try await SCScreenshotManager.captureImage(contentFilter:filter, configuration:config)
        if command == "preview" {
            guard let jpg = NSBitmapImageRep(cgImage:image).representation(using:.jpeg, properties:[.compressionFactor:0.7]) else {
                throw ReaderError("无法预览窗口")
            }
            try output(["image":"data:image/jpeg;base64," + jpg.base64EncodedString()]); return
        }
        let sidebar = command == "names" || command == "previews"
        guard (command == "read" && args.count == 11) || (sidebar && args.count == 13) else {
            throw ReaderError("窗口大小已改变，请重新框选消息区。")
        }
        let values = args[7...10].compactMap { Double($0) }
        guard values.count == 4, values.allSatisfy({ $0.isFinite && $0 >= 0 && $0 <= 1 }),
              values[2] > 0, values[3] > 0, values[0]+values[2] <= 1.000001, values[1]+values[3] <= 1.000001 else {
            throw ReaderError("无效的消息区")
        }
        let rect = CGRect(x:values[0]*Double(image.width), y:values[1]*Double(image.height),
                          width:values[2]*Double(image.width), height:values[3]*Double(image.height))
        guard let cropped = image.cropping(to:rect) else { throw ReaderError("无法读取消息区") }
        if sidebar {
            guard let rows = Int(args[11]), (1...30).contains(rows),
                  let selected = try? JSONDecoder().decode([String].self, from:Data(args[12].utf8)) else {
                throw ReaderError("请选择完整的会话行")
            }
            var titles = [String](), previews = [String:String](), repeated = Set<String>()
            let height = Double(cropped.height) / Double(rows)
            for i in 0..<rows {
                // Separate title and snippet before OCR. A snippet can never become
                // part of the previous row's notification.
                let top = Double(i)*height
                func part(_ start:Double, _ fraction:Double) -> CGImage? {
                    cropped.cropping(to:CGRect(x:0,y:top+height*start,width:Double(cropped.width),height:height*fraction))
                }
                guard let titleImage=part(0,0.53) else { continue }
                let names=try recognize(titleImage)
                guard names.count==1, let title=names.first, !title.isEmpty else { continue }
                if titles.contains(title) { repeated.insert(title) }
                titles.append(title)
                if command=="previews", selected.contains(title), let snippet=part(0.53,0.47) {
                    let lines=try recognize(snippet)
                    if lines.count==1 { previews[title]=lines[0] }
                }
            }
            if command=="names" { try output(titles.filter { !repeated.contains($0) }) }
            else { try output(previews.filter { !repeated.contains($0.key) }) }
        } else { try output(recognize(cropped)) }
    }
    static func recognize(_ image: CGImage) throws -> [String] {
        let request = VNRecognizeTextRequest()
        request.recognitionLevel = .accurate
        request.recognitionLanguages = ["zh-Hans","zh-Hant","en-US"]
        try VNImageRequestHandler(cgImage:image).perform([request])
        let sorted = (request.results ?? []).sorted { $0.boundingBox.midY > $1.boundingBox.midY }
        return sorted.compactMap { $0.topCandidates(1).first?.string.trimmingCharacters(in:.whitespacesAndNewlines) }
    }
    static func main() async {
        do { try await run(Array(CommandLine.arguments.dropFirst())) }
        catch { FileHandle.standardError.write(Data(error.localizedDescription.utf8)); exit(1) }
    }
}
