import AppKit
import ApplicationServices
import CryptoKit

enum DesktopActions {
    static func application(_ name: String) throws -> URL {
        let workspace = NSWorkspace.shared
        guard !name.isEmpty, name.count <= 160, !name.contains("/"), !name.contains(":"),
              !name.hasPrefix("-"), !name.contains(where: { $0.isNewline }) else {
            throw ReaderError("请提供已安装的应用名称或 bundle ID")
        }
        if let url = workspace.urlForApplication(withBundleIdentifier: name) { return url }
        let folders = ["/Applications", "/Applications/Utilities", "/System/Applications",
                       "/System/Applications/Utilities", NSHomeDirectory() + "/Applications"]
        for folder in folders {
            let entries = (try? FileManager.default.contentsOfDirectory(at: URL(fileURLWithPath: folder),
                includingPropertiesForKeys: [.localizedNameKey], options: [.skipsHiddenFiles])) ?? []
            for entry in entries where entry.pathExtension == "app" {
                let local = (try? entry.resourceValues(forKeys: [.localizedNameKey]))?.localizedName ?? ""
                let names = [entry.lastPathComponent, entry.deletingPathExtension().lastPathComponent,
                             local, (local as NSString).deletingPathExtension]
                if names.contains(where: { $0.caseInsensitiveCompare(name) == .orderedSame }) { return entry }
            }
        }
        throw ReaderError("没有找到名为「" + name + "」的已安装应用，请核对名称或 bundle ID")
    }

    static func attribute(_ element: AXUIElement, _ key: String) -> CFTypeRef? {
        var result: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, key as CFString, &result) == .success else { return nil }
        return result
    }

    struct Button: Encodable {
        let label: String
        let control: String
    }

    @MainActor static func run(_ args: [String]) async throws {
        guard args.count >= 3 else { throw ReaderError("缺少应用名称") }
        let action = args[1], url = try application(args[2])
        guard let id = Bundle(url: url)?.bundleIdentifier else { throw ReaderError("无效的应用") }
        if action == "open" {
            let app = try await NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration())
            guard !app.isTerminated else { throw ReaderError("应用启动后已退出") }
            try ChatWindowReader.output(["application": app.localizedName ?? id, "bundleId": id, "status": "running"])
            return
        }
        guard action == "inspect" || (action == "press" && args.count == 4) else { throw ReaderError("未知的桌面操作") }
        guard AXIsProcessTrusted() else {
            throw ReaderError("需要 Mac 辅助功能权限。请在系统设置 → 隐私与安全性 → 辅助功能中允许 Super Agent，再重试。")
        }
        guard let running = NSRunningApplication.runningApplications(withBundleIdentifier: id).first(where: { $0.isActive }) else {
            throw ReaderError("应用还未处于前台，请先打开该应用")
        }
        let app = AXUIElementCreateApplication(running.processIdentifier)
        guard let windowValue = attribute(app, kAXFocusedWindowAttribute), CFGetTypeID(windowValue) == AXUIElementGetTypeID() else {
            throw ReaderError("应用当前没有可访问的前台窗口")
        }
        let window = windowValue as! AXUIElement
        let title = attribute(window, kAXTitleAttribute) as? String ?? ""
        var controls = [Button](), pending = [(window, "0")], visited = 0
        while let (element, path) = pending.popLast(), visited < 500 {
            visited += 1
            let role = attribute(element, kAXRoleAttribute) as? String ?? ""
            let subrole = attribute(element, kAXSubroleAttribute) as? String ?? ""
            if subrole == "AXSecureTextField" { continue }
            if ["AXButton", "AXCheckBox", "AXRadioButton", "AXPopUpButton"].contains(role),
               (attribute(element, kAXEnabledAttribute) as? Bool) != false {
                let names = [kAXTitleAttribute, kAXDescriptionAttribute, kAXIdentifierAttribute]
                if let label = names.compactMap({ attribute(element, $0) as? String }).first(where: { !$0.isEmpty }) {
                    let identifier = attribute(element, kAXIdentifierAttribute) as? String ?? ""
                    let identity = [id, String(running.processIdentifier), title, path, role, identifier, label]
                    let token = SHA256.hash(data: try JSONEncoder().encode(identity)).prefix(12).map { String(format: "%02x", $0) }.joined()
                    if action == "press", token == args[3] {
                        guard running.isActive, let current = attribute(app, kAXFocusedWindowAttribute), CFEqual(current, window),
                              AXUIElementPerformAction(element, kAXPressAction as CFString) == .success else {
                            throw ReaderError("窗口已改变或控件拒绝点击，请重新检查")
                        }
                        try ChatWindowReader.output(["application": id, "pressed": label])
                        return
                    }
                    controls.append(Button(label: String(label.prefix(150)), control: token))
                }
            }
            if let children = attribute(element, kAXChildrenAttribute) as? [AXUIElement] {
                for (i, child) in children.prefix(500 - visited).enumerated().reversed() { pending.append((child, path + "." + String(i))) }
            }
        }
        if action == "press" { throw ReaderError("控件已经改变，请重新检查应用窗口") }
        struct Inspection: Encodable { let application: String; let window: String; let controls: [Button]; let truncated: Bool }
        try ChatWindowReader.output(Inspection(application: id, window: title, controls: controls, truncated: visited >= 500))
    }
}
