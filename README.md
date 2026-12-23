# dsh-dfy-voice

把任意人声转成「大肥鱼 yu01」音色的 DSH 插件（外壳式，不重写 RVC）。

底层调用本机 **YuVoice Studio** 的本地 HTTP 接口（默认 `http://127.0.0.1:7801`），
它自带 Python 运行时、RVC 推理内核、yu01 权重与检索索引，所以插件本身不装 torch/fairseq/faiss。

## 能力

| 工具 | 用途 |
| --- | --- |
| `dfy_voice_status` | 看引擎是否在线、yu01 是否已加载 |
| `dfy_voice_convert` | 输入本地音频 → 输出 yu01 音色（异步任务，带进度轮询） |
| `dfy_voice_send_qq` | 把音频当 QQ 语音发出；可 `convert_first=true` 先变声再发 |

## 安装

1. 把整个目录放到任意位置，例如 `<你的主目录>/.dsh/local-packages/dsh-dfy-voice`
2. 在 profile 的 `package.json` 里：
   - `dependencies` 加 `"dsh-dfy-voice": "file:<你的主目录>/.dsh/local-packages/dsh-dfy-voice"`
   - `dsh.profile.bundles` 加 `"dsh-dfy-voice"`
3. `node_modules/dsh-dfy-voice` 建一个指向该目录的 junction（或跑 `npm install`）
4. 重启 DS

## 配置（cordis.patch.yml 已给默认值）

- `serviceUrl`：引擎地址，默认 `http://127.0.0.1:7801`
- `rootDir`：YuVoice Studio 解压目录，默认 `<你的主目录>/.dsh/models/yuvoice/YuVoice-Studio-1.3.0-win64`
- `autoStart` / `startupTimeoutMs`：引擎没跑时自动拉起，默认 150 秒超时（CPU 首次加载约 1 分钟）
- `eagerStart` / `eagerDelayMs`：插件加载后先探活，引擎没在跑就顺手拉起来（默认 5 秒后动手），省掉第一次调用的干等；不想要就设 `eagerStart: false`（0.1.2 新增）
- `model`：默认 `yu01`
- `outDir`：输出目录，默认 `<你的主目录>/.dsh/dfy-voice`
- `send.snowlumaConfig`：OneBot HTTP 配置路径；`send.defaultUserId` 默认主人号

## 性能与限制（实测）

- 本机无 NVIDIA 独显（Vega 3 核显），引擎走 CPU。
- 实测 10 秒干声 → 转换约 **50 秒**（约 5 倍实时）；长音频请先切短，或接受等待。
- 同步接口 `/api/v1/convert` 适合 30 秒内；插件统一走 `/api/v1/jobs` 异步任务，避免 HTTP 超时。
- 授权：yu01 模型与 YuVoice Studio 为 **CC BY-NC-SA 4.0**，禁止商用；不要用于冒充他人。

## 手动排查

```powershell
# 健康检查
Invoke-RestMethod http://127.0.0.1:7801/api/v1/health
# 看模型
Invoke-RestMethod http://127.0.0.1:7801/api/v1/models
# 手动起引擎
cd <你的主目录>\.dsh\models\yuvoice\YuVoice-Studio-1.3.0-win64
.\rvc\runtime\python.exe run.py --no-browser --port 7801
```

日志：`<你的主目录>/.dsh/dfy-voice/dfy-voice.log`、`engine.out.log`、`engine.err.log`。
