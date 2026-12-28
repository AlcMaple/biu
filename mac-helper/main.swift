import AppKit
import ServiceManagement

final class MenuApp: NSObject, NSApplicationDelegate {
    private let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    private var bridge: Bridge?
    private let menu = NSMenu()
    private let state = NSMenuItem(title: "", action: nil, keyEquivalent: "")
    private lazy var connect = button("连接 Biu 网页版…", #selector(link))
    private lazy var stop = button("停止识曲", #selector(cancel))
    private lazy var revoke = button("解除配对", #selector(forget))
    private lazy var login = button("登录时启动", #selector(launchAtLogin))

    private func button(_ title: String, _ action: Selector) -> NSMenuItem {
        let entry = NSMenuItem(title: title, action: action, keyEquivalent: "")
        entry.target = self
        return entry
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        #if !FIXTURE
        menu.autoenablesItems = false
        state.isEnabled = false
        menu.items = [state, stop, .separator(), connect, revoke, login, .separator(), button("退出识曲助手", #selector(quit))]
        item.menu = menu
        #endif
        do {
            let service = try Bridge()
            self.bridge = service
            service.changed = { [weak self] in self?.refresh() }
            try service.start()
            refresh()
        } catch {
            errorMessage("启动失败，请检查钥匙串和本机端口后重新打开。")
            NSApp.terminate(nil)
        }
        let center = NSWorkspace.shared.notificationCenter
        for event in [NSWorkspace.willSleepNotification, NSWorkspace.sessionDidResignActiveNotification] {
            center.addObserver(self, selector: #selector(cancel), name: event, object: nil)
        }
    }

    private func refresh() {
        guard let bridge else { return }
        let symbol = bridge.active ? "stop.circle.fill" : "waveform.circle"
        let image = NSImage(systemSymbolName: symbol, accessibilityDescription: "Biu Mac 识曲助手")
        image?.isTemplate = true
        item.button?.image = image
        item.button?.contentTintColor = bridge.active ? .systemGreen : nil
        item.button?.toolTip = "Biu Mac 识曲助手 · " + bridge.status
        state.title = "Biu · " + bridge.status
        connect.isEnabled = bridge.ready && !bridge.active
        stop.isHidden = !bridge.active
        revoke.isHidden = !bridge.paired
        login.state = SMAppService.mainApp.status == .enabled ? .on : .off
    }

    @objc private func link() {
        guard let chrome = NSWorkspace.shared.urlForApplication(withBundleIdentifier: "com.google.Chrome") else {
            return errorMessage("请先安装 Google Chrome，再连接 Biu 网页版。")
        }
        guard let url = bridge?.pair() else { return }
        NSWorkspace.shared.open([url], withApplicationAt: chrome, configuration: NSWorkspace.OpenConfiguration()) {
            [weak self] _, failure in
            if failure != nil {
                DispatchQueue.main.async { self?.errorMessage("打开 Chrome 失败，请重新连接。") }
            }
        }
    }
    @objc private func cancel() { bridge?.stop() }
    @objc private func forget() {
        do { try bridge?.forget() } catch { errorMessage("钥匙串中的配对信息未能删除，请解锁后重试。") }
    }
    @objc private func launchAtLogin() {
        do {
            let service = SMAppService.mainApp
            switch service.status {
            case .enabled: try service.unregister()
            case .requiresApproval: SMAppService.openSystemSettingsLoginItems()
            default: try service.register()
            }
        } catch { errorMessage("请先将助手移入「应用程序」，再到系统设置检查登录项。") }
        refresh()
    }
    @objc private func quit() { NSApp.terminate(nil) }
    func applicationWillTerminate(_ notification: Notification) { bridge?.stop() }

    private func errorMessage(_ text: String) {
        let alert = NSAlert()
        alert.messageText = "Biu Mac 识曲助手"
        alert.informativeText = text
        alert.runModal()
    }
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = MenuApp()
app.delegate = delegate
app.run()
