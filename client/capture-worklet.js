// AudioWorklet processor: downsamples AudioContext native rate to 16kHz mono Float32.
class CaptureProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super()
    const opts = (options && options.processorOptions) || {}
    this.inputRate = opts.inputRate || sampleRate || 48000
    this.targetRate = 16000
    this.step = this.inputRate / this.targetRate
    this.pos = 0
    this.out = new Float32Array(3200) // 200ms @16kHz
    this.filled = 0
    this.active = true
    this.port.onmessage = (e) => {
      if (e.data && e.data.type === 'stop') this.active = false
    }
  }

  process(inputs) {
    if (!this.active) return false
    const input = inputs[0]
    if (!input || input.length === 0) return true
    const frames = input[0].length
    let mono = input[0]
    if (input.length > 1) {
      mono = new Float32Array(frames)
      for (let c = 0; c < input.length; c++) {
        const ch = input[c]
        for (let i = 0; i < frames; i++) mono[i] += ch[i] / input.length
      }
    }
    while (this.pos < mono.length - 1) {
      const idx = Math.floor(this.pos)
      const frac = this.pos - idx
      const a = mono[idx]
      const b = idx + 1 < mono.length ? mono[idx + 1] : a
      this.out[this.filled++] = a + (b - a) * frac
      this.pos += this.step
      if (this.filled >= this.out.length) {
        const chunk = this.out.slice(0, this.filled)
        this.port.postMessage(chunk, [chunk.buffer])
        this.out = new Float32Array(3200)
        this.filled = 0
      }
    }
    this.pos -= mono.length
    return true
  }
}

registerProcessor('capture-processor', CaptureProcessor)
