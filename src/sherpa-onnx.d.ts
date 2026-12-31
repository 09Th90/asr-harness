declare module 'sherpa-onnx' {
  const sherpa: Record<string, unknown> & {
    createOnlineRecognizer(config: Record<string, unknown>): unknown
    createOfflineRecognizer(config: Record<string, unknown>): unknown
    createVad(config: Record<string, unknown>): unknown
  }
  export default sherpa
}
