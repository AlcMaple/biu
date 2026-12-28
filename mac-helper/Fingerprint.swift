import AVFoundation
import WebKit

// 原始音频只在进程内和本地 WebKit 之间传递，网页只拿到指纹。
final class Fingerprinter: NSObject, WKNavigationDelegate {
    private let webView: WKWebView
    private let script: String
    private var ready = false
    private var work: [(Data, Int)] = []
    private var busy = false
    var complete: ((Int, String?) -> Void)?

    override init() {
        let config = WKWebViewConfiguration()
        config.websiteDataStore = .nonPersistent()
        webView = WKWebView(frame: .zero, configuration: config)
        let paths = ["afp.wasm", "afp"].compactMap { Bundle.main.url(forResource: $0, withExtension: "js") }
        script = paths.compactMap { try? String(contentsOf: $0, encoding: .utf8) }.joined(separator: "\n") + """
        \nconst raw = Uint8Array.from(atob(input), x => x.charCodeAt(0));
        return await GenerateFP(new Float32Array(raw.buffer));
        """
        super.init()
        webView.navigationDelegate = self
        // 现有 WASM 包装器会动态创建绑定函数。隔离页仅执行包内脚本，不接收远端代码。
        webView.loadHTMLString("<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; script-src 'unsafe-eval'; connect-src 'none'\">", baseURL: nil)
    }

    func webView(_ webView: WKWebView, decidePolicyFor action: WKNavigationAction,
                 decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
        decisionHandler(action.request.url?.absoluteString == "about:blank" ? .allow : .cancel)
    }

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        ready = true
        drain()
    }

    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { complete?(0, nil) }

    func add(_ samples: Data, at second: Int) {
        work.append((samples, second))
        drain()
    }

    private func drain() {
        guard ready, !busy, !work.isEmpty else { return }
        busy = true
        let (input, second) = work.removeFirst()
        webView.callAsyncJavaScript(script, arguments: ["input": input.base64EncodedString()], in: nil, in: .page) {
            [weak self] result in
            guard let self else { return }
            self.busy = false
            let fp = (try? result.get()) as? String
            self.complete?(second, fp)
            self.drain()
        }
    }

    deinit { webView.stopLoading() }
}

private func resample(_ mono: [Float], rate: Double, seconds: Int) -> Data? {
    guard let source = AVAudioFormat(standardFormatWithSampleRate: rate, channels: 1),
          let target = AVAudioFormat(standardFormatWithSampleRate: 8000, channels: 1),
          let converter = AVAudioConverter(from: source, to: target),
          let buffer = AVAudioPCMBuffer(pcmFormat: source, frameCapacity: AVAudioFrameCount(mono.count)),
          let result = AVAudioPCMBuffer(pcmFormat: target, frameCapacity: AVAudioFrameCount(8000 * seconds)),
          let inPtr = buffer.floatChannelData?[0], let outPtr = result.floatChannelData?[0] else { return nil }
    mono.withUnsafeBufferPointer { inPtr.update(from: $0.baseAddress!, count: $0.count) }
    buffer.frameLength = buffer.frameCapacity
    converter.sampleRateConverterQuality = AVAudioQuality.high.rawValue
    var sent = false
    var error: NSError?
    let status = converter.convert(to: result, error: &error) { _, flag in
        if sent { flag.pointee = .endOfStream; return nil }
        sent = true
        flag.pointee = .haveData
        return buffer
    }
    guard status != .error, error == nil, result.frameLength >= 7900 * seconds else { return nil }
    return Data(bytes: outPtr, count: Int(result.frameLength) * MemoryLayout<Float>.stride)
}

enum AudioEvent {
    case listening(Int, Float, Bool)
    case window(Int, Data)
    case finished
    case failed(String)
}

// 采集和销毁共用队列，授权面板晚于「停止」返回时也不会污染下一轮。
final class Sampler {
    private static let queue = DispatchQueue(label: "cn.alcmaple.biu.sampler", qos: .userInitiated)
    private var timer: DispatchSourceTimer?
    private var rate = 0.0
    private var ring: [Float] = []
    private var chunk = [Float](repeating: 0, count: 65536)
    private var began = 0.0
    private var lastReport = -1
    private var next = 3
    private var peak: Float = 0
    private var audible = false
    private var event: ((AudioEvent) -> Void)?
    private var cancelled = false
    private let lock = NSLock()

    func start(_ callback: @escaping (AudioEvent) -> Void) {
        Self.queue.async { [self] in
            guard !lock.withLock({ cancelled }) else { return }
            event = callback
            let status = BiuStart(&rate)
            guard !lock.withLock({ cancelled }) else { return end() }
            guard status == 0 else { return end(.failed(status == -1 ? "permission" : "device")) }
            began = ProcessInfo.processInfo.systemUptime
            let source = DispatchSource.makeTimerSource(queue: Self.queue)
            source.schedule(deadline: .now(), repeating: .milliseconds(50), leeway: .milliseconds(5))
            source.setEventHandler { [weak self] in self?.poll() }
            timer = source
            source.resume()
        }
    }

    func cancel() {
        lock.withLock { cancelled = true }
        Self.queue.async { [self] in end() }
    }

    private func emit(_ data: AudioEvent) {
        guard let event else { return }
        DispatchQueue.main.async { event(data) }
    }

    private func end(_ last: AudioEvent? = nil) {
        guard event != nil else { return }
        timer?.cancel()
        timer = nil
        BiuStop()
        ring.removeAll(keepingCapacity: false)
        chunk.removeAll(keepingCapacity: false)
        if let last { emit(last) }
        event = nil
    }

    private func poll() {
        guard event != nil else { return }
        if lock.withLock({ cancelled }) { return end() }
        let n = chunk.withUnsafeMutableBufferPointer { BiuRead($0.baseAddress, UInt32($0.count)) }
        guard n >= 0 else { return end(.failed("device")) }
        let frame = chunk.prefix(Int(n))
        for sample in frame { peak = max(peak, abs(sample)) }
        audible = audible || peak >= 0.001
        ring.append(contentsOf: frame)
        let limit = Int(rate) * 12
        if ring.count > limit { ring.removeFirst(ring.count - limit) }
        let elapsed = Int(ProcessInfo.processInfo.systemUptime - began)
        if elapsed != lastReport {
            emit(.listening(elapsed, peak, !audible))
            lastReport = elapsed
            peak = 0
        }
        let final = elapsed >= 15
        guard elapsed >= next || final else { return }
        let tick = final ? 15 : next
        let seconds = min(tick, 12)
        if !final && ring.count < Int(rate) * seconds { return }
        next += 3
        if final { BiuStop() }
        if audible {
            let count = Int(rate) * seconds
            guard ring.count >= count - Int(rate * 0.2) else { return end(.failed("device")) }
            var mono = Array(ring.suffix(count))
            if mono.count < count { mono.append(contentsOf: repeatElement(0, count: count - mono.count)) }
            guard let pcm = resample(mono, rate: rate, seconds: seconds) else { return end(.failed("audio")) }
            emit(.window(tick, pcm))
        }
        if final { end(audible ? .finished : .failed("quiet")) }
    }
}
