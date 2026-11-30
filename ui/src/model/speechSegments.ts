const SAMPLE_RATE = 16_000
const MAX_RECORDING = 120 * SAMPLE_RATE
const MAX_PHRASE = 5 * SAMPLE_RATE
const PAUSE = SAMPLE_RATE / 2
const PRE_ROLL = SAMPLE_RATE / 5
const MIN_AUDIO = SAMPLE_RATE / 10

/** Groups 16 kHz microphone frames into phrases. Audio is handed off once, in order. */
export class SpeechSegments {
  private frames: Float32Array[] = []
  private length = 0
  private quiet = 0
  private recordingLength = 0
  private speaking = false

  push(frame: Float32Array): Float32Array | undefined {
    const remaining = MAX_RECORDING - this.recordingLength
    if (remaining <= 0 || !frame.length) return
    const samples = frame.subarray(0, remaining)
    this.recordingLength += samples.length
    this.frames.push(samples)
    this.length += samples.length
    let energy = 0
    for (const sample of samples) energy += sample * sample
    if (energy / samples.length >= (this.speaking ? 0.000009 : 0.000036)) {
      this.speaking = true
      this.quiet = 0
    } else {
      this.quiet += samples.length
    }
    if (!this.speaking) {
      // Keep the quiet lead-in so the first syllable survives voice detection.
      while (this.length - this.frames[0].length >= PRE_ROLL) this.length -= this.frames.shift()!.length
      return
    }
    if (this.quiet >= PAUSE || this.length >= MAX_PHRASE || this.recordingLength === MAX_RECORDING) return this.finish()
  }

  finish(): Float32Array | undefined {
    const samples = this.speaking && this.length >= MIN_AUDIO ? new Float32Array(this.length) : undefined
    if (samples) {
      let offset = 0
      for (const frame of this.frames) {
        samples.set(frame, offset)
        offset += frame.length
      }
    }
    this.frames = []
    this.length = 0
    this.quiet = 0
    this.speaking = false
    return samples
  }
}
