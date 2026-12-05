// Safari 平台容器：使用公开系统 API 配置紧凑原生窗口、检测扩展状态与签名模式并引导启用；网页仅呈现本地多语言指引。
import WebKit
import SafariServices

#if os(iOS)
import UIKit
typealias PlatformViewController = UIViewController
#elseif os(macOS)
import Cocoa
import Security
typealias PlatformViewController = NSViewController
#endif

let extensionBundleIdentifier = "__FLUENTREAD_EXTENSION_BUNDLE_ID__"

// WKUserContentController 强持有 handler；弱转发避免容器控制器与 WebView 形成持有环。
private final class WeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    private weak var delegate: WKScriptMessageHandler?

    init(_ delegate: WKScriptMessageHandler) {
        self.delegate = delegate
        super.init()
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        delegate?.userContentController(userContentController, didReceive: message)
    }
}

class ViewController: PlatformViewController, WKNavigationDelegate, WKScriptMessageHandler {
    @IBOutlet var webView: WKWebView!

    #if os(macOS)
    private static let defaultWindowSize = NSSize(width: 440, height: 420)
    private static let minimumWindowSize = NSSize(width: 420, height: 380)
    private static let maximumWindowSize = NSSize(width: 540, height: 520)

    private var activeObserver: NSObjectProtocol?
    private var pageLoaded = false
    private var didConfigureWindow = false
    private lazy var signingMode: String = detectBuildSigningMode()
    private lazy var inHiddenPath: Bool = isRunningFromHiddenOrBuildPath()

    private static var canvasBackgroundColor: NSColor {
        NSColor(name: nil) { appearance in
            let isDark = appearance.bestMatch(from: [.darkAqua, .aqua]) == .darkAqua
            if isDark {
                return NSColor(srgbRed: 20.0 / 255.0, green: 23.0 / 255.0, blue: 28.0 / 255.0, alpha: 1.0)
            }
            return NSColor(srgbRed: 246.0 / 255.0, green: 247.0 / 255.0, blue: 250.0 / 255.0, alpha: 1.0)
        }
    }
    #elseif os(iOS)
    private static var canvasBackgroundColor: UIColor {
        UIColor { traits in
            if traits.userInterfaceStyle == .dark {
                return UIColor(red: 20.0 / 255.0, green: 23.0 / 255.0, blue: 28.0 / 255.0, alpha: 1.0)
            }
            return UIColor(red: 246.0 / 255.0, green: 247.0 / 255.0, blue: 250.0 / 255.0, alpha: 1.0)
        }
    }

    private var extensionSettingsIdentifier: String? {
        #if targetEnvironment(simulator)
        // iOS 26.2 / 23C52 实测：已注册的无团队扩展仍只打开设置根页，模拟器使用手动路径。
        return nil
        #else
        // 仅使用 Xcode 实际 DEVELOPMENT_TEAM 展开值；不伪造团队，不从此设置签名。
        guard let team = Bundle.main.object(forInfoDictionaryKey: "FluentReadDevelopmentTeam") as? String,
              team.range(of: "^[A-Z0-9]{10}$", options: .regularExpression) != nil else { return nil }
        return "\(extensionBundleIdentifier) (\(team))"
        #endif
    }
    #endif

    override func viewDidLoad() {
        super.viewDidLoad()
        pinWebViewToBounds()
        configureWebViewAppearance()
        webView.navigationDelegate = self
        webView.configuration.userContentController.add(WeakScriptMessageHandler(self), name: "controller")
        #if os(macOS)
        preferredContentSize = Self.defaultWindowSize
        activeObserver = NotificationCenter.default.addObserver(
            forName: NSApplication.didBecomeActiveNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self = self, self.pageLoaded else { return }
            self.refreshMacExtensionState()
        }
        #endif
        webView.loadFileURL(Bundle.main.url(forResource: "Main", withExtension: "html")!, allowingReadAccessTo: Bundle.main.resourceURL!)
    }

    #if os(macOS)
    override func viewWillAppear() {
        super.viewWillAppear()
        configureMacWindowIfNeeded()
    }
    #endif

    deinit {
        webView?.configuration.userContentController.removeScriptMessageHandler(forName: "controller")
        #if os(macOS)
        if let observer = activeObserver {
            NotificationCenter.default.removeObserver(observer)
        }
        #endif
    }

    private func pinWebViewToBounds() {
        guard let webView = webView else { return }
        // 移除 Apple Storyboard 默认 fixedFrame 残留约束，保证任意窗口尺寸下铺满容器。
        let staleConstraints = view.constraints.filter { constraint in
            (constraint.firstItem as AnyObject?) === webView || (constraint.secondItem as AnyObject?) === webView
        }
        if !staleConstraints.isEmpty {
            NSLayoutConstraint.deactivate(staleConstraints)
        }
        webView.translatesAutoresizingMaskIntoConstraints = false
        NSLayoutConstraint.activate([
            webView.topAnchor.constraint(equalTo: view.topAnchor),
            webView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
            webView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
            webView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        ])
    }

    private func configureWebViewAppearance() {
        guard let webView = webView else { return }
        webView.underPageBackgroundColor = Self.canvasBackgroundColor
        #if os(iOS)
        view.backgroundColor = Self.canvasBackgroundColor
        webView.backgroundColor = Self.canvasBackgroundColor
        webView.isOpaque = false
        #endif
    }

