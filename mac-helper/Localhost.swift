import Foundation
import Network

let site = "https://music.alcmaple.cn"
let localHost = "127.0.0.1:38491"

struct LocalRequest {
    let body: Data

    static func parse(_ bytes: Data) throws -> LocalRequest? {
        guard bytes.count <= 12288 else { throw Failure.invalid }
        guard let split = bytes.range(of: Data("\r\n\r\n".utf8)) else { return nil }
        guard split.lowerBound <= 8192,
              let text = String(data: bytes[..<split.lowerBound], encoding: .ascii) else { throw Failure.invalid }
        let lines = text.components(separatedBy: "\r\n")
        var headers = [String: String]()
        for line in lines.dropFirst() {
            guard let index = line.firstIndex(of: ":") else { throw Failure.invalid }
            let key = line[..<index].lowercased()
            guard headers[key] == nil else { throw Failure.invalid }
            headers[key] = String(line[line.index(after: index)...]).trimmingCharacters(in: .whitespaces)
        }
        guard headers["host"] == localHost, headers["origin"] == site,
              headers["transfer-encoding"] == nil, headers["cookie"] == nil else { throw Failure.invalid }
        let body = bytes.subdata(in: split.upperBound..<bytes.endIndex)
        if lines.first == "OPTIONS /v1 HTTP/1.1", headers["access-control-request-method"] == "POST",
           body.isEmpty { return LocalRequest(body: Data()) }
        guard lines.first == "POST /v1 HTTP/1.1",
              headers["content-type"]?.lowercased() == "application/json",
              let length = Int(headers["content-length"] ?? ""), (1...4096).contains(length),
              body.count <= length else { throw Failure.invalid }
        return body.count == length ? LocalRequest(body: body) : nil
    }
}

enum Failure: Error { case invalid, keychain }

final class LocalConnection {
    let id = UUID()
    var closed: (() -> Void)?
    private let channel: NWConnection
    private var request = Data()
    private var responded = false
    private var receiving = true
    private(set) var finished = false

    init(_ connection: NWConnection) { channel = connection }

    func run(_ handler: @escaping (Data, LocalConnection) -> Void) {
        channel.stateUpdateHandler = { [weak self] state in
            switch state {
            case .failed, .cancelled: self?.close()
            default: break
            }
        }
        channel.start(queue: .main)
        DispatchQueue.main.asyncAfter(deadline: .now() + 4) { [weak self] in
            if self?.receiving == true { self?.close() }
        }
        receive(handler)
    }

    private func receive(_ handler: @escaping (Data, LocalConnection) -> Void) {
        channel.receive(minimumIncompleteLength: 1, maximumLength: 12289) { [weak self] bytes, _, done, error in
            guard let self, !self.finished else { return }
            guard !done, error == nil, self.receiving, let bytes else { return self.close() }
            self.request.append(bytes)
            do {
                guard let req = try LocalRequest.parse(self.request) else { return self.receive(handler) }
                self.receiving = false
                if req.body.isEmpty { return self.write(Data(), status: "204 No Content") }
                // 在浏览器中止 Fetch 时立即收到 EOF，不等租期到期。
                self.receive(handler)
                handler(req.body, self)
            } catch {
                self.write(Data(), status: "403 Forbidden", cors: false)
            }
        }
    }

    func write(_ data: Data, status: String = "200 OK", cors: Bool = true, more: Bool = false) {
        guard !finished else { return }
        var packet = Data()
        if !responded {
            responded = true
            var headers = ["HTTP/1.1 " + status, "Connection: close", "Cache-Control: no-store",
                           "X-Content-Type-Options: nosniff", "Content-Type: application/x-ndjson"]
            if cors {
                headers += ["Access-Control-Allow-Origin: " + site, "Vary: Origin",
                            "Access-Control-Allow-Methods: POST", "Access-Control-Allow-Headers: Content-Type",
                            "Access-Control-Allow-Private-Network: true", "Access-Control-Max-Age: 300"]
            }
            packet.append(Data((headers.joined(separator: "\r\n") + "\r\n\r\n").utf8))
        }
        packet.append(data)
        if !data.isEmpty { packet.append(10) }
        channel.send(content: packet, completion: .contentProcessed { [weak self] error in
            if !more || error != nil { self?.close() }
        })
    }

    func close() {
        guard !finished else { return }
        finished = true
        channel.cancel()
        closed?()
        closed = nil
    }
}

final class LocalServer {
    private var listener: NWListener?
    private var connections = [UUID: LocalConnection]()

    func listen(status: @escaping (Bool) -> Void, handler: @escaping (Data, LocalConnection) -> Void) throws {
        let params = NWParameters.tcp
        params.requiredLocalEndpoint = .hostPort(host: "127.0.0.1", port: 38491)
        let server = try NWListener(using: params)
        server.stateUpdateHandler = { state in
            switch state {
            case .ready: status(true)
            case .failed, .cancelled: status(false)
            default: break
            }
        }
        server.newConnectionHandler = { [weak self] channel in
            guard let self, self.connections.count < 16,
                  case let .hostPort(host, _) = channel.endpoint, host == NWEndpoint.Host("127.0.0.1")
                  else { channel.cancel(); return }
            let peer = LocalConnection(channel)
            self.connections[peer.id] = peer
            let id = peer.id
            peer.closed = { [weak self] in self?.connections[id] = nil }
            peer.run(handler)
        }
        listener = server
        server.start(queue: .main)
    }
}
