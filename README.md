# ASR Harness 语音助手

一个完全独立运行的「**ASR + 自建 Agent Loop + TTS 语音朗读**」语音 Agent，落地于：

```
G:\Agent Work\软件开发\asr harness
```

- **不依赖 DeepSeek Harness 本体**，不做 DSH 插件，也不往任何外部聊天框塞草稿。
- 代码级借鉴并改造了本地两个开源仓库：
  - `G:\dsh-voice-mode`：本地 sherpa-onnx 流式 ASR 子进程隔离、固定 SHA256 模型清单、Edge TTS 与 epoch 取消队列、AEC/预录环打断思路、词表替换。
  - `G:\dsh-ears`：OpenAI 兼容 / 百炼 DashScope / 小米 MiMo 三个云 ASR 适配器、LLM 口述润色提示词（只润色不执行）。
- 完整第三方版权与许可声明见 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)。

---

## 1. 一分钟启动

### 方式 A：双击启动（推荐）
双击项目根目录下的 **`启动语音助手.cmd`**。

- 首次运行若没有 `dist\`，脚本会自动调用 pnpm（或 npm）安装依赖并构建。
- 脚本自动把 `%LOCALAPPDATA%\nodejs` 和 `C:\Program Files\nodejs` 加到 `PATH` 最前面，避免误用其他运行时自带的旧 Node。
- 启动成功后会自动打开默认浏览器，并在黑色命令行窗口打印：
  ```
  浏览器访问（含本次令牌）: http://127.0.0.1:17931/?token=<本次随机令牌>
  ```

### 方式 B：命令行启动
在项目目录（路径含空格，命令里务必加引号）执行：

```powershell
# 使用系统 Node（v24 已实测）与 pnpm
$env:Path = "$env:LOCALAPPDATA\nodejs;" + $env:Path
Set-Location -LiteralPath "G:\Agent Work\软件开发\asr harness"

pnpm install --ignore-scripts
pnpm run build
pnpm run prefetch -- --mirror --sense   # 可选：预下载中文流式模型 + VAD + SenseVoice（约 390MB）；本机 models/ 已全部预下载并校验通过
pnpm start
```

> 本机 `models/` 目录已预置并通过 SHA256 校验：中文流式 Zipformer（int8）、Silero VAD、SenseVoice 多语种模型（用于句末标点与 ITN 数字规范化），**开箱即可离线语音识别，无需再联网下载模型**。若在新机器全新部署，不带 `--sense` 则只下载前两者（约 162MB）。下载支持断点续传、单镜像 4 次断流自动重试与 hf-mirror 镜像自动回退。

> `--ignore-scripts` 说明：`msedge-tts@2.1.1` 带了一个强制 `npx only-allow pnpm` 的 preinstall 脚本，而本项目仅使用 Node/浏览器运行所需的预编译产物（`sherpa-onnx@2.0.4` 在 Node 侧运行其自带运行时，单线程 WASM，无需本地 C++ 编译），因此统一加 `--ignore-scripts` 安装。

### 环境要求
- Node.js **≥ 22.19**（本机 `C:\Users\LENOVO\AppData\Local\nodejs\node.exe` 为 v24.20.0，已实测通过）。
- 浏览器：最新版 **Edge 或 Chrome**（需要支持 AudioWorklet、`getUserMedia`、`echoCancellation`）。
- 访问地址：`http://127.0.0.1:17931/?token=...`（127.0.0.1 属于安全上下文，允许麦克风权限；无需 HTTPS）。

---

## 2. 最小可用配置（只需一个 LLM Key）

1. 打开设置面板（右上角「设置」），在 **大模型 (LLM)** 区域：
   - `Base URL` 默认 `https://api.deepseek.com`（兼容任意 OpenAI 兼容 `/chat/completions` 服务：通义百炼兼容模式、Kimi、硅基流动、本地 Ollama `/v1` 等）。
   - `Model` 默认 `deepseek-chat`。
   - `API Key` 填入你的密钥，点击「保存设置」。