    #if os(macOS)
    private func configureMacWindowIfNeeded() {
        guard !didConfigureWindow, let window = view.window else { return }
        didConfigureWindow = true
        window.styleMask.insert([.miniaturizable, .resizable, .fullSizeContentView])
        window.titlebarAppearsTransparent = true
        window.titleVisibility = .hidden
        window.isMovableByWindowBackground = true
        window.backgroundColor = Self.canvasBackgroundColor
        window.minSize = Self.minimumWindowSize
        window.maxSize = Self.maximumWindowSize
        window.setContentSize(Self.defaultWindowSize)
        window.center()
    }

    private func detectBuildSigningMode() -> String {
        var selfCode: SecCode?
        guard SecCodeCopySelf([], &selfCode) == errSecSuccess, let code = selfCode else {
            return "local-unsigned"
        }
        var staticCode: SecStaticCode?
        guard SecCodeCopyStaticCode(code, [], &staticCode) == errSecSuccess, let staticRef = staticCode else {
            return "local-unsigned"
        }
        var infoRef: CFDictionary?
        let status = SecCodeCopySigningInformation(staticRef, SecCSFlags(rawValue: kSecCSSigningInformation), &infoRef)
        guard status == errSecSuccess, let info = infoRef as? [String: Any] else {
            return "local-unsigned"
        }
        let flags = (info[kSecCodeInfoFlags as String] as? UInt32) ?? 0
        let isAdHoc = (flags & SecCodeSignatureFlags.adhoc.rawValue) != 0
        let teamId = info[kSecCodeInfoTeamIdentifier as String] as? String
        if isAdHoc || teamId?.isEmpty != false {
            return "local-unsigned"
        }
        return "signed"
    }

    private func isRunningFromHiddenOrBuildPath() -> Bool {
        let components = (Bundle.main.bundlePath as NSString).pathComponents
        return components.contains { segment in
            (segment.hasPrefix(".") && segment != "." && segment != "..") || segment == "DerivedData"
        }
    }

    private func refreshMacExtensionState() {
        SFSafariExtensionManager.getStateOfSafariExtension(withIdentifier: extensionBundleIdentifier) { [weak self] state, error in
            DispatchQueue.main.async {
                guard let self = self else { return }
                if let state = state, error == nil {
                    self.showGuide(state: state.isEnabled ? "enabled" : "disabled", enabled: state.isEnabled)
                } else {
                    self.showGuide(state: "unregistered", enabled: false)
                }
            }
        }
    }

    private func openSafariApp() {
        guard let safariURL = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.apple.Safari") else { return }
        NSWorkspace.shared.openApplication(at: safariURL, configuration: NSWorkspace.OpenConfiguration(), completionHandler: nil)
    }
    #endif

    private func showGuide(state: String? = nil, enabled: Bool? = nil) {
        let language = Locale.preferredLanguages.first ?? "en"
        let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? ""
        #if os(iOS)
        let platform = "ios"
        let canOpen: Bool
        if #available(iOS 26.2, *) { canOpen = extensionSettingsIdentifier != nil } else { canOpen = false }
        let options: [String: Any] = [
            "state": state ?? "ios-guide",
            "signingMode": "signed",
            "inHiddenPath": false,
        ]
        #else
        let platform = "mac"
        let canOpen = true
        let resolvedState: String
        if let state = state {
            resolvedState = state
        } else if let enabled = enabled {
            resolvedState = enabled ? "enabled" : "disabled"
        } else {
            resolvedState = "checking"
        }
        let options: [String: Any] = [
            "state": resolvedState,
            "signingMode": signingMode,
            "inHiddenPath": inHiddenPath,
        ]
        #endif
        let arguments: [Any] = [platform, language, canOpen, enabled.map { $0 as Any } ?? NSNull(), version, options]
        guard let data = try? JSONSerialization.data(withJSONObject: arguments), let json = String(data: data, encoding: .utf8) else { return }
        webView?.evaluateJavaScript("show(...\(json))")
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        #if os(macOS)
        pageLoaded = true
        showGuide(state: "checking", enabled: nil)
        refreshMacExtensionState()
        #else
        showGuide()
        #endif
    }

    func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(navigationAction.request.url?.isFileURL == true ? .allow : .cancel)
    }

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.frameInfo.isMainFrame, message.frameInfo.request.url?.isFileURL == true,
              let action = message.body as? String else { return }
        switch action {
        case "open-settings":
            #if os(iOS)
            if #available(iOS 26.2, *), let identifier = extensionSettingsIdentifier {
                SFSafariSettings.openExtensionsSettings(forIdentifiers: [identifier]) { [weak self] error in
                    guard error != nil else { return }
                    DispatchQueue.main.async {
                        self?.webView?.evaluateJavaScript("settingsFailed()")
                    }
                }
            }
            #elseif os(macOS)
            // 保留容器窗口，用户在 Safari 启用扩展后切回可自动刷新为就绪态；未注册时自动唤起 Safari 并平静提示。
            SFSafariApplication.showPreferencesForExtension(withIdentifier: extensionBundleIdentifier) { [weak self] error in
                guard error != nil else { return }
                DispatchQueue.main.async {
                    self?.openSafariApp()
                    self?.webView?.evaluateJavaScript("settingsFailed(true)")
                }
            }
            #endif
        case "open-safari":
            #if os(macOS)
            openSafariApp()
            #endif
        default:
            break
        }
    }
}
