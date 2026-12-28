// 共享授权属于弹窗，录音器只借用流；停止源轨后浏览器必须重新询问。
export class CaptureSession {
  private stream?: MediaStream;
  private timer?: ReturnType<typeof setTimeout>;
  private expires = 0;

  constructor(private changed: (active: boolean, interrupted: boolean) => void) {}

  private ended = () => this.close(true);

  private checkExpiry = () => {
    if (this.expires && Date.now() >= this.expires) this.close();
  };

  private clearIdle() {
    clearTimeout(this.timer);
    this.expires = 0;
    document.removeEventListener("visibilitychange", this.checkExpiry);
  }

  borrow() {
    this.checkExpiry();
    this.clearIdle();
    if (this.stream?.getTracks().some(t => t.readyState !== "live")) this.close();
    return this.stream;
  }

  attach(stream: MediaStream) {
    this.stream = stream;
    for (const track of stream.getTracks()) {
      if (track.kind === "video") track.enabled = false;
      track.addEventListener("ended", this.ended);
    }
    this.changed(true, false);
  }

  idle() {
    if (!this.stream) return;
    this.clearIdle();
    this.expires = Date.now() + 60000;
    this.timer = setTimeout(() => this.close(), 60000);
    document.addEventListener("visibilitychange", this.checkExpiry);
  }

  close(interrupted = false) {
    this.clearIdle();
    if (!this.stream) return;
    for (const track of this.stream.getTracks()) {
      track.removeEventListener("ended", this.ended);
      track.stop();
    }
    this.stream = undefined;
    this.changed(false, interrupted);
  }
}
