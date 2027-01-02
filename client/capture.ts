export interface MicCaptureOptions {
  onPcm: (chunk: Float32Array) => void
  onState?: (running: boolean, aec: boolean) => void
}

export class MicCapture {
  private ctx: AudioContext | null = null
  private stream: MediaStream | null = null
  private source: MediaStreamAudioSourceNode | null = null
  private node: AudioWorkletNode | null = null
  private silentGain: GainNode | null = null
  running = false
  aecActive = false

  constructor(private readonly opts: MicCaptureOptions) {}

  async start(): Promise<void> {
    if (this.running) return
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('当前浏览器不支持麦克风采集，请用 Chrome / Edge 打开 http://127.0.0.1 页面')
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: { ideal: 1 },
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: false,
      },
    })
    const ctx = new AudioContext()
    await ctx.audioWorklet.addModule('/capture-worklet.js')
    const source = ctx.createMediaStreamSource(stream)
    const node = new AudioWorkletNode(ctx, 'capture-processor', {
      numberOfInputs: 1,
      numberOfOutputs: 1,
      outputChannelCount: [1],
      processorOptions: { inputRate: ctx.sampleRate },
    })
    // Keep processor pulled without audible output via zero-gain node.
    const silentGain = ctx.createGain()
    silentGain.gain.value = 0
    node.connect(silentGain)
    silentGain.connect(ctx.destination)
    source.connect(node)

    const track = stream.getAudioTracks()[0]
    const settings = track?.getSettings?.() || {}
    this.aecActive = settings.echoCancellation !== false
    node.port.onmessage = (ev: MessageEvent<Float32Array>) => {
      const data = ev.data
      if (!(data instanceof Float32Array)) return
      this.opts.onPcm(data)
    }
    this.ctx = ctx
    this.stream = stream
    this.source = source
    this.node = node
    this.silentGain = silentGain
    this.running = true
    this.opts.onState?.(true, this.aecActive)
  }

  stop(): void {
    if (!this.running) return
    this.running = false
    try { this.node?.disconnect() } catch { /* ignore */ }
    try { this.source?.disconnect() } catch { /* ignore */ }
    try { this.silentGain?.disconnect() } catch { /* ignore */ }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop()
    }
    if (this.ctx) {
      void this.ctx.close().catch(() => undefined)
    }
    this.node = null
    this.ctx = null
    this.stream = null
    this.source = null
    this.silentGain = null
    this.opts.onState?.(false, this.aecActive)
  }
}

