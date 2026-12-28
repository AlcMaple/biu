import AppKit
import CryptoKit

private var clock: Double { ProcessInfo.processInfo.systemUptime }

private final class Round {
    let request: Request
    let stream: LocalConnection
    let sampler = Sampler()
    var printer: Fingerprinter?
    var lease = clock + 2
    var deadline = clock + 60
    var seq: Int
    var index = 0
    var state = "等待系统授权"
    var inFlight = 0
    var ended = false

    init(_ request: Request, _ socket: LocalConnection) {
        self.request = request
        stream = socket
        seq = request.seq
    }
}

final class Bridge {
    private let identity: Identity
    private let server = LocalServer()
    private var pairing: (id: String, expires: Double)?
    private var approval: NSAlert?
    private var challenge: (id: String, token: String, expires: Double)?
    private var round: Round?
    private var released: (id: String, token: String?)?
    private var watch: Timer?
    private(set) var ready = false
    var changed: () -> Void = {}
    var active: Bool { round != nil }
    var paired: Bool { identity.peer != nil }
    var status: String {
        if !ready { return "本机端口不可用" }
        if let round { return round.state }
        if pairing != nil { return "等待网页连接" }
        return paired ? "已连接 · 就绪" : "尚未连接"
    }

    init() throws { identity = try Identity() }

    func start() throws {
        try server.listen(status: { [weak self] ok in
            self?.ready = ok
            if !ok { self?.stop("unavailable") }
            self?.changed()
            #if FIXTURE
            if ok, let url = self?.pair() { print(url.absoluteString); fflush(stdout) }
            #endif
        }, handler: { [weak self] bytes, peer in self?.handle(bytes, peer) })
        let timer = Timer(timeInterval: 0.1, repeats: true) { [weak self] _ in self?.expire() }
        RunLoop.main.add(timer, forMode: .common)
        watch = timer
    }

    func pair() -> URL? {
        guard ready, round == nil, approval == nil else { return nil }
        let id = UUID().uuidString
        challenge = nil
        pairing = (id, clock + 120)
        changed()
        return identity.pairURL(id: id)
    }

    func forget() throws {
        pairing = nil
        challenge = nil
        approval?.window.close()
        stop()
        try identity.forget()
        changed()
    }

    private func expire() {
        if let request = pairing, request.expires < clock {
            pairing = nil
            if let alert = approval { NSApp.abortModal(); alert.window.close() }
            changed()
        }
        if let current = round, clock > min(current.deadline, current.lease) { stop("timeout") }
    }

    private func handle(_ body: Data, _ peer: LocalConnection) {
        do {
            expire()
            let req = try Request.verify(body, peer: identity.peer, pairing: pairing?.id)
            func send(_ kind: String, _ data: Object = [:]) throws {
                peer.write(try req.reply(kind, data, key: identity.key))
            }
            switch req.action {
            case "pair":
                guard let client = req.client, round == nil, approval == nil,
                      let invite = pairing, invite.expires > clock else { throw Failure.invalid }
                let code = Identity.checkCode(client, id: req.id)
                #if FIXTURE
                let accepted = true
                #else
                let alert = NSAlert()
                approval = alert
                alert.messageText = "确认连接 Biu 网页版？"
                alert.informativeText = "\(site)\n配对码：\(code)\n请核对网页配对码。连接后，只有点击「系统音频」才会开始识曲。" +
                    (paired ? "\n这会替换原浏览器的连接。" : "")
                alert.addButton(withTitle: "连接")
                alert.addButton(withTitle: "取消")
                NSApp.activate(ignoringOtherApps: true)
                let accepted = alert.runModal() == .alertFirstButtonReturn
                approval = nil
                #endif
                let valid = invite.expires > clock && pairing?.id == req.id && !peer.finished && round == nil
                pairing = nil
                challenge = nil
                defer { changed() }
                guard accepted && valid else { return try send("rejected") }
                do { try identity.bind(client) } catch { return try send("keychain") }
                try send("paired", ["code":code])
            case "prepare":
                guard round == nil, pairing == nil else { return try send("busy") }
                let token = UUID().uuidString
                challenge = (req.id, token, clock + 5)
                try send("ready", ["challenge":token])
            case "start":
                guard round == nil else { return try send("busy") }
                guard let pending = challenge, pending.id == req.id,
                      pending.token == req.challenge, pending.expires > clock else { throw Failure.invalid }
                challenge = nil
                begin(req, peer)
            case "renew", "stop":
                if req.action == "stop", req.id == challenge?.id, req.challenge == challenge?.token {
                    challenge = nil
                    return try send("ok")
                }
                // Fetch 中断和显式停止会竞争，任一先到都只清理自己的轮次。
                if req.action == "stop", released?.id == req.id, released?.token == req.challenge {
                    return try send("ok")
                }
                guard let current = round, current.request.id == req.id,
                      current.request.challenge == req.challenge, req.seq > current.seq else { throw Failure.invalid }
                current.seq = req.seq
                if req.action == "stop" { stop() }
                else { current.lease = clock + 2 }
                try send("ok")
            default: throw Failure.invalid
            }
        } catch { peer.write(Data(), status: "403 Forbidden") }
    }

    private func begin(_ request: Request, _ connection: LocalConnection) {
        let current = Round(request, connection)
        round = current
        changed()
        let cleanup = connection.closed
        connection.closed = { [weak self, weak current] in
            cleanup?()
            if let current, self?.round === current { self?.stop("closed") }
        }
        send("waiting")
        current.sampler.start { [weak self, weak current] event in
            guard let self, let current, self.round === current else { return }
            self.expire()
            guard self.round === current else { return }
            switch event {
            case let .failed(code): self.stop(code)
            case let .listening(elapsed, level, silent):
                if current.printer == nil {
                    current.state = "正在识曲"
                    self.changed()
                    let printer = Fingerprinter()
                    current.printer = printer
                    printer.complete = { [weak self, weak current] second, fp in
                        guard let self, let current, self.round === current else { return }
                        guard let fp, !fp.isEmpty, fp.count <= 32768 else { return self.stop("fingerprint") }
                        current.inFlight -= 1
                        self.send("fingerprint", ["elapsed":second, "audioFP":fp])
                        if current.ended && current.inFlight == 0 { self.stop("done") }
                    }
                }
                self.send("listening", ["elapsed":elapsed, "level":level, "silent":silent])
            case let .window(second, data):
                current.inFlight += 1
                current.printer?.add(data, at: second)
            case .finished:
                current.ended = true
                current.state = "已停止采集 · 正在生成指纹"
                current.deadline = clock + 6
                self.changed()
                self.send("matching")
                if current.inFlight == 0 { self.stop("done") }
            }
        }
    }

    private func send(_ kind: String, _ fields: Object = [:], final: Bool = false) {
        guard let current = round else { return }
        do {
            let bytes = try current.request.reply(kind, fields, key: identity.key, index: current.index)
            current.index += 1
            current.stream.write(bytes, more: !final)
        } catch { current.stream.close() }
    }

    func stop(_ reason: String = "stopped") {
        guard let current = round else { return }
        released = (current.request.id, current.request.challenge)
        current.sampler.cancel()
        current.printer?.complete = nil
        current.printer = nil
        if !current.stream.finished { send(reason, final: true) }
        round = nil
        changed()
    }
}