2. 也可以点设置里的「测试 LLM 连接」验证密钥与网络是否连通。
3. 语音识别默认 **`local`（本地离线）**，无需 ASR 密钥；语音合成默认 **`edge`（微软在线 TTS，免 Key）**。
4. 回到主界面点击 **「🎙 开始说话」**，允许浏览器麦克风权限，开始说话即可。

### 密钥与配置文件存哪里
- 普通设置：`data/settings.json`
- API 密钥：`data/secrets.json`（`mode 0600`；Windows 下额外执行 `icacls /inheritance:r` 仅授权当前用户；HTTP 接口永远只返回掩码与 `configured: true/false`，绝不回传明文；错误消息会经 `redactSecrets` 脱敏）
- 也支持 `.env`（参考 `.env.example`）或环境变量：`LLM_BASE_URL`、`LLM_API_KEY`、`LLM_MODEL`、`WORKSPACE_ROOT`、`TTS_ENABLED`（设为 `0`/`false` 关闭 TTS）。
- 环境变量优先级高于界面保存的值（方便临时切换或测试隔离）。

---

## 3. 交互模式、ASR / TTS 独立控制与工具安全

### 三种收音模式（主界面下拉框切换）
| 模式 | 行为 |
| --- | --- |
| `toggle`（默认，持续对话） | 开启后持续收音；检测到说话且静音超过 `silenceMs`（默认 1500ms）自动断句识别。默认开启「自动提交」：停顿后先等 `autoSubmitDelayMs`（默认 800ms，可配置）合并窗口，期间再次开口会把两段话合并后再发给 Agent，避免连说两句互相打断。关闭「自动提交」时，识别结果写入输入框草稿，回车或点发送才提交。 |
| `hold`（按住说话） | 鼠标按住麦克风按钮说话，松开即停止收音并立即定稿提交当前句。 |
| `once`（单轮对话） | 说一句话后自动停止收音 → Agent 执行 → TTS 朗读，之后保持安静，不会自动继续收音，需手动再点麦克风。 |

- 词表纠错：设置里可填 `原文1 | 别名 => 替换后`（每行一条），例如 `凝光 | 灵光 => 凝光`。拉丁词按整词边界大小写不敏感替换，词内空格可省略。
- 口述润色（默认关闭）：开启后先经一次 LLM 整理（去口头禅、自我纠正只留最终意图；提示词明确「只润色不执行」），超时（默认 15s）或失败自动回退 ASR 原文。

### ASR 与 TTS 解耦：各自独立、互不干涉
- **模块独立**：`src/asr/service.ts`（`AsrService`）只负责麦克风采集、端点检测、本地/云端识别、词表替换、口述润色与上下文断句；`src/tts/service.ts`（`TtsService`）只负责流式分句、`sanitizeForSpeech` 与 `TtsQueue` 合成。两个目录源码零交叉引用，也都不引用 Agent；`src/voice-controller.ts` 仅做会话编排（识别定稿 → 自动提交策略 → Agent → 可选朗读），并新增独立单元测试保证这条边界。
- **运行时互不干涉**：
  - 开始/停止收音、取消当前话段（`start_listening` / `stop_listening` / `cancel_utterance`）只改 ASR 状态，不再取消正在进行的 TTS 合成/朗读，也不中断 Agent。
  - TTS 合成、播放、报错或取消都不会阻塞/停止麦克风：前端只要处于收音状态就持续上行 PCM，不再在朗读时丢弃音频；麦克风按钮只表示收音状态。
  - 「🔇 停止朗读」或 `stop_tts` 只取消 TTS（播放器立即静音、未播句丢弃），收音与 Agent 任务继续。
  - 「打断 Esc」或 `stop_turn` 停止当前 Agent 回复及其朗读，**不关闭麦克风**；`Esc` 同时关闭危险命令确认弹窗。
  - 顶栏拆成三个状态：连接/Agent 状态、`ASR 未收音/聆听中/识别中`、`TTS 空闲/合成中/朗读中`。
  - 自动朗读由协调层在 Agent 回复流式到达时调用 `TtsService`（设置里可关闭「开启语音朗读」）；自动提交合并窗口等识别后策略同样在协调层。
