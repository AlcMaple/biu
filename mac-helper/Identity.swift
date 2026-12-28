import CryptoKit
import Foundation
import Security

typealias PublicKey = P256.Signing.PublicKey
typealias Signer = P256.Signing.PrivateKey
typealias Object = [String: Any]

struct Envelope: Codable {
    let payload: String
    let signature: Data
}

struct Request: Decodable {
    let v: Int
    let origin, id, action, nonce: String
    let seq: Int
    let time: Double
    let client: Data?
    let challenge: String?

    static func verify(_ data: Data, peer: PublicKey?, pairing: String?) throws -> Request {
        let envelope = try JSONDecoder().decode(Envelope.self, from: data)
        let body = Data(envelope.payload.utf8)
        let msg = try JSONDecoder().decode(Request.self, from: body)
        guard msg.v == 1, msg.origin == site, msg.seq >= 0, msg.seq < 1000,
              UUID(uuidString: msg.id) != nil, UUID(uuidString: msg.nonce) != nil,
              abs(Date().timeIntervalSince1970 - msg.time / 1000) <= 10 else { throw Failure.invalid }
        let key: PublicKey
        if msg.action == "pair" {
            guard msg.id == pairing, let client = msg.client else { throw Failure.invalid }
            key = try PublicKey(x963Representation: client)
        } else {
            guard let peer else { throw Failure.invalid }
            key = peer
        }
        let sig = try P256.Signing.ECDSASignature(rawRepresentation: envelope.signature)
        guard key.isValidSignature(sig, for: body) else { throw Failure.invalid }
        return msg
    }

    func reply(_ kind: String, _ fields: Object, key: Signer, index: Int = 0) throws -> Data {
        let values: Object = ["v":1, "origin":site, "id":id, "nonce":nonce, "seq":seq,
                              "i":index, "kind":kind, "data":fields]
        let data = try JSONSerialization.data(withJSONObject: values)
        let envelope = Envelope(payload: String(decoding: data, as: UTF8.self),
                                signature: try key.signature(for: data).rawRepresentation)
        return try JSONEncoder().encode(envelope)
    }
}

final class Identity {
    let key: Signer
    private(set) var peer: PublicKey?

    private static let query: Object = [
        kSecClass as String: kSecClassGenericPassword,
        kSecAttrService as String: "cn.alcmaple.biu.mac-helper",
        kSecAttrAccount as String: "pairing-v1"
    ]

    init() throws {
        #if FIXTURE
        key = Signer()
        #else
        var query = Self.query
        query[kSecReturnData as String] = true
        var result: CFTypeRef?
        let code = SecItemCopyMatching(query as CFDictionary, &result)
        if code == errSecItemNotFound {
            key = Signer()
        } else if code == errSecSuccess, let data = result as? Data, data.count == 97 {
            key = try Signer(rawRepresentation: Data(data.prefix(32)))
            peer = try PublicKey(x963Representation: Data(data.suffix(65)))
        } else { throw Failure.keychain }
        #endif
    }

    func bind(_ client: Data) throws {
        let next = try PublicKey(x963Representation: client)
        #if !FIXTURE
        var attributes = Self.query
        let credentials = key.rawRepresentation + client
        attributes[kSecAttrAccessible as String] = kSecAttrAccessibleWhenUnlockedThisDeviceOnly
        attributes[kSecValueData as String] = credentials
        var code = SecItemAdd(attributes as CFDictionary, nil)
        if code == errSecDuplicateItem {
            code = SecItemUpdate(Self.query as CFDictionary, [kSecValueData as String:credentials] as CFDictionary)
        }
        guard code == errSecSuccess else { throw Failure.keychain }
        #endif
        peer = next
    }

    func forget() throws {
        #if !FIXTURE
        let status = SecItemDelete(Self.query as CFDictionary)
        guard status == errSecSuccess || status == errSecItemNotFound else { throw Failure.keychain }
        #endif
        peer = nil
    }

    func pairURL(id: String) -> URL {
        let pub = key.publicKey.x963Representation.base64EncodedString()
        return URL(string: site + "/#biu-mac-pair=" + id + "." + pub)!
    }

    static func checkCode(_ client: Data, id: String) -> String {
        let bytes = SHA256.hash(data: Data((id + "." + client.base64EncodedString()).utf8))
        return bytes.prefix(3).map { String(format: "%02X", $0) }.joined()
    }
}
