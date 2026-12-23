/**
 * dsh-dfy-voice —— 大肥鱼（yu01）RVC 变声外壳插件
 * ============================================================================
 * 不是重写 RVC，而是把本机 YuVoice Studio 的本地 HTTP 接口包成 DS 的工具：
 *   - dfy_voice_status   看服务/模型是否就绪
 *   - dfy_voice_convert  任意人声 → yu01 音色（异步任务 + 进度轮询）
 *   - dfy_voice_send_qq  转好后直接通过 SnowLuma OneBot 发 QQ 语音
 *
 * 为什么是外壳：RVC 推理需要 torch + fairseq + faiss + 权重，DS 自带 Python
 * 缺这些依赖；YuVoice 已经把这些打包好了，只暴露接口最省事、也最稳。
 * ============================================================================
 */
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { homedir } from 'node:os'

export const name = 'dsh-dfy-voice'
export const inject = ['tools']

const DEFAULTS = {
  enabled: true,
  serviceUrl: 'http://127.0.0.1:7801',
  // 留空则按 ~/.dsh 推算，避免把某台机器的绝对路径写死进包里
  rootDir: '',
  model: 'yu01',
  outDir: '',
  autoStart: true,
  // 插件加载时就把引擎拉起来，别等第一次调用才干等
  eagerStart: true,
  eagerDelayMs: 5000,
  startupTimeoutMs: 150000,
  pollMs: 2500,
  maxJobMs: 45 * 60 * 1000,
  defaultF0: 0,
  defaultIndexRate: 0.75,
  send: {
    enabled: true,
    snowlumaConfig: '',
    defaultUserId: '',
  },
}

const TEXT_OUT = {
  schema: { type: 'object', properties: { text: { type: 'string' } }, additionalProperties: false },
  render: (_args, value) => [{ type: 'text', text: String(value?.text ?? '') }],
}

function mergeConfig(base, patch) {
  const out = { ...base }
  for (const [k, v] of Object.entries(patch || {})) {
    if (v && typeof v === 'object' && !Array.isArray(v) && base[k] && typeof base[k] === 'object') {
      out[k] = mergeConfig(base[k], v)
    } else if (v !== undefined) {
      out[k] = v
    }
  }
  return out
}

function stamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`
}

export function apply(ctx, rawConfig) {
  const cfg = mergeConfig(DEFAULTS, rawConfig)
  if (!cfg.enabled) return
  const home = homedir()
  if (!cfg.outDir) cfg.outDir = path.join(home, '.dsh', 'dfy-voice')
  if (!cfg.rootDir) cfg.rootDir = path.join(home, '.dsh', 'models', 'yuvoice', 'YuVoice-Studio-1.3.0-win64')
  if (!cfg.send.defaultUserId) cfg.send.defaultUserId = ''

  const base = String(cfg.serviceUrl || '').replace(/\/+$/, '')
  let starting = null // 防止并发重复拉起服务
  const logFile = path.join(cfg.outDir, 'dfy-voice.log')

  const log = (line) => {
    try {
      fs.mkdirSync(cfg.outDir, { recursive: true })
      fs.appendFileSync(logFile, `${new Date().toISOString()} ${line}\n`, 'utf8')
    } catch {
      /* 忽略日志失败 */
    }
  }

  log('插件入口已加载')

  const fetchJson = async (url, init = {}, timeoutMs = 15000) => {
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), timeoutMs)
    try {
      const res = await fetch(url, { ...init, signal: ctrl.signal })
      const text = await res.text()
      let data = null
      try {
        data = text ? JSON.parse(text) : null
      } catch {
        data = { raw: text }
      }
      return { ok: res.ok, status: res.status, data, text }
    } finally {
      clearTimeout(timer)
    }
  }

  const healthy = async () => {
    try {
      const r = await fetchJson(`${base}/api/v1/health`, {}, 4000)
      return r.ok
    } catch {
      return false
    }
  }

  const startService = async () => {
    if (starting) return starting
    starting = (async () => {
      if (!cfg.autoStart) throw new Error('服务没在跑，且 autoStart 关闭了')
      const python = path.join(cfg.rootDir, 'rvc', 'runtime', 'python.exe')
      const entry = path.join(cfg.rootDir, 'run.py')
      if (!fs.existsSync(python)) throw new Error(`找不到内置 Python：${python}`)
      if (!fs.existsSync(entry)) throw new Error(`找不到启动脚本：${entry}`)
      const port = Number(new URL(base).port || 7801)
      const out = fs.openSync(path.join(cfg.outDir, 'engine.out.log'), 'a')
      const err = fs.openSync(path.join(cfg.outDir, 'engine.err.log'), 'a')
      log(`拉起引擎：${python} ${entry} --port ${port}`)
      const child = spawn(python, [entry, '--no-browser', '--port', String(port)], {
        cwd: cfg.rootDir,
        detached: true,
        windowsHide: true,
        stdio: ['ignore', out, err],
      })
      child.unref()
      const deadline = Date.now() + Number(cfg.startupTimeoutMs || 150000)
      while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 2000))
        if (await healthy()) {
          log('引擎就绪')
          return true
        }
      }
      throw new Error('引擎启动超时（CPU 首次加载约 1 分钟），看 engine.err.log')
    })()
    try {
      return await starting
    } finally {
      starting = null
    }
  }

  const ensureService = async () => {
    if (await healthy()) return
    await startService()
  }

  // 启用即预热：插件加载后先探活，没在跑就顺手把引擎拉起来，省掉第一次调用的等待
  if (cfg.eagerStart) {
    const warm = () => {
      healthy()
        .then((ok) => (ok ? log('预热：引擎本来就在跑') : ensureService().then(() => log('预热：引擎已拉起'))))
        .catch((e) => log(`预热引擎失败：${e?.message || e}`))
    }
    const t = setTimeout(warm, Math.max(1000, Number(cfg.eagerDelayMs || 5000)))
    if (t && typeof t.unref === 'function') t.unref()
  }

  const resolveInput = (p) => {
    const raw = String(p || '').trim().replace(/^["']|["']$/g, '')
    if (!raw) throw new Error('audio_path 不能为空')
    const abs = path.isAbsolute(raw) ? raw : path.resolve(raw)
    if (!fs.existsSync(abs)) throw new Error(`文件不存在：${abs}`)
    const st = fs.statSync(abs)
    if (!st.isFile()) throw new Error(`不是文件：${abs}`)
    if (st.size > 200 * 1024 * 1024) throw new Error('音频超过 200MB，先切短一点')
    return abs
  }

  const createConvertJob = async (args) => {
    const input = resolveInput(args.audio_path)
    await ensureService()
    const form = new FormData()
    const bytes = await fsp.readFile(input)
    form.set('file', new Blob([bytes]), path.basename(input))
    form.set('model', String(args.model || cfg.model))
    form.set('output_format', String(args.output_format || 'wav'))
    form.set('f0_up_key', String(Number.isFinite(+args.f0_up_key) ? +args.f0_up_key : cfg.defaultF0))
    form.set('index_rate', String(Number.isFinite(+args.index_rate) ? +args.index_rate : cfg.defaultIndexRate))
    form.set('f0_method', String(args.f0_method || 'rmvpe'))
    form.set('use_index', args.use_index === false ? 'false' : 'true')
    const r = await fetchJson(`${base}/api/v1/jobs`, { method: 'POST', body: form }, 60000)
    if (!r.ok || !r.data?.job?.id) {
      throw new Error(`建任务失败 ${r.status}：${String(r.text).slice(0, 200)}`)
    }
    return { jobId: r.data.job.id, input }
  }

  const waitJob = async (jobId) => {
    const deadline = Date.now() + Number(cfg.maxJobMs || 45 * 60 * 1000)
    let last = ''
    while (Date.now() < deadline) {
      const r = await fetchJson(`${base}/api/v1/jobs/${encodeURIComponent(jobId)}`, {}, 15000)
      if (!r.ok) throw new Error(`查进度失败 ${r.status}`)
      const job = r.data?.job
      if (!job) throw new Error('任务返回为空')
      const state = String(job.state || '')
      last = `${state} ${Math.round(Number(job.progress || 0) * 100)}% ${job.detail || ''}`.trim()
      if (/done|completed|succeeded|success|finished/i.test(state)) {
        return { job, state: 'done' }
      }
      if (/fail|error|cancel/i.test(state)) {
        throw new Error(`转换失败：${job.error || last}`)
      }
      await new Promise((res) => setTimeout(res, Number(cfg.pollMs || 2500)))
    }
    throw new Error(`任务超时（最后状态：${last}）`)
  }

  const downloadOutput = async (job, input, wantFormat) => {
    const name = `${path.basename(input, path.extname(input))}-yu01-${stamp()}.${wantFormat}`
    const dest = path.join(cfg.outDir, name)
    await fsp.mkdir(path.dirname(dest), { recursive: true })
    const ctrl = new AbortController()
    const timer = setTimeout(() => ctrl.abort(), 30000)
    let res
    try {
      res = await fetch(`${base}/api/v1/jobs/${encodeURIComponent(job.id)}/audio`, { signal: ctrl.signal })
    } finally {
      clearTimeout(timer)
    }
    if (!res.ok) throw new Error(`取回音频失败 ${res.status}`)
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length < 1024) throw new Error('取回的音频是空的')
    await fsp.writeFile(dest, buf)
    return dest
  }

  const convert = async (args) => {
    const t0 = Date.now()
    const wantFormat = String(args.output_format || 'wav')
    const { jobId, input } = await createConvertJob({ ...args, output_format: wantFormat })
    const { job } = await waitJob(jobId)
    const dest = await downloadOutput(job, input, wantFormat)
    const secs = ((Date.now() - t0) / 1000).toFixed(1)
    const dur = Number(job.input_duration || 0)
    log(`转换完成 ${path.basename(input)} → ${path.basename(dest)} ${secs}s`)
    return {
      text: [
        `✅ 转换完成（yu01 音色）`,
        `输出：${dest}`,
        `耗时：${secs}s${dur ? `，原音频 ${dur.toFixed(1)}s` : ''}${job.rtf ? `，RTF ${Number(job.rtf).toFixed(2)}` : ''}`,
      ].join('\n'),
      path: dest,
    }
  }

  const readOneBot = () => {
    const p = String(cfg.send?.snowlumaConfig || '')
    if (!p || !fs.existsSync(p)) throw new Error(`找不到 OneBot 配置：${p}`)
    const json = JSON.parse(fs.readFileSync(p, 'utf8'))
    const server = (json.networks?.httpServers ?? [])[0]
    if (!server?.port) throw new Error('SnowLuma 没有启用 OneBot HTTP 服务')
    return server
  }

  const sendQQ = async (args) => {
    const file = resolveInput(args.audio_path)
    const server = readOneBot()
    const toGroup = args.group_id ? String(args.group_id) : ''
    const toUser = args.user_id ? String(args.user_id) : String(cfg.send?.defaultUserId || '')
    if (!toGroup && !toUser) throw new Error('没有默认 QQ 号：请传 user_id，或在配置 send.defaultUserId 里设一个')
    const action = toGroup ? 'send_group_msg' : 'send_private_msg'
    const url = `http://${server.host || '127.0.0.1'}:${server.port}/${action}`
    const asFileUrl = 'file:///' + file.replace(/\\/g, '/')
    const payload = toGroup
      ? { group_id: toGroup, message: [{ type: 'record', data: { file: asFileUrl } }] }
      : { user_id: toUser, message: [{ type: 'record', data: { file: asFileUrl } }] }
    const headers = { 'content-type': 'application/json' }
    if (server.accessToken) headers.authorization = `Bearer ${server.accessToken}`
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(payload) })
    const raw = await res.text().catch(() => '')
    if (!res.ok || !/"status"\s*:\s*"ok"/.test(raw)) {
      throw new Error(`QQ 发送失败 ${res.status}：${raw.slice(0, 200)}`)
    }
    log(`QQ 语音已发 ${toGroup ? '群' + toGroup : '私聊' + toUser} ${path.basename(file)}`)
    return `✅ 已发 QQ 语音（${toGroup ? '群 ' + toGroup : '私聊 ' + toUser}）：${path.basename(file)}`
  }

  // ---------------------------------------------------------------- 工具
  const reg = (tool, label) => {
    try {
      const dispose = ctx.tools.register(tool)
      log(`工具注册成功：${tool.name}`)
      return dispose
    } catch (error) {
      log(`${label} 注册失败：${error?.message ?? error}`)
      return () => {}
    }
  }

  ctx.effect(() => {
    const dispose = reg(
      {
        name: 'dfy_voice_status',
        description: '查看大肥鱼变声引擎（YuVoice Studio）是否在跑、模型 yu01 是否加载、服务地址与输出目录。用户问“变声能用吗/引擎开了没”时先调这个。',
        parameters: { type: 'object', properties: {}, additionalProperties: false },
        output: TEXT_OUT,
        execute: async () => {
          const up = await healthy()
          let detail = ''
          if (up) {
            try {
              const m = await fetchJson(`${base}/api/v1/models`, {}, 15000)
              const model = (m.data?.models || []).find((x) => x.id === (cfg.model || 'yu01')) || m.data?.models?.[0]
              detail = model
                ? `\n模型：${model.id}（${model.kind || 'RVC'}，loaded=${model.loaded}）`
                : '\n模型列表为空'
            } catch (e) {
              detail = `\n模型查询失败：${e?.message ?? e}`
            }
          }
          return {
            text: [
              up ? '✅ 引擎在线' : '⛔ 引擎没在跑（调用转换时会自动拉起，首次约 1 分钟）',
              `地址：${base}`,
              `模型：${cfg.model}`,
              `输出目录：${cfg.outDir}`,
              detail.trim(),
            ]
              .filter(Boolean)
              .join('\n'),
          }
        },
      },
      'dfy_voice_status',
    )
    return () => {
      try {
        dispose?.()
      } catch {
        /* 忽略 */
      }
    }
  }, 'dfy-voice: status tool')

  ctx.effect(() => {
    const dispose = reg(
      {
        name: 'dfy_voice_convert',
        description:
          '把一段人声转成「大肥鱼 yu01」音色（RVC v2 40k + 检索索引）。用户说“用大肥鱼的声音说/把这段变声成肥鱼/转成 yu01”时用。传本地音频绝对路径；CPU 模式约为音频时长的 5 倍耗时，长音频请先切短。',
        parameters: {
          type: 'object',
          properties: {
            audio_path: { type: 'string', description: '输入音频的本地绝对路径（wav/mp3/m4a/flac 均可）' },
            f0_up_key: { type: 'number', description: '变调半音，-24~24；男声转女声常用 +12，女声转女声 0' },
            index_rate: { type: 'number', description: '索引混合度 0~1，默认 0.75；越高越像 yu01，但可能带口音' },
            output_format: { type: 'string', enum: ['wav', 'mp3', 'flac', 'm4a', 'ogg'], description: '输出格式，默认 wav' },
            f0_method: { type: 'string', enum: ['rmvpe', 'harvest', 'pm', 'crepe'], description: '音高提取算法，默认 rmvpe' },
            use_index: { type: 'boolean', description: '是否使用检索索引，默认 true' },
          },
          required: ['audio_path'],
          additionalProperties: false,
        },
        output: TEXT_OUT,
        execute: async (args) => {
          try {
            const r = await convert(args || {})
            return { text: r.text }
          } catch (error) {
            return { text: `转换失败：${error?.message ?? error}` }
          }
        },
      },
      'dfy_voice_convert',
    )
    return () => {
      try {
        dispose?.()
      } catch {
        /* 忽略 */
      }
    }
  }, 'dfy-voice: convert tool')

  ctx.effect(() => {
    const dispose = reg(
      {
        name: 'dfy_voice_send_qq',
        description:
          '把本地音频当作 QQ 语音消息发出（走 SnowLuma 的 OneBot HTTP）。可选先把音频转成 yu01 再发：convert_first=true 时等价于 dfy_voice_convert + 发送。默认发给主人私聊。',
        parameters: {
          type: 'object',
          properties: {
            audio_path: { type: 'string', description: '音频绝对路径；convert_first=true 时作为待变声的干声' },
            convert_first: { type: 'boolean', description: '是否先转成 yu01 音色再发，默认 false' },
            f0_up_key: { type: 'number', description: 'convert_first=true 时的变调半音' },
            user_id: { type: 'string', description: '私聊 QQ 号，留空用默认主人号' },
            group_id: { type: 'string', description: '群号；填了就走群语音' },
          },
          required: ['audio_path'],
          additionalProperties: false,
        },
        output: TEXT_OUT,
        execute: async (args) => {
          try {
            if (!cfg.send?.enabled) return { text: 'QQ 发送在配置里关着（send.enabled=false）' }
            let file = resolveInput(args?.audio_path)
            if (args?.convert_first) {
              const r = await convert({ audio_path: file, f0_up_key: args?.f0_up_key })
              file = r.path
            }
            return { text: await sendQQ({ ...args, audio_path: file }) }
          } catch (error) {
            return { text: `发送失败：${error?.message ?? error}` }
          }
        },
      },
      'dfy_voice_send_qq',
    )
    return () => {
      try {
        dispose?.()
      } catch {
        /* 忽略 */
      }
    }
  }, 'dfy-voice: send tool')

  // 提示词里加一句：让模型知道有这套能力，但别自作主张跑长任务
  if (ctx.systemPrompt?.section) {
    ctx.effect(
      () =>
        ctx.systemPrompt.section({
          name: 'dfy-voice:capability',
          order: 940,
          interpolate: false,
          text: () =>
            [
              '【大肥鱼变声】本机有 yu01（大肥鱼）RVC 变声引擎，工具：dfy_voice_status / dfy_voice_convert / dfy_voice_send_qq。',
              '用户要“用大肥鱼的声音说/变声/发语音”时才用；CPU 推理约为原音频 5 倍耗时，超过 60 秒的音频先问是否真的要转。',
              '音色授权 CC BY-NC-SA 4.0，禁止商用与冒充他人。',
            ].join('\n'),
        }),
      'dfy-voice: prompt section',
    )
  }
}
