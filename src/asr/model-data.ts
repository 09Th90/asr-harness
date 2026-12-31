// Generated from dsh-voice-mode asr-host.ts manifest (verified 64-char SHA256).
export interface ModelFileSpec { file: string; sha256: string }
export interface ModelSpec { repo: string; revision?: string; encoder?: string; decoder?: string; joiner?: string; tokens?: string; model?: string; file?: string; finalizePadSec?: number; files: ModelFileSpec[] }
export const MODEL_SPECS = {
  "zh": {
    "repo": "csukuangfj/sherpa-onnx-streaming-zipformer-zh-int8-2025-06-30",
    "encoder": "encoder.int8.onnx",
    "decoder": "decoder.onnx",
    "joiner": "joiner.int8.onnx",
    "tokens": "tokens.txt",
    "finalizePadSec": 0.5,
    "files": [
      {
        "file": "encoder.int8.onnx",
        "sha256": "5ac51e27981bb4dab01bb9be4958453ba50c3b61c063ddda0eab23fd3671aa4f"
      },
      {
        "file": "decoder.onnx",
        "sha256": "06522ad63cec0fdf6809f4e1db9bb4f7d710c34582e3b35db62ac60eccafac7e"
      },
      {
        "file": "joiner.int8.onnx",
        "sha256": "b34584dc6f561089e1d747fedebb3765f2caa72c927ef54d7ca55e5ae40a814b"
      },
      {
        "file": "tokens.txt",
        "sha256": "6193c7ea1c96d0d9a1e9652789b40d13a8a913b434a5451e93158f5a09fd6652"
      }
    ]
  },
  "en": {
    "repo": "csukuangfj/sherpa-onnx-streaming-zipformer-en-kroko-2025-08-06",
    "revision": "572aaf4e2e0c603c3fc2a574d096e755a178faa1",
    "encoder": "encoder.onnx",
    "decoder": "decoder.onnx",
    "joiner": "joiner.onnx",
    "tokens": "tokens.txt",
    "finalizePadSec": 1.5,
    "files": [
      {
        "file": "encoder.onnx",
        "sha256": "d4881c57449d581e0770fd53fa66c2fdc6cd167d92ece7c715e603defc96d9d4"
      },
      {
        "file": "decoder.onnx",
        "sha256": "455ba38466fce8d5a57e7db68a323b684079ca4d9e1dd93a740d9b2429aae3b1"
      },
      {
        "file": "joiner.onnx",
        "sha256": "d406f616736350e2a7df3e39398b78eb2fc1a2ca6973a19d3853fa3227e25b52"
      },
      {
        "file": "tokens.txt",
        "sha256": "396dbeb5f4858875690716084f54e90d339679d0ba3e6b5b584f3d7589254d2d"
      }
    ]
  },
  "vad": {
    "repo": "csukuangfj/vad",
    "file": "silero_vad.onnx",
    "files": [
      {
        "file": "silero_vad.onnx",
        "sha256": "a35ebf52fd3ce5f1469b2a36158dba761bc47b973ea3382b3186ca15b1f5af28"
      }
    ]
  },
  "sense": {
    "repo": "csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17",
    "model": "model.int8.onnx",
    "tokens": "tokens.txt",
    "files": [
      {
        "file": "model.int8.onnx",
        "sha256": "c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51"
      },
      {
        "file": "tokens.txt",
        "sha256": "f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc"
      }
    ]
  }
} as const satisfies Record<string, ModelSpec>
export type ModelKey = 'zh' | 'en' | 'vad' | 'sense'
