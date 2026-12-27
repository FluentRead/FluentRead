/**
 * @file scripts/testing/safari-webkit-runner.swift
 *
 * 文件职责：在 macOS 上通过原生离线 WKWebView（与本机 Safari 同源 WebKit2 + JavaScriptCore 引擎）提供无焦点抢占、免 sudo 的 NDJSON 浏览器自动化与像素截图执行器。
 * 主要内容：以 NSApplication.ActivationPolicy.prohibited 启动离屏 NSWindow 与非持久化 WKWebView，支持视口尺寸与浅/深色外观切换、document_start/end WKUserScript 注入、异步 JS 求值、真实 macOS NSEvent 键盘与鼠标事件派发、console/异常/CSP/加载失败诊断采集以及 PNG 截图与区域 RGB 像素采样。
 * 模块边界：本文件仅作为测试底层原生 WebKit 执行器，通过 stdin/stdout NDJSON 协议受 Node 测试脚本驱动，不包含业务断言、HTTP 服务或扩展构建逻辑，且在 stdin 关闭后立即退出以避免残留进程。
 */

import AppKit
import Foundation
import WebKit

private final class OffscreenSafariWebView: WKWebView {
    override var acceptsFirstResponder: Bool { true }
}

private struct RunnerDiagnostics {
    var consoleErrors: [[String: Any]] = []
    var pageErrors: [[String: Any]] = []
    var unhandledRejections: [[String: Any]] = []
    var cspViolations: [[String: Any]] = []
    var failedLoads: [[String: Any]] = []
    var containerMessages: [Any] = []

    mutating func clear() {
        consoleErrors.removeAll()
        pageErrors.removeAll()
        unhandledRejections.removeAll()
        cspViolations.removeAll()
        failedLoads.removeAll()
        containerMessages.removeAll()
    }

    func toDictionary() -> [String: Any] {
        [
            "consoleErrors": consoleErrors,
            "pageErrors": pageErrors,
            "unhandledRejections": unhandledRejections,
            "cspViolations": cspViolations,
            "failedLoads": failedLoads,
            "containerMessages": containerMessages,
        ]
    }
}

private let DIAGNOSTIC_BOOTSTRAP_SCRIPT = """
(() => {
  if (window.__webkitHarnessBootstrapped) return;
  window.__webkitHarnessBootstrapped = true;

  const postLog = (kind, payload) => {
    try {
      window.webkit?.messageHandlers?.__webkitHarnessLog?.postMessage({ kind, payload });
    } catch (_) {}
  };

  const formatArg = (arg) => {
    if (typeof arg === 'string') return arg;
    if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
    try { return JSON.stringify(arg); } catch (_) { return String(arg); }
  };

  const originalConsoleError = console.error ? console.error.bind(console) : null;
  console.error = (...args) => {
    postLog('consoleError', { message: args.map(formatArg).join(' ') });
    if (originalConsoleError) originalConsoleError(...args);
  };

  window.addEventListener('error', (event) => {
    postLog('pageError', {
      message: String(event.message || event.error?.message || 'Script error'),
      filename: String(event.filename || ''),
      lineno: Number(event.lineno || 0),
      colno: Number(event.colno || 0),
    });
  }, true);

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    const message = reason instanceof Error
      ? `${reason.name}: ${reason.message}`
      : formatArg(reason);
    postLog('unhandledRejection', { message });
  }, true);

  document.addEventListener('securitypolicyviolation', (event) => {
    postLog('cspViolation', {
      violatedDirective: String(event.violatedDirective || ''),
      effectiveDirective: String(event.effectiveDirective || ''),
      blockedURI: String(event.blockedURI || ''),
      sourceFile: String(event.sourceFile || ''),
      lineNumber: Number(event.lineNumber || 0),
    });
  }, true);

  // 记录测试进程中创建的 ShadowRoot（含 closed 模式），仅用于自动化观测真实扩展 Shadow UI，不改写业务行为。
  const shadowRoots = new WeakMap();
  const originalAttachShadow = Element.prototype.attachShadow;
  if (typeof originalAttachShadow === 'function') {
    Element.prototype.attachShadow = function(init) {
      const root = originalAttachShadow.call(this, init);
      try { shadowRoots.set(this, root); } catch (_) {}
      return root;
    };
  }
  window.__webkitHarnessGetShadowRoot = (host) => {
    if (!host) return null;
    return host.shadowRoot || shadowRoots.get(host) || null;
  };
})();
"""