- **已移除自动开口打断（barge-in）**：删除前端 AEC 能量门控与设置项 `voice.bargeIn`。旧 `barge_in` 协议消息仅作为“重新开始当前话段（可带预录）”的 ASR 兼容入口，不再取消 TTS/Agent。使用外放时建议佩戴耳机或调低音量，避免播报声混入麦克风（ASR 仍会照常识别）。

### 内置工具与二次确认
Agent Loop 基于 OpenAI 兼容 `POST {baseUrl}/chat/completions`（SSE 流式 + `tools`），严格按 `tool_calls` ↔ `role: "tool"` 配对拼装，支持多工具并行、分片 `arguments` 重组、参数 JSON/zod 校验失败回喂自我修正、最大步数（默认 12）上限收尾，以及超出 token 预算时按「轮」压缩旧历史（不留孤儿 tool 消息）。

内置工具：
- `run_command`：在工作区根目录执行非交互式 PowerShell，默认超时 30s（单次最大 120s），输出首尾截断，支持 `AbortSignal` 终止子进程。只读命令（`Get-ChildItem`、`git status` 等）直接执行；删除文件/目录、`rm`、`git reset --hard`、`git clean -f`、`git push --force`、格式化/分区、注册表写入、强制结束进程、关机等命令触发 **弹窗二次确认**（显示完整命令，5 分钟未确认自动拒绝；点确认才执行，**纯语音说“确认”不会直接放行未弹窗的高危命令**）。
- `read_file` / `write_file` / `list_dir`：路径解析（含最近现存父目录的真实路径校验）必须落在工作区根目录内，阻止 `..` 逃逸与符号链接/junction 逃逸。
- `web_fetch`：HTTP/HTTPS 抓取，带超时和大小上限。
- `get_time`、`memory_save` / `memory_recall`：本地时间与持久化记忆（存于 `data/memory.json`）。

工作区根目录默认 `G:\Agent Work\软件开发`，可在设置里修改。若开启「加载工作区人设文件」（`loadProfile`，默认关闭），且工作区存在 `IDENTITY.md` / `USER.md`，会作为背景注入系统提示。

---

## 4. ASR 与 TTS 后端说明

