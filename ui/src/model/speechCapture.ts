/** Captures mono PCM at the rate required by the local recognition bridge. */
export async function speechCapture(stream: MediaStream, frame: (samples: Float32Array) => void, failed: () => void): Promise<{
  finish(): Promise<void>
  close(): void
}> {
  const context = new AudioContext({ sampleRate: 16_000 })
  try {
    await context.audioWorklet.addModule(new URL('dictation-worklet.js', document.baseURI).href)
    const input = context.createMediaStreamSource(stream)
    const node = new AudioWorkletNode(context, 'pult-dictation', { channelCount: 1, channelCountMode: 'explicit' })
    let flushed: (() => void) | undefined
    node.port.onmessage = ({ data }) => {
      if (data === 'flushed') flushed?.()
      else if (data instanceof Float32Array) frame(data)
    }
    node.onprocessorerror = failed
    input.connect(node)
    // Keep the worklet in the rendering graph. It leaves every output sample silent.
    node.connect(context.destination)
    await context.resume()
    return {
      finish: () => new Promise<void>((resolve) => {
        const timeout = window.setTimeout(() => flushed?.(), 500)
        flushed = () => { clearTimeout(timeout); flushed = undefined; resolve() }
        node.port.postMessage('flush')
      }),
      close: () => {
        flushed?.()
        input.disconnect()
        node.port.close()
        node.disconnect()
        void context.close().catch(() => {})
      },
    }
  } catch (error) {
    void context.close().catch(() => {})
    throw error
  }
}
