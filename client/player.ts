export class AudioPlayer {
  private queue: Array<{ turnId: string; url: string }> = []
  private current: HTMLAudioElement | null = null
  private currentUrl: string | null = null
  activeTurnId: string | null = null
  private cancelled = new Set<string>()

  onPlaybackChange?: (playing: boolean) => void

  setActiveTurn(turnId: string | null): void {
    if (this.activeTurnId !== turnId) this.cancel()
    this.activeTurnId = turnId
  }

  pushAudio(turnId: string, base64: string, mime: string): void {
    if (this.cancelled.has(turnId)) return
    if (this.activeTurnId && turnId !== this.activeTurnId) return
    const bytes = Uint8Array.from(atob(base64), ch => ch.charCodeAt(0))
    const blob = new Blob([bytes], { type: mime })
    const url = URL.createObjectURL(blob)
    this.queue.push({ turnId, url })
    if (!this.current) this.playNext()
  }

  private playNext(): void {
    if (this.queue.length === 0) {
      this.current = null
      if (this.currentUrl) {
        URL.revokeObjectURL(this.currentUrl)
        this.currentUrl = null
      }
      this.onPlaybackChange?.(false)
      return
    }
    const item = this.queue.shift()!
    if (this.cancelled.has(item.turnId)) {
      URL.revokeObjectURL(item.url)
      this.playNext()
      return
    }
    const audio = new Audio(item.url)
    this.current = audio
    this.currentUrl = item.url
    audio.onended = () => {
      URL.revokeObjectURL(item.url)
      if (this.current === audio) {
        this.current = null
        this.currentUrl = null
      }
      this.playNext()
    }
    audio.onerror = () => {
      URL.revokeObjectURL(item.url)
      if (this.current === audio) {
        this.current = null
        this.currentUrl = null
      }
      this.playNext()
    }
    this.onPlaybackChange?.(true)
    audio.play().catch(() => {
      // Autoplay might be blocked before user gesture; try next or clear
      if (this.current === audio) {
        this.current = null
        this.currentUrl = null
      }
      URL.revokeObjectURL(item.url)
      this.playNext()
    })
  }

  isPlaying(): boolean {
    return this.current !== null
  }

  cancel(): void {
    if (this.activeTurnId) this.cancelled.add(this.activeTurnId)
    for (const q of this.queue) URL.revokeObjectURL(q.url)
    this.queue = []
    if (this.current) {
      try { this.current.pause() } catch { /* ignore */ }
      try { this.current.removeAttribute('src') } catch { /* ignore */ }
      this.current = null
    }
    if (this.currentUrl) {
      URL.revokeObjectURL(this.currentUrl)
      this.currentUrl = null
    }
    this.onPlaybackChange?.(false)
  }

  playBase64Once(base64: string, mime: string): void {
    const bytes = Uint8Array.from(atob(base64), ch => ch.charCodeAt(0))
    const url = URL.createObjectURL(new Blob([bytes], { type: mime }))
    const a = new Audio(url)
    a.onended = () => URL.revokeObjectURL(url)
    a.onerror = () => URL.revokeObjectURL(url)
    void a.play().catch(() => URL.revokeObjectURL(url))
  }

  playChime(): void {
    try {
      const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext
      const ctx = new Ctx()
      const osc = ctx.createOscillator()
      const gain = ctx.createGain()
      osc.type = 'sine'
      osc.frequency.setValueAtTime(880, ctx.currentTime)
      gain.gain.setValueAtTime(0.08, ctx.currentTime)
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.35)
      osc.connect(gain)
      gain.connect(ctx.destination)
      osc.start()
      osc.stop(ctx.currentTime + 0.36)
      osc.onended = () => void ctx.close().catch(() => undefined)
    } catch {
      // audio context unavailable; ignore chime failure
    }
  }
}