### 语音识别后端（4 选 1）
1. **`local`（默认，离线免 Key）**
   - 独立子进程 `dist/asr/local-child.mjs` 运行 `sherpa-onnx`（WASM 版，不依赖外部原生 `.node` 安装脚本），支持 **中 / 英 / 日 / 韩** 四语种（在设置的「识别语言」选择）：
     - **中文 `zh`**：`zipformer-zh-int8-2025-06-30` 流式识别 + Silero VAD 端点检测；句末若开启 `useSenseVoice`（默认开）交给 `sense-worker.mjs` worker 线程跑 SenseVoice 定稿，**显式传 `language=zh`**（不再用易误判的 `auto`），补标点 + ITN 数字正则化。
     - **英文 `en`**：自动下载 Kroko 英文流式模型（尾垫 1.5s）+ SenseVoice `language=en` 定稿。
     - **日语 `ja` / 韩语 `ko`**：本地没有对应的流式 zipformer 模型，切换后自动启用并锁定 SenseVoice；worker 线程每约 1 秒对最近 14 秒音频做**增量重解码**输出实时预览（`streamingEnabled=false`），定稿传 `language=ja` / `language=ko`。无需额外下载模型。
     - **长音频分段解码**：一次口述最长 55 秒（超时由服务端 `max_length` 定稿并立即续接新流），不再把整段塞给 SenseVoice 单次解码，而是先在 `[3s, 8s]` 窗口内找能量最低的停顿点切块，再逐块解码、合并结果，显著改善长句的准确率与标点。定稿前按 VAD 检出的首/末语音样本裁掉首尾静音（前留 0.2s、后留 0.3s），避免空白段被解成“I.”之类幻觉碎片，也少解一段静音。
     - **韩语粘连修正**：SenseVoice 韩语常把助词/词尾拆成独立空格 token（如 `안녕 하 세요`、`먹 어야`、`좋 았다`），`normalizeAsrText` 会把 `은/는/이/가/을/를/…/입니다/하세요/습니다/어야/아야/어서/았/었/았다/었다/…` 等已知后附着成分并回前一词（`안녕하세요`、`먹어야`、`좋았다`），避免韩语断句切在词中间。
     - **子进程自愈**：WASM 偶发 `memory access out of bounds` / `Aborted` / 数字指针异常会被识别为 `asr_child_fatal`，主进程立即杀掉并重启子进程；若此时仍在收音，600ms 后自动重建会话并继续接收缓冲音频（最多 15s），同一批错误只提示一次（4 秒节流）。调试子进程原生 stderr 可设环境变量 `ASR_DEBUG_CHILD_STDERR=1`。
     - 子进程 `fork` 环境变量使用白名单（只保留 PATH/SystemRoot/TEMP 等系统必需变量，剔除一切 API Key / Token），崩溃或超时不会拖垮主 HTTP/WS 服务。
   - 模型存于 `models/` 目录，全部按上游固定 SHA256 校验（带 `.part` 断点续传、`huggingface.co` ↔ `hf-mirror.com` 自动切换与重定向域名白名单）。首次访问 HuggingFace 慢时在设置里把「模型源」改为 `https://hf-mirror.com`。

### 多语言上下文断句与分段字幕（`src/asr/sentences.ts`）
- **目标**：不让一段很长的口述识别结果在字幕条/消息里塌成一整条“超长单段字幕”。
- **硬切句**：先按句末标点（`。！？!?…；;` 与英文句点）切句，并把 `」』）】”` 等右括号/引号留在前一句；英文句点自动避开缩写（`Mr.` / `Dr.` / `etc.` / `U.S.` 等）和小数/版本号（`3.14`、`1.2.3`）；中文/日文、韩文按行切分。
- **长句上下文切分**：超过软上限（中 28 字 / 日 26 字 / 韩 44 字 / 英 90 字符）时，优先按逗号/顿号等子句标点聚合成行；仍超长则按语言线索切：
  - 日语：接续助词与助词后（`て/で/が/し/に/を/は/も/…`）、接续词前（`でも/しかし/だから/それで/ところが/また/…`）、`ので/のに/けど/ながら/たら/ば/…` 等连续助词后，避免把句尾标点切到下一行开头；不会切断英文单词或数字。
  - 中文：`的/了/着/过/吗/呢/…` 后，`但是/所以/因为/如果/虽然/而且/然后/…` 前；无标点的长串也能在合理语义边界断开。
  - 韩语：只在空格（어절）处切，优先在 `요/니다/니까/는데/지만/면/서/고` 等词尾后、`그래서/하지만/그런데/그리고/…` 等接续词前。
  - 英文：只在空格处切，优先逗号后与 `and/but/so/because/which/when/if/…` 等连词前，绝不截断单词。
- **拒绝碎尾**：尾部过短的行会与上一行合并（合并后不超软上限的 1.3 倍），避免出现 1~2 个字的碎片行；合并同时覆盖句间（SenseVoice 常把截断的尾音单独解成“I.”、“La.”一类句子，会并回上一句）。
- **生效位置**：
  - `asr_partial` / `asr_final` / `auto_submit_pending` / `turn_started` 均附带 `segments`（句子数组）；前端字幕条渲染为最多 4 行的多行堆叠字幕（历史句淡显、最新句高亮，超出部分显示“前面还有 N 句”），用户消息气泡也按句换行。
  - 自动提交合并窗口拼接两段识别结果时按语言选择连接符（中文 `，`、日语 `。`、英文 `. `、韩语空格）。
