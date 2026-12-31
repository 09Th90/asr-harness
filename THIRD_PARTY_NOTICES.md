# Third-Party Notices

本项目参考并代码级抽取、改造了以下开源项目与 npm 包的实现。本项目仅在本地独立运行，不修改也不依赖这些上游仓库的源码或运行时。

## 1. dsh-voice-mode (MIT)

- 上游路径 / 名称：`dsh-voice-mode`（GitHub: `qishuilalala/dsh-voice-of-mode` 谱系）
- 许可证：MIT License
- 版权声明：`Copyright (c) 2026 dsh-voice-mode contributors`

借鉴/改造的模块：
- `asr-host.ts` 中的流式识别模型配置、参数与固定 SHA256 文件清单（`src/asr/model-data.ts`）。
- `asr-child.ts`、`asr-child-client.ts`、`sense-worker.ts` 中的独立 ASR 子进程隔离、IPC 监督与 SenseVoice worker 线程定稿架构（`src/asr/local-child.ts`、`src/asr/local-client.ts`、`src/asr/sense-worker.ts`）。
- `models.ts` 与模型完整性校验逻辑：SHA256 校验、`.part` 断点续传、镜像回退与域名白名单（`src/asr/model-download.ts`）。
- `asr-replacements.ts` 的词表替换规则（`src/asr/replacements.ts`）。
- `tts-queue.ts` 的 TtsEngine / 队列 / epoch 代际取消设计（`src/tts/types.ts`、`src/tts/queue.ts`）。
- Edge TTS 引擎封装与错误/打断清理逻辑（`src/tts/edge.ts`）。
- 浏览器 AudioWorklet 16kHz 采集、原生 AEC 与预录环打断抢救设计思路（`client/capture.ts`、`client/capture-worklet.js`、`client/main.ts`）。

## 2. dsh-ears (MIT)

- 上游路径 / 名称：`dsh-ears`（GitHub: `WizisCool/dsh-ears`；其 MiMo 适配器上游谱系含 `dsh-uit`）
- 许可证：MIT License
- 版权声明：`Copyright (c) 2026 JUNZE`

借鉴/改造的模块：
- `src/asr/openai-compatible.ts`：OpenAI 兼容 `/audio/transcriptions` 多后端适配器（`src/asr/openai-compat.ts`）。
- `src/asr/dashscope-asr.ts`：百炼 DashScope 同步多模态 ASR 协议、请求构造与返回解析、空音频判定（`src/asr/dashscope.ts`）。
- `src/asr/mimo-asr.ts`（上游 dsh-uit）：小米 MiMo ASR 请求/端点/解析（`src/asr/mimo.ts`）。
- `src/asr/transport.ts`：有界响应读取、超时与链接 AbortSignal（`src/asr/transport.ts`、`src/transport-http.ts`）。
- `src/polish/prompts.ts` 与 `src/polish/service.ts`：口述 LLM 润色提示词核心规则与超时回退原文策略（`src/polish/polish.ts`）。

上述两个上游项目适用以下 MIT License 条款：

```
MIT License

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 3. 运行时依赖（npm）

| 包 | 版本约束 | 用途 | 许可证 |
| --- | --- | --- | --- |
| `sherpa-onnx` | `2.0.4` | 本地离线流式 zipformer + Silero VAD + SenseVoice 推理（Apache-2.0；权重来自 k2-fsa / sherpa-onnx 社区模型仓库） | Apache-2.0 |
| `msedge-tts` | `2.1.1`（`Copyright (c) 2023 Migushthe2nd`） | Edge 在线语音合成 | MIT |
| `ws` | `^8.18.0` | HTTP 升级 WebSocket 服务 | MIT |
| `zod` | `^3.24.2` | 配置、工具参数与协议 schema 校验 | MIT |

模型权重来源：
- `csukuangfj/sherpa-onnx-streaming-zipformer-zh-int8-2025-06-30`
- `csukuangfj/sherpa-onnx-streaming-zipformer-en-kroko-2025-08-06`
- `csukuangfj/vad`（Silero VAD）
- `csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17`（基于 FunAudioLLM SenseVoice）
