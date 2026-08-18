import { Plugin } from "@opencode-ai/plugin/v2"

export default Plugin.define({
  id: "ilink-bridge",
  setup: async (ctx: any) => {
    const { appendFileSync, readFileSync, existsSync } = await import("node:fs")
    const { join } = await import("node:path")
    const home = (typeof process !== 'undefined' && (process.env.USERPROFILE || process.env.HOME)) || ''
    const pluginDir = join(home, '.config', 'opencode', 'plugins')
    const LOG = join(pluginDir, 'ilink-bridge.log')
    const log = (m: string) => { const l = `[${new Date().toISOString()}] ${m}`; console.log(l); try { appendFileSync(LOG, l + "\n") } catch {} }

    const G = globalThis as any
    const GK = '__ilink_bridge_owned__'
    if (G[GK]) { log(`DUP SETUP: singleton already running, skip this instance`); return async () => {} }
    G[GK] = true

    try {
      const cp = join(pluginDir, 'ilink-bridge-plugin.json')
      let c: any = {}; try { if (existsSync(cp)) c = JSON.parse(readFileSync(cp, 'utf-8')) } catch {}

      const env = (typeof process !== 'undefined' && process.env) || {}
      const pw = env.OPENCODE_SERVER_PASSWORD || env.OPENCODE_PASSWORD || c.openCodePassword || ""
      const un = env.OPENCODE_SERVER_USERNAME || env.OPENCODE_USERNAME || c.openCodeUsername || "opencode"
      const AH = 'Basic ' + btoa(`${un}:${pw}`)

      const { execSync } = await import("node:child_process")
      const netstatPorts = (): Set<string> => {
        const set = new Set<string>()
        try {
          const out = execSync('netstat -ano -p tcp', { encoding: 'utf8', timeout: 10000 })
          for (const l of out.split(/\r?\n/)) {
            if (!/LISTENING/i.test(l)) continue
            const m = l.match(/(?:127\.0\.0\.1|0\.0\.0\.0|\[::\]):(\d+)\s/)
            if (m) set.add(m[1])
          }
        } catch {}
        return set
      }
      const probe = async (host: string, port: string): Promise<boolean> => {
        try {
          const r = await fetch(`http://${host}:${port}/config`, { headers: { Authorization: AH }, signal: AbortSignal.timeout(1500), redirect: 'manual' })
          return r.ok || r.status === 401 || r.status === 200
        } catch { return false }
      }
      const findPort = async (): Promise<string> => {
        if (ctx.serverUrl) { const m = String(ctx.serverUrl).match(/:(\d+)/); if (m && await probe('127.0.0.1', m[1])) return m[1] }
        const cands = netstatPorts()
        for (const p of cands) if (await probe('127.0.0.1', p)) return p
        return '4096'
      }
      const su0 = ctx.serverUrl && String(ctx.serverUrl)
      const port = await findPort()
      const SU = (su0 && /^https?:\/\//.test(su0)) ? su0.replace(/\/$/, '') : `http://127.0.0.1:${port}`, BU = SU.replace(/\/$/, '')
      log(`START serverUrl=${SU} bridge=${c.bridgeWsUrl} appId=${c.appId}`)
      log(`AUTH user=${un} pw=${pw.substring(0, 8)}... env_user=${!!env.OPENCODE_SERVER_USERNAME} env_pw=${!!env.OPENCODE_SERVER_PASSWORD} port=${port}`)
      let authMode = 'withAuth'

      const US = new Map<string, any>(), PP = new Map<string, any>(), PQ = new Map<string, any>(), PC = new Set<string>()
      let ws: any = null, conn = false, ht: any = null, rt: any = null, ac: AbortController | null = null
      let reconnectAttempts = 0, baseReconnectDelay = 1000, maxReconnectDelay = 180000

      const sj = (d: any) => { if (!ws || !conn) { log(`sj BLOCKED: ws=${!!ws} conn=${conn} type=${d?.type}`); return false }; try { ws.send(JSON.stringify(d)); return true } catch (e: any) { log(`sj ERR: ${e.message} type=${d?.type}`); return false } }
      const sr = (r: string, t: string, ct: string) => { const ok = sj({ type: 'message.send', request_id: r, to: t, content: ct }); log(`> ${t}: ${ct.substring(0, 60)} [${ok?'sent':'FAILED'}]`) }
      const et = (x: any): string => { if (typeof x === 'string') return x; if (Array.isArray(x)) return x.filter((p: any) => p.type === 'text').map((p: any) => p.text).join(''); return '' }

      const hsse = (et2: string, d: any) => {
        const p = d.properties || d
        if (et2 === 'permission.asked') {
          const id = p.id, sid = p.sessionID, tn = p.permission || 'unknown', pl = p.patterns || [], mt = p.metadata || {}
          if (PP.has(id)) { log(`PERM DUPLICATE: ${id}, skip`); return }
          log(`PERM: ${tn} id=${id}`)
          let tu = ''; for (const [u, s] of US.entries()) { if (s.sid === sid) { tu = u; break } }
          if (!tu) { const f = US.keys().next().value; if (f) tu = f }
          if (tu) {
            PP.set(id, { u: tu, sid, tn })
            let dt = ''; if (mt.command) dt += `\nCommand: ${mt.command}`; if (mt.filepath || mt.file || mt.path) dt += `\nFile: ${mt.filepath || mt.file || mt.path}`; if (mt.diff) dt += `\nDiff: ${String(mt.diff).substring(0, 200)}`
            const pt = pl.length > 0 ? '\nPatterns: ' + pl.join(', ') : ''
            sj({ type: 'message.send', request_id: `p_${id}`, to: tu, content: `Tool Permission Request\n\nTool: ${tn}${pt}${dt}\n\nReply: 1=Allow Once  2=Allow Always  3=Reject` })
          }
        }
        if (et2 === 'question.asked') {
          const id = p.id, sid = p.sessionID || p.session_id || p.sessionId
          if (PQ.has(id)) { log(`QUESTION DUPLICATE: ${id}, skip`); return }
          let tu = ''; for (const [u, s] of US.entries()) { if (s.sid === sid) { tu = u; break } }
          if (!tu) { const f = US.keys().next().value; if (f) tu = f }
          if (tu) {
            PQ.set(id, { u: tu, sid })
            let t = ''
            const questions = p.questions || []
            for (const q of questions) {
              if (q.header) t += `${q.header}\n`
              if (q.question) t += `${q.question}\n`
              if (q.options?.length > 0) {
                q.options.forEach((o: any, i: number) => {
                  const label = typeof o === 'string' ? o : o.label || ''
                  const desc = typeof o === 'object' && o.description ? ` - ${o.description}` : ''
                  t += `${i + 1}. ${label}${desc}\n`
                })
              }
            }
            if (!t) t = 'OpenCode Question'
            log(`QUESTION -> ${tu}: ${t.substring(0, 120)}`)
            sj({ type: 'message.send', request_id: `q_${id}`, to: tu, content: t })
          }
        }
        if (et2 === 'permission.replied') { const rid = p.requestID || p.id; if (rid && PP.has(rid)) { const i = PP.get(rid); if (!PC.has(rid)) sr('', i.u, `Tool ${i.tn} auto-approved by terminal (${p.reply})`) }; PP.delete(rid); PC.delete(rid) }
      }

      const hmsg = async (m: any) => {
        log(`MSG ${m.sender_name || m.from}: ${(m.content || '').substring(0, 80)}`)
        const uid = m.from; let ct = (m.content || '').trim()
        const pe = [...PP.entries()].filter(([, v]) => v.u === uid)
        if (pe.length > 0) {
          let r: string | null = null; const l = ct.toLowerCase()
          if (l === '1' || l === 'once') r = 'once'; else if (l === '2' || l === 'always') r = 'always'; else if (l === '3' || l === 'reject') r = 'reject'
          if (r) { const [rid, pi] = pe[0]; let perr = ''; try { const pres = await fetch(`${BU}/session/${encodeURIComponent(pi.sid)}/permissions/${encodeURIComponent(rid)}`, { method: 'POST', headers: mkH('application/json'), body: JSON.stringify({ response: r }) }); if (!pres.ok) perr = ` (HTTP ${pres.status})` } catch (e: any) { perr = ` (失败: ${e?.message || e})` } PP.delete(rid); const lb = r === 'reject' ? '已拒绝' : r === 'always' ? '已始终允许' : '已允许一次'; if (perr) { log(`Stale permission ${rid} for ${uid}: ${perr}, fall through`); } else { PC.add(rid); sr(m.request_id, uid, `工具 ${pi.tn}: ${lb}`); return } }
        }
        const qe = [...PQ.entries()].filter(([, v]) => v.u === uid)
        if (qe.length > 0) {
          const [rid, qi] = qe[0]; const n = parseInt(ct)
          if (!isNaN(n) && n >= 1) { let qerr = ''; try { const qres = await fetch(`${BU}/api/session/${encodeURIComponent(qi.sid)}/question/${encodeURIComponent(rid)}/reply`, { method: 'POST', headers: mkH('application/json'), body: JSON.stringify({ answers: [[String(n)]] }) }); if (!qres.ok) qerr = ` (HTTP ${qres.status})` } catch (e: any) { qerr = ` (失败: ${e?.message || e})` } PQ.delete(rid); if (qerr) { log(`Stale question ${rid} for ${uid}: ${qerr}, fall through`); } else { sr(m.request_id, uid, `已回复选项 ${n}`); return } }
          if (ct.length > 0 && !ct.startsWith('/')) { let qerr = ''; try { const qres = await fetch(`${BU}/api/session/${encodeURIComponent(qi.sid)}/question/${encodeURIComponent(rid)}/reply`, { method: 'POST', headers: mkH('application/json'), body: JSON.stringify({ answers: [[ct]] }) }); if (!qres.ok) qerr = ` (HTTP ${qres.status})` } catch (e: any) { qerr = ` (失败: ${e?.message || e})` } PQ.delete(rid); if (qerr) { log(`Stale question ${rid} for ${uid}: ${qerr}, fall through to normal processing`); } else { sr(m.request_id, uid, `已回复: ${ct.substring(0, 120)}`); return } }
        }
        const fsa = m.files || []
        if (fsa.length > 0 || /\[收到(图片|文件|视频|音频)\]/.test(ct)) {
          const { writeFileSync, mkdirSync } = await import("node:fs")
          const { join: joinPath } = await import("node:path")
          const tmpDir = joinPath(home, '.config', 'opencode', 'plugins', 'tmp')
          try { mkdirSync(tmpDir, { recursive: true }) } catch {}
          for (const f of fsa) {
            if (f.file_data) {
              const origPath = f.path
              const fp = joinPath(tmpDir, f.name || `file_${Date.now()}`)
              writeFileSync(fp, Buffer.from(f.file_data, 'base64'))
              f.path = fp
              log(`Saved file locally: ${fp}`)
              if (origPath) ct = ct.replace(origPath, fp)
            }
          }
          const arl: string[] = []
          for (const f of fsa) { arl.push(`已收到${f.type || '文件'}: ${f.name || 'file'}，暂存于${f.path || ''}`) }
          if (arl.length === 0) { const mt = ct.match(/\[收到(图片|文件|视频|音频)\]/); arl.push(`已收到${mt?.[1] || '媒体'}`) }
          sj({ type: 'message.send', request_id: `ar_${Date.now()}`, to: uid, content: arl.join('\n') })
        }
        m.content = ct
        try {
          let us = US.get(uid)
          if (!us) { try { const mdl = c.sessionModel || { id: 'big-pickle', providerID: 'opencode', variant: 'default' }; const r = await fetch(`${BU}/api/session`, { method: 'POST', headers: mkH('application/json'), body: JSON.stringify({ model: mdl }) }); const d = await r.json(); const sid = d.data?.id || d.id; if (!sid) { sr(m.request_id, uid, `OpenCode 创建会话失败: ${JSON.stringify(d).substring(0, 400)}`); return } us = { sid, la: Date.now() }; US.set(uid, us); log(`New session ${uid}: ${sid} model=${mdl.id}/${mdl.providerID}`) } catch (e: any) { const em = e?.message || String(e); sr(m.request_id, uid, `OpenCode 创建会话异常: ${em}`); return } }
          us.la = Date.now()
          const sid = us.sid
          let baseCount = 0
          try { const lr = await fetch(`${BU}/session/${encodeURIComponent(sid)}/message?limit=100`, { headers: mkH() }); if (lr.ok) { const ld = await lr.json(); const msgs = ld.data || ld; if (Array.isArray(msgs)) baseCount = msgs.length } } catch {}
          log(`POST prompt_async /session/${sid}/message (baseCount=${baseCount})`)
          let ar: any
          try { ar = await fetch(`${BU}/session/${encodeURIComponent(sid)}/prompt_async`, { method: 'POST', headers: mkH('application/json'), body: JSON.stringify({ parts: [{ type: 'text', text: ct }] }) }) } catch (e: any) { const msg = `OpenCode prompt_async 异常: ${e?.message || e}`; log(`Error: ${msg}`); sr(m.request_id, uid, msg); return }
          log(`prompt_async status=${ar.status}`)
          if (ar.status !== 204 && ar.status !== 200) { const tb = await ar.text(); log(`prompt_async error: ${tb.substring(0, 300)}`); sr(m.request_id, uid, `OpenCode 请求失败 (HTTP ${ar.status}): ${tb.substring(0, 600)}`); return }
          const pollInterval = 3000, maxPolls = 300
          let replyText = '', fileParts: any[] = [], found = false
          for (let i = 0; i < maxPolls; i++) {
            await new Promise(r => setTimeout(r, pollInterval))
            try {
              const pr = await fetch(`${BU}/session/${encodeURIComponent(sid)}/message?limit=20`, { headers: mkH() })
              if (!pr.ok) continue
              const pd = await pr.json()
              const msgs = pd.data || pd
              if (!Array.isArray(msgs) || msgs.length <= baseCount) continue
              const last = msgs[msgs.length - 1]
              const info = last?.info || last
              if (info?.role !== 'assistant') continue
              if (info?.finish && info.finish !== 'stop' && info.finish !== 'end' && info.finish !== 'error') { log(`Poll ${i+1}: finish=${info.finish}, waiting...`); continue }
              const am = last
              const parts = am?.parts || []
              const hasText = parts.some((p: any) => p.type === 'text' && p.text)
              const hasFile = parts.some((p: any) => p.type === 'file' || p.type === 'resource')
              const hasError = parts.some((p: any) => p.type === 'error')
              const isDone = info?.finish === 'stop' || info?.finish === 'end' || info?.finish === 'error'
              if (!hasText && !hasFile && !hasError && !isDone) { if (i % 10 === 0) log(`Poll ${i+1}: processing... (parts=${parts.length})`); continue }
              fileParts = []
              if (am?.content && Array.isArray(am.content)) replyText = et(am.content)
              else if (am?.parts && Array.isArray(am.parts)) {
                replyText = am.parts.filter((p: any) => p.type === 'text').map((p: any) => p.text).join('')
                for (const p of am.parts) { if (p.type === 'file' || p.type === 'resource') fileParts.push(p) }
              }
              if (!replyText && info?.error) { const e = info.error; const detail = e.data?.message || e.message || (typeof e === 'string' ? e : JSON.stringify(e)); replyText = `OpenCode 执行出错 (${e.name || 'unknown'}): ${detail}` }
              if (replyText || fileParts.length > 0) { found = true; log(`Poll ${i+1}: got reply (${replyText.length} chars, ${fileParts.length} files)`); break }
              log(`Poll ${i+1}: done but no text/file (parts: ${parts.map((p: any)=>p.type).join(',')})`)
            } catch (e: any) { log(`Poll ${i+1} err: ${e.message}`) }
          }
          if (!found) { sr(m.request_id, uid, 'OpenCode 未返回内容（处理超时或模型无输出）'); log(`Polling timeout after ${maxPolls * pollInterval / 1000}s`); return }
          const wantFile = /发给|发送|send|文件|#[^\s#]+#/i.test(ct)
          if (wantFile) {
            let sentFile = false
            const sendLocalFile = async (fp2: string) => {
              try {
                const { readFileSync: rf } = await import("node:fs")
                const buf = rf(fp2)
                const b64 = buf.toString('base64')
                const fn = fp2.split(/[/\\]/).pop() || 'file'
                const ext = fn.split('.').pop()?.toLowerCase() || ''
                const mimes: Record<string, string> = { txt: 'text/plain', pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', zip: 'application/zip', json: 'application/json', csv: 'text/csv', md: 'text/markdown', py: 'text/x-python', js: 'text/javascript', ts: 'text/typescript', html: 'text/html', css: 'text/css', xml: 'application/xml', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' }
                const mt = mimes[ext] || 'application/octet-stream'
                log(`Sending file to bridge: ${fn} size=${buf.length} mime=${mt}`)
                const fileOk = sj({ type: 'file.send', request_id: `f_${Date.now()}`, to: uid, file_data: b64, file_name: fn, mime_type: mt })
                log(`File send result: ${fileOk ? 'OK' : 'FAILED (ws=' + !!ws + ' conn=' + conn + ')'}`)
                return !!fileOk
              } catch (e: any) { log(`Read file error: ${fp2} ${e.message}`); return false }
            }
            try {
              const lr2 = await fetch(`${BU}/session/${encodeURIComponent(sid)}/message?limit=20`, { headers: mkH() })
              if (lr2.ok) {
                const ld2 = await lr2.json(); const allMsgs = ld2.data || ld2
                if (Array.isArray(allMsgs)) {
                  for (const m2 of allMsgs) {
                    const ps = m2?.parts || []
                    for (const p of ps) {
                      if (p.type === 'tool' && p.tool === 'read' && p.state?.status === 'completed') {
                        const fp2 = p.state?.input?.filePath
                        if (fp2) {
                          log(`File-send detected: read tool on ${fp2}`)
                          sentFile = await sendLocalFile(fp2)
                        }
                      }
                    }
                  }
                }
              }
            } catch (e: any) { log(`File-send scan error: ${e.message}`) }
            if (!sentFile) {
              const pathPatterns = [
                /#([^\s#]+)#/,
              ]
              for (const pat of pathPatterns) {
                const pm = ct.match(pat)
                if (pm && pm[1]) {
                  const filePath = pm[1].trim()
                  log(`File-send fallback: extracted path from message: ${filePath}`)
                  const { existsSync: es } = await import("node:fs")
                  if (es(filePath)) {
                    sentFile = await sendLocalFile(filePath)
                  } else {
                    log(`File-send fallback: file not found: ${filePath}`)
                  }
                  if (sentFile) break
                }
              }
            }
            if (sentFile) { log(`File sent OK`); return }
          }
          sr(m.request_id, uid, replyText || '（文件见下方）')
          for (const fp of fileParts) {
            try {
              let filePath = fp.uri || fp.filePath || ''
              let fileName = fp.fileName || fp.name || 'file'
              let mimeType = fp.mimeType || fp.resourceMimeType || ''
              if (!filePath && fp.blob) {
                const { writeFileSync, mkdirSync } = await import("node:fs")
                const { join: j } = await import("node:path")
                const tmpDir = j(home, '.config', 'opencode', 'plugins', 'tmp')
                try { mkdirSync(tmpDir, { recursive: true }) } catch {}
                filePath = j(tmpDir, `${Date.now()}-${fileName}`)
                writeFileSync(filePath, Buffer.from(fp.blob, 'base64'))
                log(`Saved blob to: ${filePath}`)
              }
              if (filePath) {
                log(`Sending file to bridge: ${fileName} path=${filePath}`)
                sj({ type: 'file.send', request_id: `f_${Date.now()}`, to: uid, file_path: filePath, file_name: fileName, mime_type: mimeType })
              }
            } catch (e: any) { log(`File send error: ${e.message}`) }
          }
        } catch (e: any) {
          const em = e?.message || String(e)
          const ec = e?.cause ? ` 原因=${typeof e.cause === 'object' ? JSON.stringify(e.cause) : e.cause}` : ''
          const code = e?.cause?.code ? ` [code=${e.cause.code}]` : ''
          const msg = `OpenCode 调用异常: ${em}${code}${ec}`
          log(`Error: ${msg}`)
          sr(m.request_id, uid, msg.substring(0, 1800))
        }
      }

      const mkH = (ct?: string) => {
        const h: Record<string, string> = ct ? { 'Content-Type': ct } : {}
        if (authMode === 'withAuth') h['Authorization'] = AH
        return h
      }

      let sseRetries = 0
      const doSSE = async () => {
        ac?.abort(); ac = new AbortController()
        const url = `${BU}/global/event`
        log(`SSE (node:http): ${url} auth=${authMode} retry=${sseRetries}`)
        try {
          const http = await import('node:http')
          const urlObj = new URL(url)
          const headers: Record<string, string> = {}
          const h = mkH()
          for (const [k, v] of Object.entries(h)) headers[k] = String(v)
          let ec = 0
          const flushEvt = (raw: string) => {
            ec++
            try {
              const p = JSON.parse(raw)
              const tp = p.payload?.type || p.type || 'unknown'
              const props = p.payload?.properties || p.properties || p
              if (tp !== 'unknown') log(`SSE #${ec}: ${tp}`)
              hsse(tp, props)
            } catch (e: any) { log(`SSE parse err: ${e?.message} raw=${raw.substring(0, 200)}`) }
          }
          const req = http.get({ hostname: urlObj.hostname, port: urlObj.port, path: urlObj.pathname, headers }, (res: any) => {
            log(`SSE http status=${res.statusCode} ct=${res.headers['content-type']}`)
            if (res.statusCode === 401 && sseRetries < 1) { sseRetries++; authMode = authMode === 'withAuth' ? 'noAuth' : 'withAuth'; log(`SSE 401 -> retry with ${authMode}`); res.destroy(); doSSE(); return }
            if (res.statusCode !== 200) { res.destroy(); return }
            let buf = ''
            res.setEncoding('utf-8')
            res.on('data', (chunk: string) => {
              buf += chunk
              const lines = buf.split('\n')
              buf = lines.pop() || ''
              let ed = ''
              for (const l of lines) {
                if (l.startsWith('data:')) { ed = l.slice(5).trim() }
                else if (l === '' && ed) { flushEvt(ed); ed = '' }
              }
              if (ed) { flushEvt(ed); ed = '' }
            })
            res.on('end', () => { log(`SSE http done (${ec})`) })
            res.on('error', (e: any) => { log(`SSE http err: ${e.message}`) })
          })
          req.on('error', (e: any) => { log(`SSE req err: ${e.message}`) })
          ac.signal.addEventListener('abort', () => { req.destroy() })
        } catch (e: any) { log(`SSE init err: ${e.message}`) }
      }

      const scheduleReconnect = () => {
        const delay = Math.min(baseReconnectDelay * Math.pow(2, reconnectAttempts), maxReconnectDelay)
        reconnectAttempts++
        log(`WS: reconnecting in ${delay}ms (attempt ${reconnectAttempts})`)
        rt = setTimeout(() => { rt = null; go() }, delay)
      }

      const go = () => {
        log(`WS: ${c.bridgeWsUrl}`)
        const W = (globalThis as any).WebSocket; if (!W) { log('No WS'); return }
        ws = new W(c.bridgeWsUrl)
        ws.onopen = () => {
          log('WS OK')
          reconnectAttempts = 0
          ws.send(JSON.stringify({ type: 'connect', app_id: c.appId, app_secret: c.appSecret }))
        }
        ws.onmessage = (ev: any) => {
          try {
            const m = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString())
            if (m.type === 'connect.ok') {
              log('Auth OK')
              conn = true
              if (m.heartbeat_interval && !ht) ht = setInterval(() => sj({ type: 'ping', request_id: `p_${Date.now()}` }), m.heartbeat_interval * 1000)
            } else if (m.type === 'connect.error') {
              log(`Auth ERR: ${m.code}`)
              ws?.close()
            } else if (m.type === 'message.received') hmsg(m)
            else if (m.type === 'ping') sj({ type: 'pong', request_id: m.request_id })
          } catch {}
        }
        ws.onclose = (ev: any) => {
          log(`WS close: code=${ev?.code} reason=${ev?.reason || 'none'}`)
          conn = false
          if (ht) { clearInterval(ht); ht = null }
          if (!rt) scheduleReconnect()
        }
        ws.onerror = (e: any) => {
          log(`WS err: ${e.message || e}`)
          conn = false
        }
      }

      go(); doSSE()
      return async () => {
        log('CLEANUP')
        G[GK] = false
        reconnectAttempts = 0
        if (ht) clearInterval(ht)
        if (rt) clearTimeout(rt)
        ac?.abort()
        if (ws) ws.close()
        US.clear(); PP.clear(); PQ.clear(); PC.clear()
      }
    } catch (err) { console.error(`[ilink-bridge] FATAL: ${err}`); return async () => {} }
  }
})