2. **`openai`（OpenAI 兼容）**
   - 默认 Groq `whisper-large-v3-turbo` 端点，也可填硅基流动或任意 `/audio/transcriptions` 兼容接口。**带 API Key 时强制 HTTPS**，防止明文泄露 Key。
3. **`dashscope`（阿里云百炼同步 ASR）**
   - 默认模型 `qwen3-asr-flash`；使用 `audio` dataURI 同步接口（不走异步文件转写/流式传输）。
4. **`mimo`（小米 MiMo ASR）**
   - 支持 Token Plan（`cn` / `sgp` / `ams` 集群）或自定义端点，通过 `input_audio` chat completions 形式识别。

### TTS 后端
- `edge`（默认，免 Key）：基于 `msedge-tts`，默认音色 `zh-CN-XiaoxiaoNeural`（晓晓），语速 0.5~2.0 可调；常见可换 `zh-CN-YunxiNeural`（云希，男声）、`zh-CN-XiaoyiNeural`（晓伊）。合成结果校验 MP3 帧头；不支持本地离线 TTS（预留接口位，未硬塞原生依赖）。
- `openai`：OpenAI 兼容 `POST {baseUrl}/audio/speech`（可接 OpenAI、硅基流动等），带 Key 走 HTTPS。
- 朗读前 `sanitizeForSpeech` 自动剔除 Markdown 代码围栏（读作“代码片段略过”）、长行内代码、URL、表格线、表情符号和 `*#` 标记；工具调用的 JSON 参数不朗读，只在界面卡片展示。

---

## 5. 架构与安全边界

```text
浏览器 (http://127.0.0.1:<port>/?token=...)
 ├─ AudioWorklet 16kHz 单声道 PCM（独立上行；不因 TTS 播放而门控）
 ├─ WebSocket /ws（二进制 PCM 上行；JSON 控制/字幕/工具事件/TTS 音频帧下行）
 └─ 对话流、工具折叠卡、实时字幕、ASR/TTS 独立状态与停止朗读、设置抽屉、危险命令确认弹窗
                │
Node 主服务 dist/index.js（只绑 127.0.0.1；Origin 白名单 + 随机 256-bit token；端口占用自动顺延 20 个）
 ├─ AsrService（独立模块）── ASR Router ── 本地独立子进程（zipformer 流式 + VAD + SenseVoice worker）/ 三个云端 ASR
 │     └─ 词表替换 → 可选 LLM 口述润色（超时回退原文）→ 上下文断句 → ASR 事件
 ├─ VoiceController（仅会话编排）── 自动提交策略 → Agent Loop（多轮上下文 + SSE tool_calls + AbortSignal + 确认挂起/恢复）
 └─ TtsService（独立模块）── 分句器 + sanitizeForSpeech → TtsQueue（epoch 代际隔离，串行合成）→ Edge / OpenAI TTS
       ▲ Agent 回复流式 delta 由编排层按需送入；ASR 与 TTS 之间无任何直接调用
```

- 服务只监听 `127.0.0.1`。每次启动生成 32 字节随机 token；REST `/api/*` 和 WebSocket 升级均校验 Origin（仅允许本服务端口的 localhost/127.0.0.1）与 token（URL query 或 `Authorization: Bearer`），防恶意网页跨站连本机端口执行命令（CSRF/DNS Rebinding）。
- 前端拿到 URL `?token=` 后存进 `sessionStorage` 并立即用 `history.replaceState` 从地址栏抹掉。若重新复制旧地址导致 401，请从最新启动窗口复制带 `?token=` 的完整链接。

---

## 6. 常用开发/自测命令

