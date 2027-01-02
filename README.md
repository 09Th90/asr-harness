# ASR Harness 语音助手

独立的「ASR + 自建 Agent Loop + TTS 语音朗读」语音 Agent，支持本地与云端多语音识别/合成后端、多语言上下文断句、整片离线转录与完全可替换的本地模型。

## 快速开始

环境要求：Node.js ≥ 22.19、pnpm，浏览器使用最新版 Edge 或 Chrome。

```powershell
pnpm install
pnpm run build
pnpm start
```

也可双击根目录 `启动语音助手.cmd`。启动后终端会打印带本次随机令牌的本地地址：`http://127.0.0.1:17931/?token=...`，页面会自动打开。

首次使用本地模型时会自动下载到项目内 `models/` 目录并做 SHA256 校验，也可手动预下载：

```powershell
pnpm run prefetch -- --mirror --sense
pnpm run prefetch -- --whisper base
pnpm run prefetch -- --vits --kokoro
```

## 配置与数据

- 普通设置保存在 `data/settings.json`，密钥保存在 `data/secrets.json`（仅当前用户可读写，接口只返回掩码）。
- 支持 `.env` 或环境变量覆盖设置，参考 `.env.example`。
- 所有运行数据、模型缓存、依赖（含 `ffmpeg-static` 与本地 Whisper 绑定）都位于项目目录内，不依赖项目外路径或工具。
- 设置页可配置工作区根目录；工具文件访问限制在该目录内，默认使用项目内工作区。

## 语音识别（ASR）

`AsrService` 独立负责收音、端点检测、识别、词表替换、口述润色与上下文断句，不引用 TTS 或 Agent。

- `local`：sherpa-onnx 离线流式识别 + Silero VAD + SenseVoice 定稿，支持中文、英文、日语、韩语与自动语言；长句按停顿分块解码；支持自定义本地流式模型目录/单文件路径、VAD 与 SenseVoice 模型路径。
- `whisper`：本地 Whisper（`@fugood/whisper.node`），支持 `tiny/base/small/medium/large/turbo`，可指定自定义 GGML 模型路径、加速方式与提示词。
- `openai`：OpenAI 兼容 `/audio/transcriptions`。
- `dashscope`：阿里云百炼同步 ASR。
- `mimo`：小米 MiMo ASR。
- `deepgram`：Deepgram 录音识别。
- `tencent`：腾讯云录音文件识别。
- `volcengine`：火山引擎录音文件识别。
- `webspeech`：浏览器原生 Web Speech 识别。

多语言上下文断句在 `src/asr/sentences.ts`：按句末标点、子句标点与语言线索（日语助词/接续、中文虚词与连词、韩语词尾/接续、英文连词）切分，并限制每行长度，避免超长单段字幕与碎尾。

离线整片转录：

```powershell
pnpm run transcribe:video -- --video <视频路径> --lang ko --workers 4
pnpm run report:segmentation -- --out-dir out/transcribe/<简称>
```

## 语音朗读（TTS）

`TtsService` 独立负责分句、文本清洗与串行合成队列，不引用 ASR 或 Agent。

- `edge`：Edge TTS（免 Key，内置常用中英文音色）。
- `openai`：OpenAI 兼容 `/audio/speech`，支持 OpenAI / 硅基流动 / 自建 vLLM 预设与自定义参数。
- `mimo`：小米 MiMo TTS。
- `vits`：本地 VITS 离线合成，支持自定义本地模型目录。
- `kokoro`：本地 Kokoro 离线合成，支持 `int8` / `fp32` 精度与自定义本地模型目录。

朗读前会清洗 Markdown、代码块、URL 与表情，并支持 `<break Nms>` 停顿标记。

## ASR 与 TTS 解耦

- `src/asr/service.ts`（`AsrService`）、`src/tts/service.ts`（`TtsService`）互不引用，也不引用 Agent。
- `src/voice-controller.ts` 仅做会话编排：识别定稿 → 自动提交策略 → Agent → 可选朗读。
- 开始/停止收音、取消话段不影响 TTS 与 Agent；停止朗读（`stop_tts`）只取消 TTS，收音与任务继续；停止回复（`stop_turn`）不影响收音。
- 自动朗读、自动提交合并窗口等策略只在协调层实现。

## Agent Loop 与工具

Agent Loop 基于 OpenAI 兼容 `POST {baseUrl}/chat/completions`（SSE 流式 + tools），支持多工具并行、分片参数重组、参数校验失败回喂、最大步数、上下文压缩与危险命令二次确认。

内置工具：
- `run_command`：在工作区执行非交互式 PowerShell，危险命令需弹窗确认。
- `read_file` / `write_file` / `list_dir`：限制在工作区根目录内。
- `web_fetch`：抓取网页并限制大小与超时。
- `get_time`、`memory_save` / `memory_recall`：本地时间与持久化记忆。

## 架构

```text
浏览器 (AudioWorklet PCM / Web Speech / WebSocket)
                │
Node 服务 dist/index.js（仅监听 127.0.0.1，令牌与 Origin 校验）
 ├─ AsrService（独立）── 本地流式 / 本地 Whisper / 云端多后端 / Web Speech
 ├─ VoiceController（仅编排）── 自动提交 → Agent Loop → 自动朗读
 └─ TtsService（独立）── 分句清洗 → 串行队列 → Edge / OpenAI / MiMo / VITS / Kokoro
```

## 开发与验证

```powershell
pnpm run typecheck
pnpm run build
pnpm run test
pnpm run e2e:mock
pnpm run check:dom
pnpm run smoke:asr -- --lang zh
```
