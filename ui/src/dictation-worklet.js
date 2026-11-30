class DictationWorklet extends AudioWorkletProcessor {
  frame = new Float32Array(320)
  length = 0
  recording = true

  constructor() {
    super()
    this.port.onmessage = ({ data }) => {
      if (data !== 'flush') return
      this.recording = false
      this.send()
      this.port.postMessage('flushed')
    }
  }

  send() {
    if (!this.length) return
    const samples = this.frame.subarray(0, this.length)
    this.port.postMessage(samples, [samples.buffer])
    this.frame = new Float32Array(320)
    this.length = 0
  }

  process(inputs) {
    if (!this.recording) return false
    const channel = inputs[0]?.[0]
    if (channel) {
      for (const sample of channel) {
        this.frame[this.length++] = sample
        if (this.length === this.frame.length) this.send()
      }
    }
    return true
  }
}

registerProcessor('pult-dictation', DictationWorklet)