```powershell
$env:Path = "$env:LOCALAPPDATA\nodejs;" + $env:Path
Set-Location -LiteralPath "G:\Agent Work\软件开发\asr harness"

pnpm run typecheck     # tsc --noEmit（服务端 + 子进程 + 前端）
pnpm run build         # esbuild 打包 dist/（原子替换，避免 Windows 文件锁半写）
pnpm run test          # vitest 单元测试（45 个用例，含多语言上下文断句、音频分块与 ASR/TTS 解耦）
pnpm run e2e:mock      # 真实子进程端到端：mock LLM SSE -> 工具调用 -> 多轮 -> stop_tts 不影响任务 / stop_turn 中途打断 + token/Origin 鉴权
pnpm run prefetch -- --mirror --sense   # 命令行预下载模型（可加 --en 下载英文模型；日语/韩语复用 SenseVoice，无需额外模型）
pnpm run smoke:asr -- --lang zh         # 真实 fork dist/asr/local-child.mjs，合成中文语音并做流式+定稿冒烟
pnpm run smoke:asr -- --lang ja         # 日语 SenseVoice-only：验证增量 partial + 定稿（可加 --text "自定义句子" 测长句）
pnpm run smoke:asr -- --lang ko         # 韩语 SenseVoice-only 冒烟
pnpm run eval:video -- --video "D:\原片\xxx.mp4" --lang en --start 80 --duration 40 --srt "D:\原片\xxx_en.srt"
                                       # 真实视频端到端评测：ffmpeg 抽 16k 单声道 → 真服务 WebSocket 假麦克风 1x 实时推流 → 对比参考 SRT 出 CER/WER 与超长行统计
pnpm run transcribe:video -- --video "D:\原片\xxx.mp4" --lang ko --workers 6
                                       # 整片离线本地转录（ffmpeg → Silero VAD 话段 → N 个 SenseVoice worker 并行，纯 CPU/WASM 不调云端）
                                       # 输出 out/transcribe/<视频简称>/{meta.json,utterances.jsonl}；支持 --resume / --limit-seconds / --out-dir
pnpm run report:segmentation -- --out-dir "out/transcribe/<视频简称>"
                                       # 用当前 dist/asr/sentences.mjs 从 rawText 重算上下文断句，生成 transcript.srt / transcript.txt / segmentation-report.md
pnpm start             # 启动服务并自动打开浏览器
```

`transcribe:video` + `report:segmentation` 实测（`D:\原片` 2 小时 13 分韩语直播 reaction，混合了中文官方节目片段）：VAD 455 个话段 / 语音 6966.9s（覆盖 87.3%），6 个 worker 解码 450.1s（约 15.5x 实时），0 个失败 chunk；断句后 1584 条字幕行，全部 ≤ 硬上限 57 字符，0 行首标点、0 词中切分。`normalizeAsrText` 会丢弃纯标点噪声话段（"!"、"."）、去掉韩语分块拼接产生的重复词尾（`방식으로 으로 → 방식으로`）并清理混合中文片段里多余的空格。

`eval:video` 会用临时 `ASR_HARNESS_DATA_DIR`（`backend=local`、`autoSubmit=false`、`TTS_ENABLED=0`）起真实 `dist/index.js`，按 100ms/帧实时喂 PCM，结束后补 2.6s 静音触发 `silence` 端点，打印 partial 统计、每段定稿的行数/最长行/是否超硬上限（中 36 / 日 34 / 韩 57 / 英 117）、`max_length` 分段情况与 CER/WER。实测（`D:\原片` 真实视频，40s 片段）：英语 4 条 CER 9.2%~18.5% / WER 11.0%~21.6%，韩语 1 条 CER 16.2%~17.3%；70s 连续英语验证 55s `max_length` 定稿后第二段正常接续，无超长行（全部 ≤ 硬上限，软上限偶有 1~2 字符重叠合并）。

也可直接调用 `node dist/index.js --no-open` 不自动开浏览器；`PORT=17931` 环境变量可改端口。