@MainActor
private final class SafariWebKitRunner: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    private var window: NSWindow
    private var webView: OffscreenSafariWebView
    private var diagnostics = RunnerDiagnostics()
    private var pendingLoadCompletion: ((Result<Void, Error>) -> Void)?
    private var pendingLoadTimeout: DispatchWorkItem?
    private var currentWidth: CGFloat = 440
    private var currentHeight: CGFloat = 420
    private var lastEventNumber: Int = 1

    private static func makeHiddenWindowRect(width: CGFloat, height: CGFloat) -> NSRect {
        // 落在主屏有效坐标系内以保持 WebKit CVDisplayLink / requestAnimationFrame 正常触发；
        // 配合 .prohibited + alphaValue=0.01 + ignoresMouseEvents=true + orderBack(nil) 实现完全不可见且零焦点抢占。
        let origin = NSScreen.main?.frame.origin ?? .zero
        return NSRect(x: origin.x, y: origin.y, width: width, height: height)
    }

    override init() {
        let initialRect = Self.makeHiddenWindowRect(width: 440, height: 420)
        let win = NSWindow(
            contentRect: initialRect,
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        win.isOpaque = false
        win.backgroundColor = .clear
        win.alphaValue = 0.01
        win.hasShadow = false
        win.ignoresMouseEvents = true
        win.acceptsMouseMovedEvents = true
        win.collectionBehavior = [.stationary, .ignoresCycle]
        win.appearance = NSAppearance(named: .aqua)

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let wv = OffscreenSafariWebView(frame: NSRect(origin: .zero, size: initialRect.size), configuration: config)
        self.window = win
        self.webView = wv

        super.init()

        rebuildWebView(width: 440, height: 420, appearance: "light", userScripts: [])
        self.window.orderBack(nil)
    }

    private func rebuildWebView(
        width: CGFloat,
        height: CGFloat,
        appearance: String,
        userScripts: [[String: Any]]
    ) {
        cancelPendingLoad(with: NSError(domain: "SafariWebKitRunner", code: 1, userInfo: [NSLocalizedDescriptionKey: "Navigation cancelled by reconfigure"]))

        webView.navigationDelegate = nil
        webView.configuration.userContentController.removeAllScriptMessageHandlers()
        webView.configuration.userContentController.removeAllUserScripts()
        webView.removeFromSuperview()

        currentWidth = max(120, width)
        currentHeight = max(120, height)
        window.setFrame(Self.makeHiddenWindowRect(width: currentWidth, height: currentHeight), display: false)
        applyAppearance(appearance)

        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        let preferences = WKWebpagePreferences()
        preferences.allowsContentJavaScript = true
        config.defaultWebpagePreferences = preferences

        let controller = WKUserContentController()
        controller.add(self, name: "__webkitHarnessLog")
        controller.add(self, name: "controller")
        controller.addUserScript(WKUserScript(
            source: DIAGNOSTIC_BOOTSTRAP_SCRIPT,
            injectionTime: .atDocumentStart,
            forMainFrameOnly: false
        ))

        for scriptSpec in userScripts {
            guard let source = scriptSpec["source"] as? String else { continue }
            let timeStr = (scriptSpec["injectionTime"] as? String) ?? "start"
            let injectionTime: WKUserScriptInjectionTime = (timeStr == "end") ? .atDocumentEnd : .atDocumentStart
            let mainFrameOnly = (scriptSpec["mainFrameOnly"] as? Bool) ?? true
            controller.addUserScript(WKUserScript(
                source: source,
                injectionTime: injectionTime,
                forMainFrameOnly: mainFrameOnly
            ))
        }
        config.userContentController = controller

        let wv = OffscreenSafariWebView(
            frame: NSRect(x: 0, y: 0, width: currentWidth, height: currentHeight),
            configuration: config
        )
        wv.navigationDelegate = self
        wv.setValue(false, forKey: "drawsBackground")
        window.contentView = wv
        window.orderBack(nil)
        window.makeFirstResponder(wv)
        self.webView = wv
    }

    private func applyAppearance(_ name: String) {
        let appearanceName: NSAppearance.Name = (name.lowercased() == "dark") ? .darkAqua : .aqua
        window.appearance = NSAppearance(named: appearanceName)
    }

    private func sendResponse(_ payload: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
              let line = String(data: data, encoding: .utf8) else {
            return
        }
        FileHandle.standardOutput.write(Data((line + "\n").utf8))
        fflush(stdout)
    }

    private func sendOk(id: Any, result: Any = NSNull()) {
        sendResponse(["id": id, "ok": true, "result": result])
    }

    private func sendError(id: Any, message: String) {
        sendResponse(["id": id, "ok": false, "error": message])
    }

    func handleCommand(_ command: [String: Any]) {
        let id: Any = command["id"] ?? NSNull()
        guard let action = command["action"] as? String else {
            sendError(id: id, message: "Missing command action")
            return
        }

        switch action {
        case "configure":
            let width = CGFloat((command["width"] as? NSNumber)?.doubleValue ?? Double(currentWidth))
            let height = CGFloat((command["height"] as? NSNumber)?.doubleValue ?? Double(currentHeight))
            let appearance = (command["appearance"] as? String) ?? "light"
            let userScripts = (command["userScripts"] as? [[String: Any]]) ?? []
            if (command["clearDiagnostics"] as? Bool) ?? true {
                diagnostics.clear()
            }
            rebuildWebView(width: width, height: height, appearance: appearance, userScripts: userScripts)
            sendOk(id: id, result: ["width": currentWidth, "height": currentHeight, "appearance": appearance])

        case "resize":
            let width = CGFloat((command["width"] as? NSNumber)?.doubleValue ?? Double(currentWidth))
            let height = CGFloat((command["height"] as? NSNumber)?.doubleValue ?? Double(currentHeight))
            currentWidth = max(120, width)
            currentHeight = max(120, height)
            window.setFrame(Self.makeHiddenWindowRect(width: currentWidth, height: currentHeight), display: true)
            webView.frame = NSRect(x: 0, y: 0, width: currentWidth, height: currentHeight)
            if let appearance = command["appearance"] as? String {
                applyAppearance(appearance)
            }
            window.orderBack(nil)
            sendOk(id: id, result: ["width": currentWidth, "height": currentHeight])

        case "load":
            let timeoutMs = (command["timeoutMs"] as? NSNumber)?.doubleValue ?? 15000
            if (command["clearDiagnostics"] as? Bool) ?? false {
                diagnostics.clear()
            }
            beginLoad(id: id, timeoutMs: timeoutMs) {
                if let urlStr = command["url"] as? String, let url = URL(string: urlStr) {
                    var req = URLRequest(url: url)
                    req.cachePolicy = .reloadIgnoringLocalCacheData
                    self.webView.load(req)
                } else if let html = command["html"] as? String {
                    let baseURL = (command["baseURL"] as? String).flatMap { URL(string: $0) }
                    self.webView.loadHTMLString(html, baseURL: baseURL)
                } else {
                    self.cancelPendingLoad(with: NSError(
                        domain: "SafariWebKitRunner",
                        code: 2,
                        userInfo: [NSLocalizedDescriptionKey: "load requires url or html"]
                    ))
                }
            }

        case "eval":
            guard let script = command["script"] as? String else {
                sendError(id: id, message: "eval requires script")
                return
            }
            let args = (command["args"] as? [String: Any]) ?? [:]
            let wrapped = """
            const __res = await (async () => {
            \(script)
            })();
            return __res === undefined ? "__UNDEFINED__" : JSON.stringify(__res);
            """
            webView.callAsyncJavaScript(wrapped, arguments: args, in: nil, in: .page) { result in
                Task { @MainActor in
                    switch result {
                    case .failure(let error):
                        self.sendError(id: id, message: error.localizedDescription)
                    case .success(let value):
                        if let str = value as? String {
                            if str == "__UNDEFINED__" {
                                self.sendOk(id: id, result: NSNull())
                            } else if let data = str.data(using: .utf8),
                                      let decoded = try? JSONSerialization.jsonObject(with: data, options: [.fragmentsAllowed]) {
                                self.sendOk(id: id, result: decoded)
                            } else {
                                self.sendOk(id: id, result: str)
                            }
                        } else if JSONSerialization.isValidJSONObject(["v": value]) {
                            self.sendOk(id: id, result: value)
                        } else {
                            self.sendOk(id: id, result: NSNull())
                        }
                    }
                }
            }

        case "dispatchKey":
            handleDispatchKey(id: id, command: command)

        case "dispatchMouse":
            handleDispatchMouse(id: id, command: command)

        case "snapshot":
            handleSnapshot(id: id, command: command)

        case "getDiagnostics":
            let dict = diagnostics.toDictionary()
            if (command["clear"] as? Bool) ?? false {
                diagnostics.clear()
            }
            sendOk(id: id, result: dict)

        case "clearDiagnostics":
            diagnostics.clear()
            sendOk(id: id, result: true)

        case "quit":
            sendOk(id: id, result: true)
            DispatchQueue.main.async {
                exit(0)
            }

        default:
            sendError(id: id, message: "Unknown action: \(action)")
        }
    }

    private func beginLoad(id: Any, timeoutMs: Double, start: () -> Void) {
        cancelPendingLoad(with: NSError(domain: "SafariWebKitRunner", code: 3, userInfo: [NSLocalizedDescriptionKey: "Superseded by newer load"]))

        let timeoutWork = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.completePendingLoad(with: .failure(NSError(
                domain: "SafariWebKitRunner",
                code: 4,
                userInfo: [NSLocalizedDescriptionKey: "Page load timed out after \(Int(timeoutMs))ms"]
            )))
        }
        pendingLoadTimeout = timeoutWork
        pendingLoadCompletion = { [weak self] result in
            guard let self = self else { return }
            switch result {
            case .success:
                self.window.makeFirstResponder(self.webView)
                self.sendOk(id: id, result: ["url": self.webView.url?.absoluteString ?? ""])
            case .failure(let error):
                self.sendError(id: id, message: error.localizedDescription)
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + .milliseconds(Int(timeoutMs)), execute: timeoutWork)
        start()
    }

    private func completePendingLoad(with result: Result<Void, Error>) {
        pendingLoadTimeout?.cancel()
        pendingLoadTimeout = nil
        let completion = pendingLoadCompletion
        pendingLoadCompletion = nil
        completion?(result)
    }

    private func cancelPendingLoad(with error: Error) {
        if pendingLoadCompletion != nil {
            completePendingLoad(with: .failure(error))
        }
    }

    private func parseModifiers(_ raw: [String]?) -> NSEvent.ModifierFlags {
        var flags: NSEvent.ModifierFlags = []
        for mod in raw ?? [] {
            switch mod.lowercased() {
            case "control", "ctrl": flags.insert(.control)
            case "option", "alt": flags.insert(.option)
            case "shift": flags.insert(.shift)
            case "command", "meta", "cmd": flags.insert(.command)
            default: break
            }
        }
        return flags
    }

    private func handleDispatchKey(id: Any, command: [String: Any]) {
        let typeStr = (command["type"] as? String) ?? "keyDown"
        let keyCode = UInt16((command["keyCode"] as? NSNumber)?.intValue ?? 0)
        let characters = (command["characters"] as? String) ?? ""
        let charactersIgnoringModifiers = (command["charactersIgnoringModifiers"] as? String) ?? characters
        let modifiers = parseModifiers(command["modifiers"] as? [String])
        let isRepeat = (command["isRepeat"] as? Bool) ?? false

        let eventType: NSEvent.EventType
        switch typeStr {
        case "keyDown": eventType = .keyDown
        case "keyUp": eventType = .keyUp
        case "flagsChanged": eventType = .flagsChanged
        default:
            sendError(id: id, message: "Unsupported key event type: \(typeStr)")
            return
        }

        window.makeFirstResponder(webView)
        guard let event = NSEvent.keyEvent(
            with: eventType,
            location: NSPoint(x: currentWidth / 2, y: currentHeight / 2),
            modifierFlags: modifiers,
            timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: window.windowNumber,
            context: nil,
            characters: characters,
            charactersIgnoringModifiers: charactersIgnoringModifiers,
            isARepeat: isRepeat,
            keyCode: keyCode
        ) else {
            sendError(id: id, message: "Failed to construct NSEvent.keyEvent")
            return
        }

        switch eventType {
        case .keyDown: webView.keyDown(with: event)
        case .keyUp: webView.keyUp(with: event)
        case .flagsChanged: webView.flagsChanged(with: event)
        default: break
        }
        sendOk(id: id, result: true)
    }

    private func handleDispatchMouse(id: Any, command: [String: Any]) {
        let typeStr = (command["type"] as? String) ?? "move"
        let cssX = CGFloat((command["x"] as? NSNumber)?.doubleValue ?? 0)
        let cssY = CGFloat((command["y"] as? NSNumber)?.doubleValue ?? 0)
        let clickCount = (command["clickCount"] as? NSNumber)?.intValue ?? 1
        let button = (command["button"] as? String) ?? "left"
        let modifiers = parseModifiers(command["modifiers"] as? [String])
        let cocoaPoint = NSPoint(x: cssX, y: max(0, currentHeight - cssY))

        let eventType: NSEvent.EventType
        let isHoverMove = (typeStr == "move")
        switch (typeStr, button) {
        case ("move", _):
            // 离屏且非 keyWindow 时 WKWebView.mouseMoved 会被 AppKit 抑制；
            // 未按下鼠标时派发 pressure=0/clickCount=0 的 leftMouseDragged 会由 WebKit2 合成 buttons=0 的真实可信 pointerover/mouseover/pointerenter/pointermove/mousemove。
            eventType = .leftMouseDragged
        case ("down", "right"): eventType = .rightMouseDown
        case ("up", "right"): eventType = .rightMouseUp
        case ("drag", "right"): eventType = .rightMouseDragged
        case ("down", _): eventType = .leftMouseDown
        case ("up", _): eventType = .leftMouseUp
        case ("drag", _): eventType = .leftMouseDragged
        default:
            sendError(id: id, message: "Unsupported mouse event type: \(typeStr)")
            return
        }

        lastEventNumber += 1
        guard let event = NSEvent.mouseEvent(
            with: eventType,
            location: cocoaPoint,
            modifierFlags: modifiers,
            timestamp: ProcessInfo.processInfo.systemUptime,
            windowNumber: window.windowNumber,
            context: nil,
            eventNumber: lastEventNumber,
            clickCount: isHoverMove ? 0 : clickCount,
            pressure: (!isHoverMove && (typeStr == "down" || typeStr == "drag")) ? 1.0 : 0.0
        ) else {
            sendError(id: id, message: "Failed to construct NSEvent.mouseEvent")
            return
        }

        switch eventType {
        case .leftMouseDown: webView.mouseDown(with: event)
        case .leftMouseUp: webView.mouseUp(with: event)
        case .leftMouseDragged: webView.mouseDragged(with: event)
        case .rightMouseDown: webView.rightMouseDown(with: event)
        case .rightMouseUp: webView.rightMouseUp(with: event)
        case .rightMouseDragged: webView.rightMouseDragged(with: event)
        default: break
        }
        sendOk(id: id, result: true)
    }

    private func handleSnapshot(id: Any, command: [String: Any]) {
        let outPath = command["path"] as? String
        let sampleRectDict = command["sampleRect"] as? [String: Any]

        let snapshotConfig = WKSnapshotConfiguration()
        snapshotConfig.rect = NSRect(x: 0, y: 0, width: currentWidth, height: currentHeight)
        snapshotConfig.snapshotWidth = NSNumber(value: Int(currentWidth))

        webView.takeSnapshot(with: snapshotConfig) { [weak self] image, error in
            Task { @MainActor in
                self?.finishSnapshot(
                    id: id,
                    image: image,
                    error: error,
                    outPath: outPath,
                    sampleRect: sampleRectDict
                )
            }
        }
    }

    private func finishSnapshot(
        id: Any,
        image: NSImage?,
        error: Error?,
        outPath: String?,
        sampleRect: [String: Any]?
    ) {
        if let error = error {
            sendError(id: id, message: "takeSnapshot failed: \(error.localizedDescription)")
            return
        }
        guard let image = image,
              let cgImage = image.cgImage(forProposedRect: nil, context: nil, hints: nil) else {
            sendError(id: id, message: "takeSnapshot returned empty image")
            return
        }
        let bitmap = NSBitmapImageRep(cgImage: cgImage)
        if let outPath = outPath {
            guard let pngData = bitmap.representation(using: .png, properties: [:]) else {
                sendError(id: id, message: "Failed to encode PNG")
                return
            }
            let url = URL(fileURLWithPath: outPath)
            do {
                try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
                try pngData.write(to: url)
            } catch {
                sendError(id: id, message: "Failed to write PNG: \(error.localizedDescription)")
                return
            }
        }

        var result: [String: Any] = [
            "width": bitmap.pixelsWide,
            "height": bitmap.pixelsHigh,
            "path": outPath ?? NSNull(),
        ]
        if let rect = sampleRect {
            result["sample"] = computeSnapshotSample(bitmap: bitmap, rect: rect)
        }
        sendOk(id: id, result: result)
    }

    private func computeSnapshotSample(bitmap: NSBitmapImageRep, rect: [String: Any]) -> [String: Any] {
        let scaleX = Double(bitmap.pixelsWide) / Double(currentWidth)
        let scaleY = Double(bitmap.pixelsHigh) / Double(currentHeight)
        let rawX = (rect["x"] as? NSNumber)?.doubleValue ?? 0
        let rawY = (rect["y"] as? NSNumber)?.doubleValue ?? 0
        let rawW = (rect["width"] as? NSNumber)?.doubleValue ?? 1
        let rawH = (rect["height"] as? NSNumber)?.doubleValue ?? 1
        let rx = max(0, Int(floor(rawX * scaleX)))
        let ry = max(0, Int(floor(rawY * scaleY)))
        let rw = max(1, Int(floor(rawW * scaleX)))
        let rh = max(1, Int(floor(rawH * scaleY)))
        let maxX = min(bitmap.pixelsWide - 1, rx + rw - 1)
        let maxY = min(bitmap.pixelsHigh - 1, ry + rh - 1)

        var sumR = 0.0, sumG = 0.0, sumB = 0.0, sumA = 0.0
        var total = 0
        var nonWhite = 0
        let stepX = max(1, (maxX - rx + 1) / 20)
        let stepY = max(1, (maxY - ry + 1) / 10)
        for py in stride(from: ry, through: maxY, by: stepY) {
            for px in stride(from: rx, through: maxX, by: stepX) {
                if let c = bitmap.colorAt(x: px, y: py)?.usingColorSpace(.sRGB) {
                    let r = c.redComponent * 255.0
                    let g = c.greenComponent * 255.0
                    let b = c.blueComponent * 255.0
                    let a = c.alphaComponent
                    sumR += r; sumG += g; sumB += b; sumA += a
                    total += 1
                    if !(r > 242 && g > 242 && b > 242) {
                        nonWhite += 1
                    }
                }
            }
        }

        let cx = min(bitmap.pixelsWide - 1, max(0, (rx + maxX) / 2))
        let cy = min(bitmap.pixelsHigh - 1, max(0, (ry + maxY) / 2))
        let center = bitmap.colorAt(x: cx, y: cy)?.usingColorSpace(.sRGB)
        let denom = Double(total)
        let avgR: Double = total > 0 ? round(sumR / denom) : 0
        let avgG: Double = total > 0 ? round(sumG / denom) : 0
        let avgB: Double = total > 0 ? round(sumB / denom) : 0
        let avgA: Double = total > 0 ? (sumA / denom) : 0
        let centerR: Double = round((center?.redComponent ?? 0) * 255.0)
        let centerG: Double = round((center?.greenComponent ?? 0) * 255.0)
        let centerB: Double = round((center?.blueComponent ?? 0) * 255.0)
        let nonWhiteRatio: Double = total > 0 ? Double(nonWhite) / denom : 0
        return [
            "avgR": avgR,
            "avgG": avgG,
            "avgB": avgB,
            "avgA": avgA,
            "centerR": centerR,
            "centerG": centerG,
            "centerB": centerB,
            "nonWhiteRatio": nonWhiteRatio,
            "sampledPixels": total,
        ]
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        completePendingLoad(with: .success(()))
    }

    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) {
        diagnostics.failedLoads.append([
            "phase": "navigation",
            "url": webView.url?.absoluteString ?? "",
            "message": error.localizedDescription,
        ])
        completePendingLoad(with: .failure(error))
    }

    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) {
        diagnostics.failedLoads.append([
            "phase": "provisional",
            "url": webView.url?.absoluteString ?? "",
            "message": error.localizedDescription,
        ])
        completePendingLoad(with: .failure(error))
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
        diagnostics.failedLoads.append([
            "phase": "processTerminated",
            "url": webView.url?.absoluteString ?? "",
            "message": "WKWebView WebContent process terminated",
        ])
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        if message.name == "controller" {
            diagnostics.containerMessages.append(message.body)
            return
        }
        guard message.name == "__webkitHarnessLog",
              let body = message.body as? [String: Any],
              let kind = body["kind"] as? String else {
            return
        }
        let payload = (body["payload"] as? [String: Any]) ?? ["raw": String(describing: body["payload"] ?? "")]
        switch kind {
        case "consoleError": diagnostics.consoleErrors.append(payload)
        case "pageError": diagnostics.pageErrors.append(payload)
        case "unhandledRejection": diagnostics.unhandledRejections.append(payload)
        case "cspViolation": diagnostics.cspViolations.append(payload)
        default: break
        }
    }
}

@MainActor
private func runMain() {
    let app = NSApplication.shared
    app.setActivationPolicy(.prohibited)

    let runner = SafariWebKitRunner()

    DispatchQueue.global(qos: .userInitiated).async {
        while let line = readLine(strippingNewline: true) {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { continue }
            let rawData = Data(trimmed.utf8)
            DispatchQueue.main.async {
                MainActor.assumeIsolated {
                    guard let json = try? JSONSerialization.jsonObject(with: rawData, options: []),
                          let dict = json as? [String: Any] else {
                        let errLine = "{\"id\":null,\"ok\":false,\"error\":\"Invalid JSON command\"}\n"
                        FileHandle.standardOutput.write(Data(errLine.utf8))
                        fflush(stdout)
                        return
                    }
                    runner.handleCommand(dict)
                }
            }
        }
        DispatchQueue.main.async {
            exit(0)
        }
    }

    app.run()
}

MainActor.assumeIsolated {
    runMain()
}