## 7. 3 分钟真人验收清单（需物理麦克风/耳机与账号）

1. **连通 LLM 与 TTS（约 40 秒）**
   - 启动后打开带 `?token=` 的地址 → 设置 → 填入 DeepSeek/OpenAI 兼容 Key → 点「测试 LLM 连接」看到“连接正常”→ 保存。
   - 点「测试 TTS」或点「设置→测试」，听到晓晓念“你好，我是你的语音助手…”即 TTS 正常（首次浏览器可能要求先点一次页面解锁音频播放）。
2. **本地 ASR 收音与工具执行（约 60 秒）**
   - 戴耳机（或扬声器音量调小），点「🎙 开始说话」，说：“现在几点了？”停顿 2 秒。
   - 预期：字幕先出流式中间结果，随后 `asr_final` 出带标点文本，界面出现 `get_time` 工具卡片（✓ 完成），语音播报时间。
   - 再说：“在工作区里新建一个 hello.txt，内容写 hello”（工作区默认父目录 `G:\Agent Work\软件开发`），看 `write_file` 卡片结果。测完可手动删除该测试文件。
3. **独立控制与危险确认（约 60 秒）**
   - 让它讲一个长故事：朗读时点「🔇 停止朗读」——预期声音立即停，但麦克风状态仍为“聆听中”，Agent 任务不被打断；再次朗读时点「打断 Esc」——回复与朗读停止，收音仍保持开启。
   - 在朗读期间点「🎙 开始说话」：预期开始收音不会打断当前朗读（TTS 状态仍可能显示“朗读中”，麦克风照常上行）；戴耳机可避免播报声混入识别。
   - 语音说：“删除某某测试文件”——预期弹出确认卡片显示完整命令；点「拒绝」或按 `Esc`，文件不会被删，界面工具卡显示“已拒绝/取消”。

## 8. 排障速查

- **麦克风按钮点了没反应/提示不支持**：检查是否用 `http://127.0.0.1` 打开（不是局域网 IP 或其他域名），以及 Windows 隐私设置里允许桌面应用/浏览器访问麦克风。
- **页面提示 401 / 访问令牌无效**：关闭旧标签页，复制当前命令行窗口最新打印的带 `?token=` 完整 URL。
- **本地 ASR 首次点麦克风一直“模型加载中”**：首次需下载模型（中文+VAD 约 160MB，SenseVoice 约 228MB），设置面板可查看模型缓存状态或手动点「准备/下载本地模型」。下载慢时在「模型源」填 `https://hf-mirror.com` 保存。也可提前跑 `pnpm run prefetch -- --mirror --sense`。
- **日语 / 韩语识别**：在设置里把「识别语言」切到 `日本語` 或 `한국어` 并保存即可（会自动勾选并锁定 SenseVoice，无需下载额外流式模型）；如果之前中文识别不准，确认语言不是停在 `zh`，因为定稿已改为按所选语言显式解码而非 `auto`。
- **长段连续说话后定稿慢 / 出现“本地 ASR 子进程异常退出（正在自动重启）”**：本地 SenseVoice 定稿是 CPU WASM 逐块解码，40s 连续语音定稿约 6~8s（含 1.5s 静音端点等待）；若 WASM 偶发 trap，客户端会在 600ms 内自动重启子进程并续接仍在缓冲的音频（≤15s），不需要手动重开麦克风。排查子进程原生报错可设 `ASR_DEBUG_CHILD_STDERR=1` 再启动。
- **Edge TTS 报错/无声音**：Edge TTS 依赖微软在线接口，偶发限流时设置里重试或临时切换 `openai` TTS；浏览器自动播放限制时先点一下页面再试。
- **Node 版本不对（报错缺少特性或引擎警告）**：确认 `where node` 第一个结果是 `%LOCALAPPDATA%\nodejs\node.exe`（v24）或 `C:\Program Files\nodejs\node.exe`，而不是某些 Agent 工具内置的旧 Node 目录。
