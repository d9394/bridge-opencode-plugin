export default {
  id: "ilink-bridge",
  setup: async (ctx: any) => {
    const { appendFileSync, readFileSync, existsSync, writeFileSync, statSync } = await import("node:fs")
    const { join } = await import("node:path")
    const home = (typeof process !== 'undefined' && (process.env.USERPROFILE || process.env.HOME)) || ''
    // Locate this plugin's own directory so the same file works from ~/.config/opencode/plugins
    // and from an alternate OPENCODE_CONFIG_DIR (e.g. oc-manager's agentdatas/config/opencode/plugins).
    let pluginDir = ''
    let cfgDir = ''
    try {
      const im: any = import.meta as any
      if (im && typeof im.dir === 'string' && im.dir) pluginDir = im.dir
      else if (im && typeof im.url === 'string' && im.url) {
        const { fileURLToPath } = await import("node:url")
        const { dirname } = await import("node:path")
        pluginDir = dirname(fileURLToPath(im.url))
      }
    } catch {}
    if (!pluginDir) pluginDir = join(home, '.config', 'opencode', 'plugins')
    cfgDir = join(pluginDir, '..')
    if (process.env && process.env.OPENCODE_CONFIG_DIR) cfgDir = process.env.OPENCODE_CONFIG_DIR
    const LOG = join(cfgDir, 'logs', 'ilink-bridge.log')
    try { const { mkdirSync } = await import("node:fs"); mkdirSync(join(cfgDir, 'logs'), { recursive: true }) } catch {}
    const LOG_MAX = 60 * 1024 * 1024
    let logN = 0
    const log = (m: string) => {
      const l = `[${new Date().toISOString()}] ${m}`; console.log(l)
      try {
        appendFileSync(LOG, l + "\n")
        if (++logN % 2000 === 0) {
          try { const st = statSync(LOG); if (st.size > LOG_MAX) writeFileSync(LOG, readFileSync(LOG).subarray(st.size - 20 * 1024 * 1024)) } catch {}
        }
      } catch {}
    }

    // opencode re-runs setup on every request that touches plugins, so guard against
    // starting a second bridge in the same process. A new instance only takes ownership
    // when this file changed on disk (hot reload) or the previous owner stopped ticking.
    const G: any = globalThis as any
    let selfSrc = join(pluginDir, 'ilink-bridge.ts')
    try { if (typeof (import.meta as any).url === 'string') { const { fileURLToPath } = await import("node:url"); selfSrc = fileURLToPath((import.meta as any).url) } } catch {}
    let selfHash = ''
    try {
      const buf = readFileSync(selfSrc)
      let h1 = 0x811c9dc5
      for (let i = 0; i < buf.length; i++) { h1 ^= buf[i]; h1 = Math.imul(h1, 0x01000193) >>> 0 }
      selfHash = buf.length + ':' + h1.toString(16)
    } catch {}
    const prev = G.__ilinkBridge as any
    const self: any = { born: Date.now(), hb: Date.now(), h: selfHash, alive: true }
    if (prev && prev.alive) {
      const age = Date.now() - prev.born
      const stale = Date.now() - Number(prev.hb || 0) > 120000
      if (prev.h === selfHash && !stale) {
        G.__ilinkSkip = (G.__ilinkSkip || 0) + 1
        if (G.__ilinkSkip % 200 === 1) log(`setup skipped: bridge already running in-process (age=${Math.round(age / 1000)}s, skips=${G.__ilinkSkip})`)
        return async () => {}
      }
      log(`setup takes over from previous instance (age=${Math.round(age / 1000)}s stale=${stale})`)
      try { prev.alive = false; if (prev.stop) await prev.stop() } catch {}
    }
    G.__ilinkBridge = self

    try {
      const cp = join(pluginDir, 'ilink-bridge-plugin.json')
      let c: any = {}; try { if (existsSync(cp)) c = JSON.parse(readFileSync(cp, 'utf-8')) } catch {}

      // Discover the live OpenCode server URL from oc-manager's service state first:
      // the port is dynamic and the plugin json can go stale after a restart.
      let svcUrl = ''
      for (const sf of [join(cfgDir, '..', 'state', 'opencode', 'service.json'), join(cfgDir, 'service.json')]) {
        try {
          if (!existsSync(sf)) continue
          const sj2 = JSON.parse(readFileSync(sf, 'utf-8'))
          const u = sj2.url || (sj2.hostname && sj2.port ? `http://${sj2.hostname}:${sj2.port}` : '')
          if (u) { svcUrl = String(u).replace(/\/$/, ''); break }
        } catch {}
      }
      const SU = String(svcUrl || ctx.serverUrl || c.openCodeServerUrl || 'http://127.0.0.1:4096'), BU = SU.replace(/\/$/, '')
      let pw = (typeof process !== 'undefined' && process.env && process.env.OPENCODE_SERVER_PASSWORD) || c.openCodePassword || ""
      const un = (typeof process !== 'undefined' && process.env && process.env.OPENCODE_SERVER_USERNAME) || c.openCodeUsername || "opencode"
      let AH = 'Basic ' + btoa(`${un}:${pw}`)
      // wtToolLines: tool-call progress lines per digest (from json config, default 0 = texts only)
      const wtToolLines = Number.isFinite(+c.wtToolLines) ? Math.max(0, Math.floor(+c.wtToolLines)) : 0
      log(`START serverUrl=${SU} bridge=${c.bridgeWsUrl} appId=${c.appId} wtToolLines=${wtToolLines}`)
      log(`AUTH user=${un} pw=${pw.substring(0, 8)}... env_pw=${!!(process.env && process.env.OPENCODE_SERVER_PASSWORD)} env_user=${!!(process.env && process.env.OPENCODE_SERVER_USERNAME)}`)
      let authMode = 'withAuth'

      const US = new Map<string, any>(), PP = new Map<string, any>(), PQ = new Map<string, any>(), PC = new Set<string>(), PN = new Set<string>()
      const SHOWN = new Map<string, string>()   // uid -> the permission id currently pushed to WeChat
      // uid -> the exact recent-session list shown by "/session list".
      // Numeric /session commands reuse this list so index 1 keeps pointing at the same session.
      const sessionListCache = new Map<string, { at: number; sessions: any[] }>()
      const SESSION_LIST_TTL = 10 * 60 * 1000
      const USF = join(cfgDir, 'logs', 'ilink-bridge-sessions.json')
      const USF_OLD = join(pluginDir, 'ilink-bridge-sessions.json')
      const loadUS = () => {
        try {
          const src = existsSync(USF) ? USF : (existsSync(USF_OLD) ? USF_OLD : '')
          if (!src) return
          const j = JSON.parse(readFileSync(src, 'utf-8'))
          const cut = Date.now() - 7 * 24 * 3600 * 1000
          for (const [k, v] of Object.entries(j || {})) {
            const vv = v as any
            if (vv && typeof vv.sid === 'string' && Number(vv.la) > cut) US.set(k, { sid: vv.sid, la: Number(vv.la), mp: vv.mp || null })
          }
          log(`US loaded ${US.size}`)
        } catch (e: any) { log(`US load err: ${e?.message}`) }
      }
      const saveUS = () => { try { const o: any = {}; for (const [k, v] of US.entries()) o[k] = { sid: v.sid, la: v.la, mp: v.mp }; writeFileSync(USF, JSON.stringify(o, null, 2)) } catch {} }
      let usLastSave = 0
      loadUS()
      let ws: any = null, conn = false, ht: any = null, rt: any = null, ac: AbortController | null = null
      let reconnectAttempts = 0, maxReconnectAttempts = 50, baseReconnectDelay = 1000, maxReconnectDelay = 30000

      const sj = (d: any) => { if (!ws || !conn) { log(`sj BLOCKED: ws=${!!ws} conn=${conn} type=${d?.type}`); return false }; try { ws.send(JSON.stringify(d)); return true } catch (e: any) { log(`sj ERR: ${e.message} type=${d?.type}`); return false } }
      // One place remembers which files already reached WeChat, so the watcher and the
      // request-poll loop can never ship the same attachment twice.
      const sentFiles = new Set<string>()
      const sr = (r: string, t: string, ct: string) => { const ok = sj({ type: 'message.send', request_id: r, to: t, content: ct }); log(`> ${t}: ${ct.substring(0, 60)} [${ok?'sent':'FAILED'}]`) }
      // Shared file sender. The always-on watcher used to strip `#path#` markers without
      // uploading anything, so files produced in a turn forwarded by the watcher were lost.
      const FILE_MIMES: Record<string, string> = { txt: 'text/plain', log: 'text/plain', pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', bmp: 'image/bmp', zip: 'application/zip', '7z': 'application/x-7z-compressed', rar: 'application/vnd.rar', gz: 'application/gzip', tar: 'application/x-tar', apk: 'application/vnd.android.package-archive', exe: 'application/vnd.microsoft.portable-executable', json: 'application/json', csv: 'text/csv', md: 'text/markdown', py: 'text/x-python', js: 'text/javascript', ts: 'text/typescript', html: 'text/html', css: 'text/css', xml: 'application/xml', doc: 'application/msword', docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', xls: 'application/vnd.ms-excel', xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', ppt: 'application/vnd.ms-powerpoint', pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', mp3: 'audio/mpeg', mp4: 'video/mp4', wav: 'audio/wav' }
      const sendFileMsg = (r: string, t: string, fp: string): boolean => {
        try {
          const key = fp.replace(/\\/g, '/').toLowerCase()
          if (sentFiles.has(key)) { log(`Send skip (already sent): ${fp}`); return false }
          const stt = statSync(fp)
          if (!stt.isFile()) { log(`Send skip (not a file): ${fp}`); return false }
          if (stt.size > 48 * 1024 * 1024) { log(`Send skip (too big ${stt.size}): ${fp}`); return false }
          const buf = readFileSync(fp)
          const fn = fp.split(/[/\\]/).pop() || 'file'
          const ext = (fn.split('.').pop() || '').toLowerCase()
          const mt = FILE_MIMES[ext] || 'application/octet-stream'
          log(`Sending file to bridge: ${fn} size=${buf.length} mime=${mt}`)
          const ok = sj({ type: 'file.send', request_id: r, to: t, file_data: buf.toString('base64'), file_name: fn, mime_type: mt })
          log(`File send result: ${ok ? 'OK' : 'FAILED'}`)
          if (ok) sentFiles.add(key)
          return ok
        } catch (e: any) { log(`Read file error: ${fp} ${e.message}`); return false }
      }
      const fileMarkersIn = (txt: string): string[] => {
        const out: string[] = []
        for (const mm of txt.matchAll(/#([^#\r\n]{1,400})#/g)) {
          const p2 = mm[1].trim()
          if (p2.length < 3) continue
          try { if (existsSync(p2) && statSync(p2).isFile()) out.push(p2) } catch {}
        }
        return out
      }
      const et = (x: any): string => { if (typeof x === 'string') return x; if (Array.isArray(x)) return x.filter((p: any) => p.type === 'text').map((p: any) => p.text).join(''); return '' }

      const TOOLZH: Record<string, string> = { shell: '终端命令', bash: '终端命令', edit: '修改文件', write: '写文件', read: '读取文件', patch: '打补丁', webfetch: '联网抓取', websearch: '联网搜索', task: '子任务', external_directory: '访问工作目录之外', doom_loop: '反复调用同一工具' }
      // One permission at a time. A turn can raise several requests (e.g. hostname + systeminfo);
      // pushing them all at once makes a bare "1/2/3" ambiguous. So we show only the oldest
      // pending request and send the next one right after the user answers.
      const permList = (uid: string): any[] => [...PP.entries()].filter(([, v]: any) => v && v.u === uid).sort((a: any, b: any) => (a[1]?.t || 0) - (b[1]?.t || 0))
      const permBody = (e: any, pos: number, total: number) => `${e?.txt || '需要授权'}\n\n1=本次允许   2=始终允许   3=拒绝` + (total > 1 ? `\n（第 ${pos}/${total} 条待授权，回复后自动发下一条）` : '')
      const pumpPerm = (uid: string, tries = 0) => {
        try {
          const cur = SHOWN.get(uid)
          if (cur && PP.has(cur)) return
          if (cur) SHOWN.delete(uid)
          const list = permList(uid)
          if (list.length === 0) return
          const rid = String(list[0][0]), e = list[0][1]
          const ok = sj({ type: 'message.send', request_id: `p_${rid}`, to: uid, content: permBody(e, 1, list.length) })
          if (!ok) { if (tries < 20) setTimeout(() => pumpPerm(uid, tries + 1), 5000); log(`PERM PUSH deferred (ws down): ${rid}`); return }
          SHOWN.set(uid, rid)
          log(`PERM PUSH: ${rid} to ${uid} (1/${list.length} pending)`)
        } catch (err: any) { log(`pumpPerm err: ${err?.message}`) }
      }
      const advancePerm = (uid: string, rid: string) => {
        if (SHOWN.get(uid) === rid) SHOWN.delete(uid)
        const left = permList(uid).length
        setTimeout(() => pumpPerm(uid), 400)
        return left
      }
      const hsse = (et2: string, d: any) => {
        // v2 envelope: {id, created, type, location, data:{...}}; v1: {type, properties:{...}}
        const p = d?.data ?? d?.properties ?? d
        // Only forward events for sessions that belong to a WeChat user. Never guess:
        // an unmapped session (another client/agent on the same server) must not reach WeChat.
        const ownerOf = (sid: string) => { for (const [u, s] of US.entries()) { if (s.sid === sid) return u } return '' }
        const isPermReq = et2 === 'permission.asked' || et2 === 'permission.v2.asked' || (typeof p?.id === 'string' && /^per/.test(p.id) && typeof p?.sessionID === 'string' && typeof p?.action === 'string')
        const isPermDone = et2 === 'permission.replied' || et2 === 'permission.v2.replied' || (typeof p?.requestID === 'string' && typeof p?.sessionID === 'string' && (p?.reply !== undefined || p?.decision !== undefined))
        const isQuestion = et2 === 'question.asked' || et2 === 'question.v2.asked' || Array.isArray(p?.questions)
        // opencode v2 forms: the question tool raises form.created (NOT question.asked).
        // Event: {type:'form.created', data:{form:{id:'frm_..', sessionID, title, fields:[{key,title,description,options:[{value,label,description}],custom}]}}}
        const isFormReq = et2 === 'form.created' && !!p?.form?.id
        const isFormDone = (et2 === 'form.replied' || et2 === 'form.cancelled') && !!(p?.id || p?.form?.id)
        if (isPermReq) {
          const id = p.id, sid = p.sessionID
          const tn = p.action || p.permission || p.tool || 'unknown'
          const pl: string[] = Array.isArray(p.resources) ? p.resources : (Array.isArray(p.patterns) ? p.patterns : [])
          const sv: string[] = Array.isArray(p.save) ? p.save : []
          const mt = p.metadata || {}
          const tu = ownerOf(sid)
          const zh = TOOLZH[tn] || ''
          log(`PERM: ${tn} res=${pl.slice(0, 3).join(' | ').substring(0, 120)} id=${id} sid=${sid} to=${tu || 'IGNORED(not ours)'}`)
          if (!tu) return
          // A single logical permission is re-announced with fresh event ids while it stays
          // pending; key on the per_ id so the user is asked once, not six times.
          if (PP.has(id) || PN.has(id)) { log(`PERM DUPLICATE: ${id}, skip`); return }
          const res = pl.slice(0, 5).map((x: string) => '  ' + String(x).substring(0, 300)).join('\n')
          let dt = ''
          if (mt.command && !pl.some((x: string) => String(x).includes(String(mt.command)))) dt += `\n命令: ${String(mt.command).substring(0, 300)}`
          if (mt.filepath || mt.file || mt.path) dt += `\n文件: ${mt.filepath || mt.file || mt.path}`
          if (mt.diff) dt += `\n改动: ${String(mt.diff).substring(0, 300)}`
          if (p.message) dt += `\n说明: ${String(p.message).substring(0, 200)}`
          const sa = sv.length > 0 ? `\n始终允许会记住: ${sv.slice(0, 3).join(', ')}` : ''
          const txt = `需要授权\n工具: ${tn}${zh ? `（${zh}）` : ''}${res ? '\n对象:\n' + res : ''}${dt}${sa}`
          PN.add(id); if (PN.size > 400) PN.clear()
          PP.set(id, { u: tu, sid, tn, txt, t: Number(p.time?.created ?? p.created ?? Date.now()) || Date.now() })
          log(`PERM QUEUED: ${id} for ${tu} pending=${permList(tu).length}`)
          pumpPerm(tu)
          return
        }
        if (isPermDone) {
          const rid = p.requestID || p.id
          if (rid && PP.has(rid)) {
            const i = PP.get(rid)
            if (!PC.has(rid)) sr('', i.u, `工具 ${i.tn} 已在终端处理 (${p.reply ?? p.decision})`)
            PP.delete(rid); PN.delete(rid)
            advancePerm(i.u, rid)
          }
          PC.delete(rid)
          return
        }
        if (isQuestion) {
          const id = p.id, sid = p.sessionID || p.session_id || p.sessionId
          const tu = ownerOf(sid)
          log(`QUESTION sid=${sid} id=${id} to=${tu || 'IGNORED(not ours)'}`)
          if (!tu) return
          if (PQ.has(id)) { log(`QUESTION DUPLICATE: ${id}, skip`); return }
          PQ.set(id, { u: tu, sid })
          let t = ''
          const questions = Array.isArray(p.questions) ? p.questions : []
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
          return
        }
        if (isFormReq) {
          const fm = p.form
          const id = fm.id, sid = fm.sessionID
          const bound = ownerOf(sid)
          // A question blocks its session waiting for a human, on any session (terminal
          // sessions are not in US). kind=question forms go to every bound user; other
          // forms (settings etc.) only for their session's owner.
          const targets = bound ? [bound] : (fm.metadata?.kind === 'question' && US.size > 0 ? [...US.keys()] : [])
          log(`FORM sid=${sid} id=${id} to=${bound || (targets.length ? 'ALL-BOUND(question)' : 'IGNORED')}`)
          if (!targets.length) return
          if (PQ.has(id)) { log(`FORM DUPLICATE: ${id}, skip`); return }
          const fields = Array.isArray(fm.fields) ? fm.fields : []
          let t = ''
          for (const f of fields) {
            if (f.title) t += `${f.title}\n`
            if (f.description) t += `${f.description}\n`
            if (Array.isArray(f.options)) f.options.forEach((o: any, i: number) => {
              t += `${i + 1}. ${typeof o === 'string' ? o : (o.label || o.value || '')}${(typeof o === 'object' && o.description) ? ' - ' + o.description : ''}\n`
            })
          }
          if (!t) t = 'OpenCode Form'
          if (fields.length > 1) t += `\n（共 ${fields.length} 个字段，回复作用于第 1 个；复杂表单请在终端处理）`
          for (const tu of targets) PQ.set(id, { u: tu, sid, fields })
          ;(async () => {
            let st = ''
            try { const vr = await fetch(`${BU}/api/session/${encodeURIComponent(sid)}`, { headers: mkH() }); if (vr.ok) { const vj = await vr.json(); const vs = vj.data || vj; st = String(vs?.title || '').replace(/\s+/g, ' ').trim() } } catch {}
            t += `\n\n会话: ${st ? st + ' | ' : ''}${sid}`
            for (const tu of targets) {
              log(`FORM -> ${tu}: ${t.substring(0, 120)}`)
              sj({ type: 'message.send', request_id: `q_${id}`, to: tu, content: t })
            }
          })()
          return
        }
        if (isFormDone) {
          const id = p?.id || p?.form?.id
          if (id && PQ.has(id)) { PQ.delete(id); log(`FORM settled: ${id}`) }
          return
        }
      }

      const hmsg = async (m: any) => {
        log(`MSG ${m.sender_name || m.from}: ${(m.content || '').substring(0, 80)}`)
        const uid = m.from; let ct = (m.content || '').trim()
        const parseReply = (t: string): string | null => { const l = t.toLowerCase(); if (l === '1' || l === 'once' || l === '允许') return 'once'; if (l === '2' || l === 'always' || l === '始终允许') return 'always'; if (l === '3' || l === 'reject' || l === '拒绝') return 'reject'; return null }
        const r = parseReply(ct)
        if (r) {
          // Answer the request that is actually on screen; fall back to the oldest pending one.
          const shown = SHOWN.get(uid) || ''
          const pe = permList(uid)
          const pickEntry = (shown && PP.has(shown)) ? [shown, PP.get(shown)] : (pe[0] || null)
          let rid = pickEntry ? String(pickEntry[0]) : '', psid = pickEntry?.[1]?.sid || '', ptn = pickEntry?.[1]?.tn || ''
          if (!rid) {
            // Permission asked before this process started (or before a hot reload): adopt it from the server.
            try {
              const lr = await fetch(`${BU}/api/permission/request`, { headers: mkH() })
              if (lr.ok) {
                const lj = await lr.json(); const arr = Array.isArray(lj.data) ? lj.data : (Array.isArray(lj) ? lj : [])
                const mine = arr.filter((q: any) => US.get(uid) && q.sessionID === US.get(uid).sid)
                const pick = mine[0] || null
                if (pick) {
                  rid = pick.id; psid = pick.sessionID; ptn = pick.action || 'unknown'
                  const pl0: string[] = Array.isArray(pick.resources) ? pick.resources : []
                  PP.set(rid, { u: uid, sid: psid, tn: ptn, t: Number(pick.time?.created ?? pick.created ?? Date.now()) || Date.now(), txt: `需要授权\n工具: ${ptn}${TOOLZH[ptn] ? `（${TOOLZH[ptn]}）` : ''}${pl0.length ? '\n对象:\n' + pl0.slice(0, 5).map((x: string) => '  ' + String(x).substring(0, 300)).join('\n') : ''}` })
                  log(`PERM adopt ${rid} (${ptn}) for ${uid}`)
                }
                else log(`PERM reply: no pending request for ${uid} (pending=${arr.length})`)
              }
            } catch (e: any) { log(`PERM adopt err: ${e?.message}`) }
          }
          if (rid) {
            let perr = ''
            try { const pres = await fetch(`${BU}/api/session/${encodeURIComponent(psid)}/permission/${encodeURIComponent(rid)}/reply`, { method: 'POST', headers: mkH('application/json'), body: JSON.stringify({ decision: r }) }); if (!pres.ok) perr = ` (HTTP ${pres.status} ${(await pres.text()).substring(0, 160)})` } catch (e: any) { perr = ` (失败: ${e?.message || e})` }
            PP.delete(rid); PN.delete(rid)
            const lb = r === 'reject' ? '已拒绝' : r === 'always' ? '已始终允许' : '已允许一次'
            if (perr) {
              log(`Permission reply ${rid} failed:${perr}`)
              const gone = /HTTP 404/.test(perr)
              if (gone) { PC.add(rid); advancePerm(uid, rid) }
              sr(m.request_id, uid, gone ? '该授权请求已失效（会话已删除或已在终端处理），已忽略。' : `授权回复失败:${perr}`)
              return
            }
            PC.add(rid)
            const left = advancePerm(uid, rid)
            sr(m.request_id, uid, `工具 ${ptn}: ${lb}` + (left > 0 ? `\n还有 ${left} 条待授权，继续发下一条` : ''))
            return
          }
          log(`PERM reply ${r} but nothing pending for ${uid}, check question queue`)
        }
        let qe = [...PQ.entries()].filter(([, v]) => v.u === uid)
        if (qe.length === 0) {
          // Forms raised before this process started (or before a hot reload): adopt them from the server.
          try {
            const fr = await fetch(`${BU}/api/form`, { headers: mkH() })
            if (fr.ok) {
              const fj = await fr.json(); const farr = Array.isArray(fj?.data) ? fj.data : (Array.isArray(fj) ? fj : [])
              const mine = farr.filter((fm: any) => US.get(uid) && fm?.id && fm.sessionID === US.get(uid).sid && fm.metadata?.kind === 'question')
              for (const fm of mine) {
                if (PQ.has(fm.id)) continue
                const fields = Array.isArray(fm.fields) ? fm.fields : []
                let t = ''
                for (const f of fields) {
                  if (f.title) t += `${f.title}\n`
                  if (f.description) t += `${f.description}\n`
                  if (Array.isArray(f.options)) f.options.forEach((o: any, i: number) => { t += `${i + 1}. ${typeof o === 'string' ? o : (o.label || o.value || '')}\n` })
                }
                if (!t) t = 'OpenCode Form'
                PQ.set(fm.id, { u: uid, sid: fm.sessionID, fields })
                try { const vr = await fetch(`${BU}/api/session/${encodeURIComponent(fm.sessionID)}`, { headers: mkH() }); if (vr.ok) { const vj = await vr.json(); const vs = vj.data || vj; const st = String(vs?.title || '').replace(/\s+/g, ' ').trim(); t += `\n\n会话: ${st ? st + ' | ' : ''}${fm.sessionID}` } } catch {}
                log(`FORM adopt ${fm.id} for ${uid}`)
                sj({ type: 'message.send', request_id: `q_${fm.id}`, to: uid, content: t })
              }
              qe = [...PQ.entries()].filter(([, v]) => v.u === uid)
            }
          } catch (e: any) { log(`FORM adopt err: ${e?.message}`) }
        }
        if (qe.length > 0) {
          const [rid, qi] = qe[0]; const n = parseInt(ct)
          const isForm = Array.isArray(qi.fields)
          const f0 = isForm ? (qi.fields[0] || {}) : null
          const fkey = f0?.key || 'q0'
          const formReply = async (answer: any): Promise<string> => {
            try { const qres = await fetch(`${BU}/api/session/${encodeURIComponent(qi.sid)}/form/${encodeURIComponent(rid)}/reply`, { method: 'POST', headers: mkH('application/json'), body: JSON.stringify({ answer }) }); return qres.ok ? '' : ` (HTTP ${qres.status})` } catch (e: any) { return ` (失败: ${e?.message || e})` }
          }
          if (!isNaN(n) && n >= 1) {
            let qerr = ''
            if (isForm) {
              const opts = Array.isArray(f0?.options) ? f0.options : []
              const pick = opts[n - 1]
              qerr = pick ? await formReply({ [fkey]: (typeof pick === 'string' ? pick : pick.value) }) : ' (无此选项)'
            } else {
              try { const qres = await fetch(`${BU}/api/session/${encodeURIComponent(qi.sid)}/question/${encodeURIComponent(rid)}/reply`, { method: 'POST', headers: mkH('application/json'), body: JSON.stringify({ answers: [[String(n)]] }) }); if (!qres.ok) qerr = ` (HTTP ${qres.status})` } catch (e: any) { qerr = ` (失败: ${e?.message || e})` }
            }
            PQ.delete(rid); if (qerr) { log(`Stale question ${rid} for ${uid}: ${qerr}, fall through`) } else { sr(m.request_id, uid, `已回复选项 ${n}`); return }
          }
          if (ct.length > 0 && !ct.startsWith('/')) {
            let qerr = ''
            if (isForm) qerr = await formReply({ [fkey]: ct })
            else { try { const qres = await fetch(`${BU}/api/session/${encodeURIComponent(qi.sid)}/question/${encodeURIComponent(rid)}/reply`, { method: 'POST', headers: mkH('application/json'), body: JSON.stringify({ answers: [[ct]] }) }); if (!qres.ok) qerr = ` (HTTP ${qres.status})` } catch (e: any) { qerr = ` (失败: ${e?.message || e})` } }
            PQ.delete(rid); if (qerr) { log(`Stale question ${rid} for ${uid}: ${qerr}, fall through to normal processing`) } else { sr(m.request_id, uid, `已回复: ${ct.substring(0, 120)}`); return }
          }
        }
        if (r) { log(`reply "${ct}" matched nothing pending, not forwarding to AI`); sr(m.request_id, uid, `当前没有待处理的授权或选择（本节点 appId=${c.appId}）。\n若这是在另一台机器上发起的请求：用 @别名 前缀重发，或先发 /switch <别名> 把会话绑到那台机器。`); return }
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
        if (ct === '/new' || ct.startsWith('/new ')) {
          const oldSid = US.get(uid)?.sid
          const oldMp = US.get(uid)?.mp
          for (const [k, v] of [...PP.entries()]) { if (v.u === uid) { PP.delete(k); if (oldSid && v.sid === oldSid) PC.add(k) } }
          for (const [k, v] of [...PQ.entries()]) { if (v.u === uid) PQ.delete(k) }
          US.delete(uid); saveUS(); sessionListCache.delete(uid)
          try {
            const r = await fetch(`${BU}/api/session`, { method: 'POST', headers: mkH('application/json'), body: '{}' })
            const d = await r.json(); const nsid = d.data?.id || d.id
            if (!nsid) { sr(m.request_id, uid, `新建会话失败: ${JSON.stringify(d).substring(0, 300)}`); return }
            const keepMp = oldMp
            if (keepMp) { try { await fetch(`${BU}/api/session/${encodeURIComponent(nsid)}/model`, { method: 'POST', headers: mkH('application/json'), body: JSON.stringify({ model: keepMp }) }) } catch {} }
            US.set(uid, { sid: nsid, la: Date.now(), mp: keepMp }); saveUS()
            log(`/new ${uid}: ${oldSid || '(none)'} -> ${nsid}${keepMp ? ` model=${keepMp.providerID}/${keepMp.id}` : ''}`)
            const rest = ct.slice(4).trim()
            if (!rest) { sr(m.request_id, uid, `已开启新会话${oldSid ? `，旧会话 ${oldSid}` : ''}${keepMp ? `，模型沿用 ${keepMp.providerID}/${keepMp.id}` : ''}`); return }
            ct = rest
          } catch (e: any) { sr(m.request_id, uid, `新建会话异常: ${e?.message || e}`); return }
        }
        if (ct === '/model' || ct.startsWith('/model ') || ct === '/models' || ct.startsWith('/models ')) {
          const arg = ct.replace(/^\/models?\s*/, '').trim()
          try {
            let us2 = US.get(uid)
            if (!us2) {
              const cr = await fetch(`${BU}/api/session`, { method: 'POST', headers: mkH('application/json'), body: '{}' })
              const cj = await cr.json(); const csid = cj.data?.id || cj.id
              if (!csid) { sr(m.request_id, uid, `创建会话失败: ${JSON.stringify(cj).substring(0, 200)}`); return }
              us2 = { sid: csid, la: Date.now() }; US.set(uid, us2); saveUS(); log(`New session ${uid}: ${csid} (by /model)`)
            }
            if (!arg || arg.toLowerCase() === 'list') {
              const lr = await fetch(`${BU}/api/model`, { headers: mkH() })
              if (!lr.ok) { sr(m.request_id, uid, `获取模型列表失败 HTTP ${lr.status}`); return }
              const ljj = await lr.json(); const mlist = (ljj.data || ljj).filter((x: any) => x.type !== 'embedding')
              const cur = mlist.find((x: any) => x.providerID === us2.mp?.providerID && x.modelID === us2.mp?.id) ? `${us2.mp.providerID}/${us2.mp.id}` : '(默认)'
              const cnt: Record<string, number> = {}; for (const x of mlist) cnt[x.providerID] = (cnt[x.providerID] || 0) + 1
              const lines = Object.keys(cnt).sort().map((k) => `${k}(${cnt[k]})`)
              let names = mlist.map((x: any) => `${x.providerID}/${x.modelID}` + (x.name && String(x.name).toLowerCase() !== String(x.modelID).toLowerCase() ? `  (${x.name})` : '')).sort()
              if (names.length > 60) names = names.slice(0, 60).concat([`...(共${names.length}个)`])
              sr(m.request_id, uid, `当前: ${cur}\n提供商: ${lines.join(' ')}\n${names.join('\n')}`)
              return
            }
            const lr = await fetch(`${BU}/api/model`, { headers: mkH() })
            const ljj = await lr.json(); const mlist = ljj.data || ljj
            const lc = arg.toLowerCase()
            // Accept every spelling a user is likely to copy: provider/id, bare id, display name,
            // and provider/display-name (the UI shows names like "omni-all-ds4" while the real id
            // is "all-ds4", so `prov/name` must resolve too).
            const keysOf = (x: any) => [`${x.providerID}/${x.modelID}`, String(x.modelID || ''), `${x.providerID}/${x.name || ''}`, String(x.name || '')].filter(Boolean).map((s) => String(s).toLowerCase())
            const bare = lc.replace(/^[^/]+\//, '')
            let hit = mlist.find((x: any) => keysOf(x).includes(lc))
              || mlist.find((x: any) => keysOf(x).includes(bare))
            if (!hit) {
              const cands = mlist.filter((x: any) => keysOf(x).some((k: string) => k.includes(lc)) || keysOf(x).some((k: string) => k.includes(bare)))
              if (cands.length === 1) hit = cands[0]
              else {
                const tip = cands.length > 1 ? cands.slice(0, 15).map((x: any) => `${x.providerID}/${x.modelID}`).join('\n') : mlist.filter((x: any) => `${x.providerID}/${x.modelID}`.toLowerCase().includes(bare.slice(0, 4))).slice(0, 10).map((x: any) => `${x.providerID}/${x.modelID}`).join('\n')
                sr(m.request_id, uid, `未找到模型: ${arg}\n用法: /model <提供商>/<模型id>，如 /model omni/all-ds4${tip ? `\n相近:\n${tip}` : ''}`)
                return
              }
            }
            const ar = await fetch(`${BU}/api/session/${encodeURIComponent(us2.sid)}/model`, { method: 'POST', headers: mkH('application/json'), body: JSON.stringify({ model: { id: hit.modelID, providerID: hit.providerID } }) })
            if (!ar.ok && ar.status !== 204) { sr(m.request_id, uid, `切换失败 HTTP ${ar.status}: ${(await ar.text()).substring(0, 200)}`); return }
            us2.mp = { id: hit.modelID, providerID: hit.providerID }; saveUS()
            log(`/model ${uid}: -> ${hit.providerID}/${hit.modelID}`)
            sr(m.request_id, uid, `已切换模型: ${hit.providerID}/${hit.modelID}`)
          } catch (e: any) { sr(m.request_id, uid, `模型操作异常: ${e?.message || e}`) }
          return
        }
        // leaving the temp-watch state: any non-/session message (prompt or other command) means the user is back on the bound session
        if (ct === '/session' || ct.startsWith('/session ') || ct === '/sessions' || ct.startsWith('/sessions ')) {
          // /session              -> show the session this user is currently bound to
          // /session list         -> recent 10 sessions, numbered 0-9, current one marked
          // /session <NO.>        -> rebind by the number from /session list
          // /session <sid> <content> -> one-off reply to that session, WITHOUT rebinding
          // /session <sid>        -> rebind the user to that session (prefix match tolerated)
          const rest = ct.replace(/^\/sessions?\s*/, '').trim()
          const arg = rest.split(/\s+/)[0] || ''
          const content = rest.length > arg.length ? rest.slice(arg.length).trim() : ''
          const dts = (n: any) => { try { const d = new Date(Number(n)); return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` } catch { return '' } }
          try {
            if (!arg || arg.toLowerCase() === 'this') {
              const cur2 = US.get(uid)
              if (!cur2) { sr(m.request_id, uid, '当前会话: (无，下一条消息会自动创建)\n用 /session list 查看最近会话'); return }
              let title = '', mdl = ''
              const vr = await fetch(`${BU}/api/session/${encodeURIComponent(cur2.sid)}`, { headers: mkH() })
              if (vr.ok) { const vj = await vr.json(); const vs = vj.data || vj; title = vs.title || ''; const vm = vs.model; if (vm) mdl = `${vm.providerID || ''}/${vm.id || vm.modelID || ''}` }
              sr(m.request_id, uid, `当前会话: ${cur2.sid}${title ? `\n标题: ${title}` : ''}${mdl ? `\n模型: ${mdl}` : ''}\n用法: /session <0-9> 或 /session <sid> 切换, /session list 列出最近会话, /session <0-9/sid> <内容> 临时回复指定会话`)
              return
            }
            if (arg.toLowerCase() === 'list') {
              const lr = await fetch(`${BU}/api/session?limit=10`, { headers: mkH() })
              if (!lr.ok) { sr(m.request_id, uid, `获取会话列表失败 HTTP ${lr.status}`); return }
              const lj = await lr.json(); const ls = (Array.isArray(lj.data || lj) ? (lj.data || lj) : []).slice(0, 10)
              sessionListCache.set(uid, { at: Date.now(), sessions: ls })
              const curSid = US.get(uid)?.sid
              const lines = ls.map((x: any, i: number) => `${i}. ${x.id === curSid ? '▶' : '·'} ${x.id}${x.title ? ' | ' + String(x.title).replace(/\s+/g, ' ').substring(0, 44) : ''}${x.time?.updated ? '  ' + dts(x.time.updated) : ''}`)
              sr(m.request_id, uid, `最近会话(0-9，▶=当前):\n${lines.join('\n') || '(空)'}\n切换: /session <0-9>（按上方序号）或 /session <sid>`)
              return
            }
            // resolve a session name: exact id first, then a unique-prefix lookup (sids are long, users paste fragments).
            // undefined = not found; {sid:'',vs:null} = ambiguous (hint already sent)
            const probe = async (s: string) => { const vr = await fetch(`${BU}/api/session/${encodeURIComponent(s)}`, { headers: mkH() }); if (vr.ok) { const vj = await vr.json(); return vj.data || vj } return null }
            const resolve = async (name: string): Promise<{ sid: string; vs: any } | undefined> => {
              // A single digit is a list index, not a session-id prefix.
              // Prefer the exact list shown to this user; refresh it when missing or stale.
              if (/^[0-9]$/.test(name)) {
                const cached = sessionListCache.get(uid)
                let sessions: any[] | null = cached && Date.now() - cached.at <= SESSION_LIST_TTL ? cached.sessions : null
                if (!sessions) {
                  const lr = await fetch(`${BU}/api/session?limit=10`, { headers: mkH() })
                  if (lr.ok) {
                    const lj = await lr.json(); sessions = (Array.isArray(lj.data || lj) ? (lj.data || lj) : []).slice(0, 10)
                    sessionListCache.set(uid, { at: Date.now(), sessions })
                  }
                }
                const picked = sessions ? sessions[Number(name)] : null
                if (!picked || !picked.id) { sr(m.request_id, uid, `序号不存在: ${name}\n用 /session list 查看最近会话`); return { sid: '', vs: null } }
                return { sid: picked.id, vs: picked }
              }
              let sid2 = name, vs: any = await probe(sid2)
              if (!vs) {
                const lr = await fetch(`${BU}/api/session?limit=200`, { headers: mkH() })
                if (lr.ok) {
                  const lj = await lr.json(); const ls = lj.data || lj
                  const bare = sid2.startsWith('ses') ? sid2 : 'ses_' + sid2
                  const cands = (Array.isArray(ls) ? ls : []).filter((x: any) => x.id === sid2 || x.id === bare || x.id.startsWith(sid2) || x.id.startsWith(bare))
                  if (cands.length === 1) { sid2 = cands[0].id; vs = cands[0] }
                  else if (cands.length > 1) { sr(m.request_id, uid, `前缀不唯一，请补全:\n${cands.slice(0, 8).map((x: any) => x.id).join('\n')}`); return { sid: '', vs: null } }
                }
              }
              return vs ? { sid: sid2, vs } : undefined
            }
            if (content) {
              // "/session <sid> <content>": one-off reply to another session without rebinding.
              // The watcher temporarily follows the target session so its answer reaches WeChat.
              const rs = await resolve(arg)
              if (rs === undefined) { sr(m.request_id, uid, `会话不存在: ${arg}\n用 /session list 查看最近会话`); return }
              if (!rs.sid) return
              try {
                const pr = await fetch(`${BU}/api/session/${encodeURIComponent(rs.sid)}/prompt`, { method: 'POST', headers: mkH('application/json'), body: JSON.stringify({ text: content, delivery: 'queue' }) })
                if (!pr.ok && pr.status !== 204) { sr(m.request_id, uid, `临时回复失败 HTTP ${pr.status}: ${(await pr.text()).substring(0, 200)}`); return }
                log(`/session temp ${uid}: -> ${rs.sid} (${content.substring(0, 60)})`)
                sr(m.request_id, uid, `已临时回复到 ${rs.sid}${rs.vs?.title ? `\n标题: ${rs.vs.title}` : ''}\n该会话的最终结果会转发到这里`)
              } catch (e: any) { sr(m.request_id, uid, `临时回复异常: ${e?.message || e}`) }
              return
            }
            // switch: rebind the user
            const rs = await resolve(arg)
            if (rs === undefined) { sr(m.request_id, uid, `会话不存在: ${arg}\n用 /session list 查看最近会话`); return }
            if (!rs.sid) return
            const sid2 = rs.sid, vs: any = rs.vs
            const oldSid2 = US.get(uid)?.sid
            if (oldSid2 && oldSid2 !== sid2) {
              // leaving the old session behind: its pending permission prompts are stale for us now
              for (const [k, v] of [...PP.entries()]) { if (v.u === uid && v.sid === oldSid2) { PP.delete(k); PC.add(k) } }
            }
            const vm = vs.model
            const mp2 = vm && (vm.id || vm.modelID) ? { id: vm.id || vm.modelID, providerID: vm.providerID } : null
            US.set(uid, { sid: sid2, la: Date.now(), mp: mp2 }); saveUS()
            log(`/session ${uid}: ${oldSid2 || '(none)'} -> ${sid2}${mp2 ? ` model=${mp2.providerID}/${mp2.id}` : ''}`)
            sr(m.request_id, uid, `已切换会话: ${sid2}${vs.title ? `\n标题: ${vs.title}` : ''}${mp2 ? `\n模型: ${mp2.providerID}/${mp2.id}` : ''}\n下一条消息将发到这个会话`)
          } catch (e: any) { sr(m.request_id, uid, `会话操作异常: ${e?.message || e}`) }
          return
        }
        if (ct === '/help') { sr(m.request_id, uid, '可用命令:\n/new - 开新会话(/new 问题 直接带问题开新会话)\n/model - 列出模型\n/model <id> - 切换模型(如 /model all-ds4)\n/session - 查看当前会话\n/session list - 列出最近 10 个会话并编号 0-9\n/session <0-9> - 按列表序号切换会话\n/session <sid> - 按完整 sid 或前缀切换会话\n/session <0-9/sid> <内容> - 临时给指定会话发内容(不改绑定，回复转发到这里)\n/help - 帮助\n结果模式: 每轮只转发最终结果一条, 中间过程不发送; 所有活动会话的结果都会推送; 你的回复只进入当前绑定会话; 重启漏掉的结果会自动补发\n其他 /xxx 命令自动交给 opencode 后端执行(如 /init /review /goal)'); return }
        const cmdName = ct.startsWith('/') ? ct.slice(1).split(/\s/)[0] : ''
        try {
          let us = US.get(uid)
          if (!us) { try { const r = await fetch(`${BU}/api/session`, { method: 'POST', headers: mkH('application/json'), body: '{}' }); const d = await r.json(); const sid = d.data?.id || d.id; if (!sid) { sr(m.request_id, uid, `OpenCode 创建会话失败: ${JSON.stringify(d).substring(0, 400)}`); return } us = { sid, la: Date.now(), mp: null }; US.set(uid, us); saveUS(); log(`New session ${uid}: ${sid}`) } catch (e: any) { const em = e?.message || String(e); sr(m.request_id, uid, `OpenCode 创建会话异常: ${em}`); return } }
          us.la = Date.now()
          // persist the refreshed la (throttled): without this every takeover reloaded the
          // stale la from disk and a busy-but-not-rebound user expired out of US after 7 days,
          // silently dropping question/form forwarding (US loaded 0).
          if (!usLastSave || Date.now() - usLastSave > 600000) { usLastSave = Date.now(); saveUS() }
          let sid = us.sid
          let baseCount = 0
          try { const lr = await fetch(`${BU}/api/session/${encodeURIComponent(sid)}/message?limit=100&order=asc`, { headers: mkH() }); if (lr.ok) { const ld = await lr.json(); const msgs = ld.data || ld; if (Array.isArray(msgs)) baseCount = msgs.length } } catch {}
          log(`POST ${cmdName ? 'command /' + cmdName : 'prompt'} /session/${sid} (baseCount=${baseCount})`)
          let ar: any
          const mkBody = () => cmdName ? JSON.stringify({ name: cmdName, text: ct, delivery: 'queue' }) : JSON.stringify({ text: ct, delivery: 'queue' })
          const mkUrl = (s: string) => cmdName ? `${BU}/api/session/${encodeURIComponent(s)}/command` : `${BU}/api/session/${encodeURIComponent(s)}/prompt`
          try { ar = await fetch(mkUrl(sid), { method: 'POST', headers: mkH('application/json'), body: mkBody() }) } catch (e: any) { const msg = `OpenCode ${cmdName ? 'command' : 'prompt_async'} 异常: ${e?.message || e}`; log(`Error: ${msg}`); sr(m.request_id, uid, msg); return }
          log(`post status=${ar.status}`)
          let errBody = ''
          if (ar.status === 404) {
            errBody = await ar.text()
            log(`post 404 body=${errBody.substring(0, 200)}`)
            if (errBody.includes('CommandNotFoundError')) {
              let tip = ''
              try { const lcr = await fetch(`${BU}/api/command`, { headers: mkH() }); if (lcr.ok) { const lcj = await lcr.json(); tip = (lcj.data || lcj).map((x: any) => '/' + x.name).join(' ') } } catch {}
              sr(m.request_id, uid, `未知命令: /${cmdName}${tip ? `\n后端可用: /new /model /help ${tip}` : ''}`)
              return
            }
            // stale session (SessionNotFoundError): rebuild and retry once
            log(`stale session ${sid}, recreating for ${uid}`)
            try {
              const r2 = await fetch(`${BU}/api/session`, { method: 'POST', headers: mkH('application/json'), body: '{}' })
              const d2 = await r2.json(); const nsid = d2.data?.id || d2.id
              if (!nsid) { sr(m.request_id, uid, `会话已失效且重建失败: ${JSON.stringify(d2).substring(0, 200)}`); US.delete(uid); saveUS(); return }
              us = { sid: nsid, la: Date.now(), mp: us.mp || null }
              US.set(uid, us); saveUS()
              sid = nsid; baseCount = 0
              log(`rebuilt session ${uid}: ${nsid}, retrying post`)
              if (us.mp) { try { await fetch(`${BU}/api/session/${encodeURIComponent(nsid)}/model`, { method: 'POST', headers: mkH('application/json'), body: JSON.stringify({ model: us.mp }) }) } catch {} }
              ar = await fetch(mkUrl(sid), { method: 'POST', headers: mkH('application/json'), body: mkBody() })
              log(`retry post status=${ar.status}`)
            } catch (e: any) { sr(m.request_id, uid, `会话重建异常: ${e?.message || e}`); return }
          }
          if (!ar.ok) { const tb = errBody || await ar.text(); log(`post error: ${tb.substring(0, 300)}`); sr(m.request_id, uid, `OpenCode 请求失败 (HTTP ${ar.status}): ${tb.substring(0, 600)}`); return }
          // This turn is now forwarded by the poll loop below: the always-on watcher
          // must stand down (wtBusy) until the loop exits so nothing is sent twice.
          wtBusy = true
          const pollInterval = 2500, maxPolls = 1440
          // A single turn is multi-step: reasoning -> tool -> text -> tool -> text ... Keep polling
          // until the separate `idle` message says the turn is over, but deliver ONLY the turn's
          // final text in ONE message (2026-12-06: user asked for results, not step-by-step
          // process). The ack + heartbeats below cover the "is it still working?" feedback.
          let fileParts: any[] = [], finished = false, sentAny = false, sentCount = 0, lastText = ''
          let allText = ''
          let lastAsst: any[] = []
          let progressCount = 0, lastBeatPoll = -999
          // Shared with the always-on watcher: whichever loop forwards a text step or
          // a tool progress line first adds its key here, so one turn never reaches
          // WeChat twice no matter which side triggered it.
          const sentAsst = wtSetOf(wtTextSeen, sid), fileKeys = new Set<string>(), toolSent = wtSetOf(wtToolSeen, sid)
          // Immediate ack: a turn can run for minutes, the user must see that the message arrived.
          try { sr(`${m.request_id}_ack`, uid, '🚀 收到，开始处理…') } catch {}
          // A file is shipped when the assistant writes #C:\abs\path# in a message; that marker is
          // stripped from the chat text because the file arrives as a real attachment instead.
          const stripFileMarkers = (t2: string) => t2.replace(/#([^#\r\n]{1,400})#/g, (s0: string, p1: string) => { try { return existsSync(p1.trim()) ? '' : s0 } catch { return s0 } })
          // v2 pagination: order=desc returns the NEWEST page. Taking order=asc&limit=N gave the
          // OLDEST N, so once a session had more than N messages the poll never saw the new reply
          // and silently timed out at 900s while the UI showed the turn as finished.
          const t0 = Date.now()
          const prevIds = new Set<string>()
          try { const lr0 = await fetch(`${BU}/api/session/${encodeURIComponent(sid)}/message?limit=40&order=desc`, { headers: mkH() }); if (lr0.ok) { const l0 = await lr0.json(); const a0 = Array.isArray(l0.data) ? l0.data : []; for (const m0 of a0) if (m0?.id) prevIds.add(m0.id) } } catch {}
          let stable = 0, lastSig = ''
          for (let i = 0; i < maxPolls; i++) {
            await new Promise(r => setTimeout(r, pollInterval))
            try {
              const pr = await fetch(`${BU}/api/session/${encodeURIComponent(sid)}/message?limit=40&order=desc`, { headers: mkH() })
              if (!pr.ok) { if (i % 20 === 0) log(`Poll ${i+1}: http ${pr.status}`); continue }
              const pd = await pr.json()
              const msgs: any[] = Array.isArray(pd.data) ? pd.data : (Array.isArray(pd) ? pd : [])
              const fresh = msgs.filter((x: any) => x && x.id && !prevIds.has(x.id) && (x.time?.created ?? 0) >= t0 - 3000)
              const sig = fresh.map((x: any) => x.id + ':' + (Array.isArray(x.content) ? x.content.length : 0)).join(',')
              if (sig === lastSig) stable++; else { lastSig = sig; stable = 0 }
              const idles = fresh.filter((x: any) => x.type === 'idle')
              const idle = idles.length ? idles[0] : null
              const asst = fresh.filter((x: any) => x.type === 'assistant').sort((a: any, b: any) => (a.time?.created || 0) - (b.time?.created || 0))
              lastAsst = asst
              if (i % 20 === 0) log(`Poll ${i+1}: fresh=${fresh.length} [${fresh.map((x: any) => x.type).join('|').substring(0, 80)}] idle=${!!idle} stable=${stable} sent=${sentCount}`)
              // Progress stream: tool calls are what makes a turn long, so report the important ones
              // in one short WeChat line per poll (a step alone has no text, which is why the user
              // used to get exactly one message per question). wtToolLines=0 disables this stream.
              const progLines: string[] = []
              if (wtToolLines > 0) for (const a2 of asst) {
                for (const p of (Array.isArray(a2.content) ? a2.content : [])) {
                  if (p?.type !== 'tool') continue
                  const tn = p.name || p.tool || 'tool'
                  const tkey = `${a2.id}:${tn}:${p?.state?.status || ''}:${(p?.state?.input?.command || p?.state?.input?.path || '').toString().slice(0, 40)}`
                  if (toolSent.has(tkey)) continue
                  const st = p?.state?.status || ''
                  if (st !== 'running' && st !== 'completed') continue
                  toolSent.add(tkey)
                  if (progressCount >= 12) continue
                  const inp: any = p?.state?.input || {}
                  const det = String(inp.command || inp.path || inp.filePath || inp.pattern || inp.query || inp.url || inp.description || '').replace(/\s+/g, ' ').trim().slice(0, 70)
                  progressCount++
                  progLines.push(`${st === 'running' ? '🔧' : '✅'} ${tn}${det ? ': ' + det : ''}`)
                }
              }
              if (progLines.length) sr(`${m.request_id}_p${progressCount}`, uid, progLines.slice(0, 3).join('\n'))
              for (let k = 0; k < asst.length; k++) {
                const a2 = asst[k]
                const parts = Array.isArray(a2.content) ? a2.content : []
                for (const p of parts) {
                  const cc = p?.state?.content
                  if (p?.type === 'tool' && Array.isArray(cc)) for (const c of cc) if (c?.type === 'file') {
                    const key = `${a2.id}:${c.uri || c.name || ''}`
                    if (!fileKeys.has(key)) { fileKeys.add(key); fileParts.push({ uri: c.uri, filePath: c.uri, fileName: c.name || 'file', name: c.name || 'file', mimeType: c.mime, mime: c.mime }) }
                  }
                }
                if (sentAsst.has(a2.id)) continue
                const txt = parts.filter((p: any) => p.type === 'text' && p.text).map((p: any) => p.text).join('').trim()
                if (!txt) continue
                // wait until this step's text stops growing: completed, superseded by a newer
                // step, or the turn's idle arrived. (Providers with reasoning-only steps put
                // whitespace in text parts; those were already skipped above.)
                const ready = !!a2.time?.completed || k < asst.length - 1 || !!idle
                if (!ready) continue
                sentAsst.add(a2.id)
                if (txt === lastText) { log(`Poll ${i+1}: skip duplicate text`); continue }
                lastText = txt; sentAny = true; sentCount++
                allText += txt + '\n'
                log(`Poll ${i+1}: captured text #${sentCount} (${txt.length} chars, delivered on idle)`)
              }
              if (idle && idle.outcome === 'failed') {
                const ie = idle.error
                const eTxt = `OpenCode 执行失败: ${ie?.message || ie?.type || 'unknown'}`
                log(`Poll ${i+1}: idle outcome=failed`)
                sr(`${m.request_id}_err`, uid, eTxt)
                finished = true
                break
              }
              if (idle) { finished = true; log(`Poll ${i+1}: turn finished (idle=true) sent=${sentCount}`); break }
              // A long tool keeps the transcript unchanged for minutes. Do NOT stop here: giving up
              // early is exactly why a finished turn never reached WeChat. Just send a heartbeat
              // (120 polls x 2.5s = every 5 minutes).
              if (stable >= 60 && (i - lastBeatPoll) >= 120) {
                lastBeatPoll = i
                const mins = Math.max(2, Math.round(((i + 1) * pollInterval) / 60000))
                log(`Poll ${i+1}: heartbeat (stable=${stable})`)
                sr(`${m.request_id}_beat${mins}`, uid, `⏳ 仍在处理中（已 ${mins} 分钟）…`)
              }
            } catch (e: any) { log(`Poll ${i+1} err: ${e.message}`) }
          }
          // final-only delivery: ONE message with the turn's last assistant text (the
          // flush also covers a final step that never got time.completed on some providers)
          let finalSent = false
          for (const a3 of lastAsst) {
            if (!a3 || sentAsst.has(a3.id)) continue
            const txt = (Array.isArray(a3.content) ? a3.content : []).filter((p: any) => p.type === 'text' && p.text).map((p: any) => p.text).join('').trim()
            if (!txt) { sentAsst.add(a3.id); continue }
            sentAsst.add(a3.id)
            if (txt !== lastText) { lastText = txt; sentAny = true; allText += txt + '\n' }
          }
          if (lastText) {
            const shownF = stripFileMarkers(lastText)
            if (shownF.trim()) { finalSent = true; log(`final: forward last text (${lastText.length} chars)`); sr(`${m.request_id}_fin`, uid, shownF) }
          }
          wtSave(true)
          if (!finished) {
            wtBusy = false
            // Distinguish "waiting for a human" from "model produced nothing": a pending permission
            // blocks the tool and no reply will ever arrive until it is answered.
            let waitMsg = ''
            try {
              const pr = await fetch(`${BU}/api/session/${encodeURIComponent(sid)}/permission`, { headers: mkH() })
              if (pr.ok) {
                const pj = await pr.json(); const arr = Array.isArray(pj.data) ? pj.data : []
                if (arr.length > 0) {
                  const p0 = arr[0]
                  const tn = p0.action || 'unknown'
                  const res = Array.isArray(p0.resources) ? p0.resources.slice(0, 2).join('; ').substring(0, 160) : ''
                  waitMsg = `仍在等待授权: ${tn}${res ? ' -> ' + res : ''}\n回复 1=本次允许  2=始终允许  3=拒绝`
                  log(`Polling timeout but ${arr.length} permission(s) pending -> telling user`)
                }
              }
            } catch {}
            if (!finalSent) {
              const shownT = stripFileMarkers(lastText)
              if (shownT.trim()) { finalSent = true; sr(`${m.request_id}_fto`, uid, shownT) }
            }
            if (waitMsg) sr(`${m.request_id}_to`, uid, waitMsg)
            else if (!finalSent) sr(`${m.request_id}_to`, uid, 'OpenCode 未返回内容（处理超时或模型无输出）')
            log(`Polling timeout after ${maxPolls * pollInterval / 1000}s (sent=${sentCount})`)
            wtSave(true)
            return
          }
          // ---- outgoing files ---------------------------------------------------------------
          // The bridge pushes a file to WeChat on any of these signals:
          //   1) `#C:\abs\path#` written by the assistant in any message of the turn (primary,
          //      documented in the `ilink-file-send` skill)
          //   2) a completed `read` tool call on that file (v2 uses input key `path`, older builds
          //      used `filePath` - both are accepted)
          //   3) tool output attachments (Tool.FileContent parts, collected into fileParts)
          const sendFileByPath = async (fp2: string): Promise<boolean> => {
            try { const stt = statSync(fp2); if (stt.size > 48 * 1024 * 1024) sr(`${m.request_id}_big`, uid, `文件过大未发送（${Math.round(stt.size / 1048576)}MB > 48MB）\n${fp2}`) } catch {}
            return sendFileMsg(`f_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, uid, fp2)
          }
          const sentPaths = new Set<string>()
          const trySendFile = async (fp2: string): Promise<boolean> => {
            const norm = String(fp2 || '').trim().replace(/^["'`]|["'`]$/g, '')
            if (!norm) return false
            const k = norm.replace(/\\/g, '/').toLowerCase()
            if (sentPaths.has(k)) return false
            const ok = await sendFileByPath(norm)
            if (ok) sentPaths.add(k)
            return ok
          }
          // (1) explicit markers written by the assistant this turn
          let markerSent = 0
          for (const mm of allText.matchAll(/#([^#\r\n]{1,400})#/g)) {
            const p2 = mm[1].trim()
            if (!p2 || p2.length < 3) continue
            let isF = false
            try { isF = existsSync(p2) && statSync(p2).isFile() } catch {}
            if (!isF) continue
            log(`File marker: ${p2}`)
            if (await trySendFile(p2)) markerSent++
          }
          // (2) legacy heuristic: a `read` tool that completed during THIS turn, plus a `#path#`
          // the user typed themselves. Only this turn is scanned: reading older history would
          // resend files the user did not ask for.
          const wantFile = /发给|发送|发我|发来|传给我|给我发|send|文件|附件|#.*#/i.test(ct)
          if (markerSent === 0 && wantFile) {
            for (const m2 of lastAsst) {
              for (const p of (Array.isArray(m2?.content) ? m2.content : [])) {
                if (p?.type === 'tool' && (p?.name || p?.tool) === 'read' && p?.state?.status === 'completed') {
                  const fp2 = p.state?.input?.path || p.state?.input?.filePath || p.state?.input?.file || ''
                  if (fp2) { log(`File-send detected: read tool on ${fp2}`); await trySendFile(fp2) }
                }
              }
            }
            const pm = ct.match(/#([^\s#]+)#/)
            if (pm && pm[1]) {
              const filePath = pm[1].trim()
              log(`File-send fallback from user message: ${filePath}`)
              try { if (existsSync(filePath)) await trySendFile(filePath); else log(`File-send fallback: not found: ${filePath}`) } catch {}
            }
          }
          if (!finalSent) {
            // Nothing textual was delivered (pure tool work, whitespace-only or reasoning-only
            // steps): say so instead of leaving the user waiting on silence.
            sr(m.request_id, uid, fileParts.length > 0 ? '（文件见下方）' : '✅ 已完成（本轮没有文本输出）')
          }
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
                // The upstream iLink plugin wants base64 payloads, not local paths: reuse the
                // path sender when the file is reachable, else pass file_path through as before.
                const okLocal = await trySendFile(filePath)
                if (!okLocal) {
                  log(`Sending file to bridge: ${fileName} path=${filePath}`)
                  sj({ type: 'file.send', request_id: `f_${Date.now()}`, to: uid, file_path: filePath, file_name: fileName, mime_type: mimeType })
                }
              }
            } catch (e: any) { log(`File send error: ${e.message}`) }
          }
          wtBusy = false
        } catch (e: any) {
          wtBusy = false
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

      const authProbe = async () => {
        const envPw = (typeof process !== 'undefined' && process.env && process.env.OPENCODE_SERVER_PASSWORD) || ""
        const cands: { pw: string; src: string }[] = []
        const push = (p: string, s: string) => { if (p && !cands.some((x) => x.pw === p)) cands.push({ pw: p, src: s }) }
        push(pw, pw === envPw && envPw ? "env" : "json")
        push(c.openCodePassword || "", "json")
        push(envPw, "env")
        push(c.openCodePasswordAlt || "", "json-alt")
        const svcCands: Array<[string, string]> = [
          [join(cfgDir, 'service.json'), 'cfg'],
          [join(home, '.config', 'opencode', 'service.json'), 'home'],
          [join(cfgDir, '..', 'state', 'opencode', 'service.json'), 'state'],
        ]
        for (const [sf, tag] of svcCands) {
          try {
            if (!sf || !existsSync(sf)) continue
            push(JSON.parse(readFileSync(sf, 'utf-8')).password || "", 'service.json(' + tag + ')')
          } catch {}
        }
        for (const cd of cands) {
          try {
            const r = await fetch(`${BU}/api/session?limit=1`, { headers: { Authorization: 'Basic ' + btoa(`${un}:${cd.pw}`) } })
            if (r.ok) {
              if (cd.pw !== pw) log(`AUTH source switched ${pw.substring(0, 4)}... -> ${cd.pw.substring(0, 4)}... (${cd.src})`)
              pw = cd.pw; AH = 'Basic ' + btoa(`${un}:${pw}`)
              log(`AUTH probe OK src=${cd.src}`)
              return true
            }
            log(`AUTH probe ${cd.src} -> HTTP ${r.status}`)
          } catch (e: any) { log(`AUTH probe ${cd.src} err ${e?.message}`) }
        }
        log(`AUTH probe FAILED all ${cands.length} candidates rejected`)
        return false
      }
      await authProbe()

      let sseRetries = 0
      let srt: any = null
      const scheduleSSEReconnect = () => {
        if (!self.alive || srt) return
        sseRetries = Math.min(sseRetries + 1, 20)
        const delay = Math.min(2000 * Math.pow(1.6, sseRetries), 60000)
        log(`SSE reconnect in ${Math.round(delay)}ms (retry ${sseRetries})`)
        srt = setTimeout(() => { srt = null; if (self.alive) doSSE() }, delay)
      }
      const doSSE = async () => {
        ac?.abort(); ac = new AbortController()
        const url = `${BU}/api/event`
        log(`SSE (node:http): ${url} auth=${authMode} retry=${sseRetries}`)
        try {
          const http = await import('node:http')
          const urlObj = new URL(url)
          const headers: Record<string, string> = {}
          const h = mkH()
          for (const [k, v] of Object.entries(h)) headers[k] = String(v)
          headers['Accept'] = 'text/event-stream'
          let ec = 0
          const flushEvt = (raw: string) => {
            ec++
            try {
              const p = JSON.parse(raw)
              const tp = p.payload?.type || p.type || 'unknown'
              // v2 envelope: {id, created, type, location, data:{...}}; v1: {type, properties:{...}}
              const props = p.data ?? p.payload?.properties ?? p.properties ?? p
              if (tp !== 'unknown' && (ec <= 10 || ec % 100 === 0)) log(`SSE #${ec}: ${tp}`)
              hsse(tp, props)
            } catch (e: any) { log(`SSE parse err: ${e?.message} raw=${raw.substring(0, 200)}`) }
          }
          const req = http.get({ hostname: urlObj.hostname, port: urlObj.port, path: urlObj.pathname, headers }, (res: any) => {
            log(`SSE http status=${res.statusCode} ct=${res.headers['content-type']}`)
            if (res.statusCode === 401 && sseRetries < 1) { sseRetries++; authMode = 'withAuth'; if (!pw) log(`SSE 401: v2 的 /api/* 必须鉴权，请设置 OPENCODE_SERVER_PASSWORD 或插件 json 的 openCodePassword`); log(`SSE 401 -> retry with ${authMode}`); res.destroy(); doSSE(); return }
            if (res.statusCode !== 200) { res.destroy(); scheduleSSEReconnect(); return }
            sseRetries = 0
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
            res.on('end', () => { log(`SSE http done (${ec})`); scheduleSSEReconnect() })
            res.on('error', (e: any) => { log(`SSE http err: ${e.message}`); scheduleSSEReconnect() })
          })
          req.on('error', (e: any) => { log(`SSE req err: ${e.message}`); scheduleSSEReconnect() })
          ac.signal.addEventListener('abort', () => { req.destroy() })
        } catch (e: any) { log(`SSE init err: ${e.message}`) }
      }

      // ---- multi-session mirror (watcher) ------------------------------------------------
      // 2026-12-06 v2: results from EVERY active session (GUI- or WeChat-triggered) are
      // mirrored to all bound users - the user runs several sessions in parallel and wants
      // each turn's final result on WeChat. Replies from WeChat go ONLY to the session the
      // user last bound (/session), and switching sessions never re-pushes history: the
      // watch set comes from the server's session list (time.updated within 24h + all
      // bound sids, refreshed every 30s), and delivered ids are persisted per session
      // (ilink-bridge-seen.json) so a restart delivers only what was truly missed.
      // Digest: per turn ONE message carrying ONLY the turn's final text (process dropped
      // per user request); a long quiet turn gets a liveness ping every 20 min.
      //
      // QUOTA (2026-11-11, empirical): the iLink server enforces an hourly
      // proactive-message quota per user (~7-8: /session reply + 6 watcher lines
      // all delivered, the 8th got ret=-2 "prepare failed" and the wall persisted
      // for minutes; yesterday 10-in-40s then -2; three hours later a single send
      // went through again). A live per-step stream would blow that in minutes,
      // so the watcher runs in DIGEST mode: per turn it buffers new tool-progress
      // lines (max 6, then a "+N more" counter; only when wtToolLines>0) and sends ONE
      // message when the turn goes idle carrying ONLY the turn's final text. The
      // connector-side park queue
      // (bridge server ilink connector) additionally retries any send that still hits
      // the wall instead of dropping it.
      let wtBusy = false
      let wtt: any = null
      let wtErrs = 0
      let wtTicks = 0
      const wtTextSeen = new Map<string, Set<string>>()
      const wtToolSeen = new Map<string, Set<string>>()
      const wtSt = new Map<string, { lastText: string; txts: string[]; open: boolean; turnAt: number; lastPing: number; buf: string[]; bufAt: number; pl: number; extra: number; n: number; flushed: number; files: string[] }>()
      const wtSetOf = (mp: Map<string, Set<string>>, s: string) => { let v = mp.get(s); if (!v) { v = new Set(); mp.set(s, v) } return v }
      const wtPush = (st: any, line: string) => { if (st.buf.length === 0) st.bufAt = Date.now(); st.buf.push(line) }
      const wtFlush = (uids: string[], st: any) => {
        if (!st.buf.length || !uids.length) return
        const body = st.buf.join('\n')
        st.buf = []
        st.bufAt = Date.now()
        st.flushed++
        log(`WT: flush digest #${st.flushed} (${body.length} chars, texts=${st.n}, prog=${st.pl}) -> ${uids.length} user(s)`)
        uids.forEach((u, i) => sr(`wt_d${Date.now()}_${st.flushed}_${i}`, u, body))
        // Ship the `#C:\abs\path#` markers collected from this turn's assistant text as real
        // attachments. Without this, a turn forwarded by the always-on watcher dropped its
        // files: the watcher stripped the markers but never uploaded anything.
        const files = st.files as string[]
        st.files = []
        for (const fp of files) {
          for (const u of uids) sendFileMsg(`wt_f_${Date.now()}_${st.flushed}_${Math.random().toString(36).slice(2, 6)}`, u, fp)
        }
      }
      // ---- delivered-marker persistence + catch-up -----------------------------------------
      // wtTextSeen lives in memory only, so every restart / redeploy re-seeded every watched
      // session and silently swallowed anything that completed while the plugin was down
      // (2026-12-06: a finished "已改完并验证" result never reached WeChat for this reason).
      // The delivered ids are persisted per session; on (re)watch the newest COMPLETED turn
      // (idle 10min..24h old, never seen) stays unseeded so the next tick digests its final
      // text as a catch-up. <10min: assume the running poll loop just delivered it (re-sending
      // would duplicate right after a redeploy restart); >24h: stale, not worth a ping.
      const WSF = join(cfgDir, 'logs', 'ilink-bridge-seen.json')
      const wtSeenAt = new Map<string, number>()
      let wtSavePend = false, wtSaveAt = 0
      const wtSave = (force = false) => {
        if (!force && Date.now() - wtSaveAt < 30000) { wtSavePend = true; return }
        try {
          const keep = new Set<string>()
          for (const v of US.values()) if (v?.sid) keep.add(v.sid)
          for (const sid of wtWatchList) keep.add(sid)
          const o: any = {}
          for (const [sid, set] of wtTextSeen.entries()) {
            const at = wtSeenAt.get(sid) || Date.now()
            if (!keep.has(sid) && at < Date.now() - 7 * 24 * 3600 * 1000) continue
            o[sid] = { ids: [...set].slice(-200), at }
          }
          writeFileSync(WSF, JSON.stringify(o))
          wtSaveAt = Date.now(); wtSavePend = false
        } catch {}
      }
      const wtLoadSeen = (s: string) => {
        try {
          if (!existsSync(WSF)) return
          const j = JSON.parse(readFileSync(WSF, 'utf-8')) || {}
          const e = j[s]
          if (e && Array.isArray(e.ids)) { const t2 = wtSetOf(wtTextSeen, s); for (const id of e.ids) t2.add(id); wtSeenAt.set(s, Number(e.at) || 0) }
        } catch {}
      }
      // Seed a session on first watch: history already delivered (persisted ids) stays seen;
      // the newest COMPLETED turn (idle 10min..24h old, never seen) stays unseen so the next
      // tick delivers its final text as catch-up - that covers results finished while the
      // plugin was down/restarting. <10min: assume the running poll loop just delivered it
      // (re-sending would duplicate right after a redeploy restart); >24h: stale, skip.
      const wtSync = async (s: string) => {
        try {
          wtLoadSeen(s)
          const lr = await fetch(`${BU}/api/session/${encodeURIComponent(s)}/message?limit=40&order=desc`, { headers: mkH() })
          if (!lr.ok) return
          const lj = await lr.json()
          const arr: any[] = Array.isArray(lj.data) ? lj.data : (Array.isArray(lj) ? lj : [])
          const ts = wtSetOf(wtTextSeen, s), ls = wtSetOf(wtToolSeen, s)
          const iIdle = arr.findIndex((x: any) => x?.type === 'idle')   // list is desc: first idle = newest completed turn
          const iCr = iIdle >= 0 ? (arr[iIdle].time?.created || 0) : 0
          const recover = iIdle >= 0 && iCr <= Date.now() - 10 * 60 * 1000 && iCr > Date.now() - 24 * 3600 * 1000
          // recovered turn spans the idle (newest) down to its user message (or the previous idle)
          let bound = arr.length - 1
          if (recover) {
            for (let k = iIdle + 1; k < arr.length; k++) {
              const t2 = arr[k]?.type
              if (t2 === 'user') { bound = k; break }
              if (t2 === 'idle') { bound = k - 1; break }
            }
            log(`WT seed ${String(s).substring(0, 14)}: recovering turn idle@${new Date(iCr).toISOString()} (${bound + 1} msgs left unseen)`)
          }
          let newestAsst: any = null
          for (const m0 of arr) if (m0?.type === 'assistant') { newestAsst = m0; break }   // first assistant = newest
          for (let k = 0; k < arr.length; k++) {
            const m0 = arr[k]
            if (!m0?.id) continue
            if (recover && k <= bound) continue   // inside the recovered turn: stay unseen for the tick loop
            if (m0.type === 'assistant' && newestAsst && m0.id === newestAsst.id && !m0.time?.completed) continue   // newest assistant still open: text parts may not have arrived yet, leave unseen for the tick loop
            ts.add(m0.id)
            if (m0.type === 'assistant' && Array.isArray(m0.content)) {
              for (const p of m0.content) {
                if (p?.type !== 'tool') continue
                ls.add(`${m0.id}:${p.name || p.tool || 'tool'}:${p?.state?.status || ''}:${(p?.state?.input?.command || p?.state?.input?.path || '').toString().slice(0, 40)}`)
              }
            }
          }
        } catch {}
      }
      // watch set: sessions updated within 24h + all bound sids, refreshed every 30s
      const wtWatchList = new Set<string>()
      let wtWatchAt = 0, wtWatchLast = -1
      const wtWatchRefresh = async (force = false) => {
        if (!force && Date.now() - wtWatchAt < 30000) return
        try {
          const r = await fetch(`${BU}/api/session?limit=200`, { headers: mkH() })
          if (!r.ok) return
          const j = await r.json()
          const ls: any[] = Array.isArray(j.data) ? j.data : (Array.isArray(j) ? j : [])
          const cut = Date.now() - 24 * 3600 * 1000
          const next = new Set<string>()
          for (const s of ls) if (s?.id && (s?.time?.updated || s?.time?.created || 0) >= cut) next.add(s.id)
          for (const u of US.values()) if (u?.sid) next.add(u.sid)
          wtWatchList.clear()
          for (const sid of next) wtWatchList.add(sid)
          wtWatchAt = Date.now()
          if (wtWatchList.size !== wtWatchLast) { log(`WT watch set: ${wtWatchList.size} session(s)`); wtWatchLast = wtWatchList.size }
        } catch {}
      }
      const wtTick = async () => {
        if (wtBusy || !conn || !self.alive || US.size === 0) return
        try {
          wtTicks++
          if (wtSavePend) wtSave(true)
          await wtWatchRefresh()
          const uids = [...US.keys()]
          const dbg = wtTicks % 24 === 0
          if (dbg) log(`WT tick #${wtTicks}: busy=${wtBusy} conn=${conn} alive=${self.alive} us=${US.size} watch=${wtWatchList.size} err=${wtErrs}`)
          for (const s of wtWatchList) {
            if (!wtTextSeen.has(s)) { await wtSync(s); log(`WT: watching ${String(s).substring(0, 14)}`); continue }
            const ts = wtSetOf(wtTextSeen, s), ls = wtSetOf(wtToolSeen, s)
            let st = wtSt.get(s)
            if (!st) { st = { lastText: '', txts: [], open: false, turnAt: 0, lastPing: 0, buf: [], bufAt: Date.now(), pl: 0, extra: 0, n: 0, flushed: 0, files: [] }; wtSt.set(s, st) }
            const lr = await fetch(`${BU}/api/session/${encodeURIComponent(s)}/message?limit=40&order=desc`, { headers: mkH() })
            if (!lr.ok) continue
            const lj = await lr.json()
            const msgs: any[] = Array.isArray(lj.data) ? lj.data : (Array.isArray(lj) ? lj : [])
            const fresh = msgs.filter((x: any) => x && x.id && !ts.has(x.id))
            if (dbg) log(`WT tick #${wtTicks} ${String(s).substring(0, 14)}: fresh=${fresh.length} buf=${st.buf.length} txts=${st.txts.length} pl=${st.pl} extra=${st.extra} open=${st.open}`)
            if (!fresh.length) {
              // quiet tick: a long turn with no new messages still owes a liveness ping
              if (st.open && Date.now() - Math.max(st.turnAt, st.lastPing) > 1200000) {
                st.lastPing = Date.now(); st.buf = []; wtPush(st, '⏳ 仍在处理中…'); wtFlush(uids, st)
              }
              continue
            }
            const idle = fresh.find((x: any) => x.type === 'idle') || null
            const asst = fresh.filter((x: any) => x.type === 'assistant').sort((a: any, b: any) => (a.time?.created || 0) - (b.time?.created || 0))
            if (!asst.length && !idle) { for (const f of fresh) ts.add(f.id); continue }
            if (asst.length && !idle && !st.open) { st.open = true; st.turnAt = Date.now() }
            // tool progress: buffered (max wtToolLines per digest, then a +N counter), sent only with the digest.
            // wtToolLines=0 (default) skips tool lines entirely: digests carry assistant texts only.
            if (wtToolLines > 0) for (const a2 of asst) {
              for (const p of (Array.isArray(a2.content) ? a2.content : [])) {
                if (p?.type !== 'tool') continue
                const tn = p.name || p.tool || 'tool'
                const tkey = `${a2.id}:${tn}:${p?.state?.status || ''}:${(p?.state?.input?.command || p?.state?.input?.path || '').toString().slice(0, 40)}`
                if (ls.has(tkey)) continue
                const stt = p?.state?.status || ''
                if (stt !== 'running' && stt !== 'completed') continue
                ls.add(tkey)
                if (st.pl < wtToolLines) {
                  st.pl++
                  const inp: any = p?.state?.input || {}
                  const det = String(inp.command || inp.path || inp.filePath || inp.pattern || inp.query || inp.url || inp.description || '').replace(/\s+/g, ' ').trim().slice(0, 70)
                  wtPush(st, `${stt === 'running' ? '🔧' : '✅'} ${tn}${det ? ': ' + det : ''}`)
                } else st.extra++
              }
            }
            // assistant texts: buffered when completed, superseded by a newer step, or the turn went idle
            const notReady = new Set<string>()
            for (let k = 0; k < asst.length; k++) {
              const a2 = asst[k]
              const parts = Array.isArray(a2.content) ? a2.content : []
              const txt = parts.filter((p: any) => p.type === 'text' && p.text).map((p: any) => p.text).join('').trim()
              const ready = !!a2.time?.completed || k < asst.length - 1 || !!idle
              if (txt && ready) {
                ts.add(a2.id)
                if (txt !== st.lastText) {
                  st.lastText = txt; st.n++
                  // Markers are stripped from the chat text, so remember them here: the flush
                  // needs the raw paths to upload the real attachments.
                  for (const fp of fileMarkersIn(txt)) if (!st.files.includes(fp)) st.files.push(fp)
                  const shown = txt.replace(/#([^#\r\n]{1,400})#/g, (s0: string, p1: string) => { try { return existsSync(p1.trim()) ? '' : s0 } catch { return s0 } })
                  if (shown.trim()) st.txts.push(shown)   // final-only: kept aside, only the last one is sent on idle
                }
              } else if (txt && !ready) {
                notReady.add(a2.id)   // still streaming: re-check next tick
              } else if (ready) {
                ts.add(a2.id)   // finalized with no text parts: done, never re-check
              } else {
                notReady.add(a2.id)   // no text yet and still open: text may arrive later, re-check next tick
              }
            }
            for (const f of fresh) if (!notReady.has(f.id)) ts.add(f.id)
            // flush rules: turn over -> ONE digest carrying only the turn's final text
            // (2026-12-06: user wants results, not the intermediate step texts); a long
            // quiet turn gets a liveness ping instead of partial digests.
            if (idle) {
              if (st.extra > 0) { wtPush(st, `（+${st.extra} 条工具进度已略）`); st.extra = 0 }
              const fin = st.txts.length ? st.txts[st.txts.length - 1] : ''
              if (fin) { st.buf = []; wtPush(st, fin) }
              else if (!st.buf.length) wtPush(st, '✅ 已完成（无文本输出）')
              wtFlush(uids, st)
              wtSt.set(s, { lastText: '', txts: [], open: false, turnAt: 0, lastPing: 0, buf: [], bufAt: Date.now(), pl: 0, extra: 0, n: 0, flushed: st.flushed, files: [] })
              wtSave()
            }
          }
          wtErrs = 0
        } catch (e: any) { wtErrs++; if (wtErrs <= 3 || wtErrs % 200 === 0) log(`WT err (${wtErrs}): ${e?.message}`) }
      }
      wtt = setInterval(wtTick, 2500)

      const scheduleReconnect = () => {
        if (!self.alive) return
        if (reconnectAttempts >= maxReconnectAttempts) {
          log(`WS: max reconnect attempts (${maxReconnectAttempts}) reached, backing off 60s then resuming`)
          reconnectAttempts = 0
          rt = setTimeout(() => { rt = null; if (self.alive) go() }, 60000)
          return
        }
        const delay = Math.min(baseReconnectDelay * Math.pow(2, reconnectAttempts), maxReconnectDelay)
        reconnectAttempts++
        log(`WS: reconnecting in ${delay}ms (attempt ${reconnectAttempts}/${maxReconnectAttempts})`)
        rt = setTimeout(() => { rt = null; go() }, delay)
      }

      const go = () => {
        log(`WS: ${c.bridgeWsUrl}`)
        const W = (globalThis as any).WebSocket; if (!W) { log('No WS'); return }
        let lastWsMsgAt = Date.now()
        ws = new W(c.bridgeWsUrl)
        ws.onopen = () => {
          log('WS OK')
          reconnectAttempts = 0
          lastWsMsgAt = Date.now()
          ws.send(JSON.stringify({ type: 'connect', app_id: c.appId, app_secret: c.appSecret }))
        }
        ws.onmessage = (ev: any) => {
          lastWsMsgAt = Date.now()
          try {
            const m = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString())
            if (m.type === 'connect.ok') {
              log('Auth OK')
              conn = true
              // Half-open TCP guard: the bridge (or a NAT in between) can drop the
              // connection without our socket ever noticing, leaving conn=true forever
              // while every inbound WeChat message is lost. If nothing (not even a
              // pong) arrives for 90s, force-close so onclose -> reconnect runs.
              if (m.heartbeat_interval && !ht) ht = setInterval(() => {
                const quiet = Date.now() - lastWsMsgAt
                if (quiet > 90000) {
                  log(`WS heartbeat timeout (${Math.round(quiet / 1000)}s no msgs), forcing reconnect`)
                  conn = false
                  try { ws?.close() } catch {}
                  if (!rt) scheduleReconnect()  // don't rely on onclose firing on a dead TCP
                  return
                }
                sj({ type: 'ping', request_id: `p_${Date.now()}` })
              }, m.heartbeat_interval * 1000)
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
      // If the bridge (re)starts while a permission is already pending, nobody would ever be
      // notified: the original event is long gone. Re-announce from the server's pending list.
      const announcePending = (tries = 0) => {
        setTimeout(async () => {
          if (!self.alive) return
          if (!conn) { if (tries < 6) announcePending(tries + 1); return }
          try {
            const lr = await fetch(`${BU}/api/permission/request`, { headers: mkH() })
            if (!lr.ok) return
            const lj = await lr.json(); const arr = Array.isArray(lj.data) ? lj.data : (Array.isArray(lj) ? lj : [])
            let n = 0
            for (const q of (arr as any[]).slice().sort((a: any, b: any) => Number(a?.time?.created ?? a?.created ?? 0) - Number(b?.time?.created ?? b?.created ?? 0))) { if (q && q.id && !PP.has(q.id) && !PN.has(q.id)) { hsse('permission.asked', { data: q }); n++ } }
            if (n > 0) log(`announced ${n} pending permission(s) on startup (pushed one at a time)`)
          } catch (e: any) { log(`announcePending err: ${e?.message}`) }
        }, 10000)
      }
      announcePending()
      const hbt = setInterval(() => { self.hb = Date.now() }, 20000)
      // Hard teardown: only used when a newer instance takes over.
      self.stop = async () => {
        log('CLEANUP (takeover)')
        self.alive = false
        clearInterval(hbt)
        if (wtt) clearInterval(wtt)
        if (G.__ilinkBridge === self) G.__ilinkBridge = null
        reconnectAttempts = maxReconnectAttempts
        if (ht) clearInterval(ht)
        if (rt) clearTimeout(rt)
        if (srt) clearTimeout(srt)
        ac?.abort()
        if (ws) ws.close()
        US.clear(); PP.clear(); PQ.clear(); PC.clear(); PN.clear(); SHOWN.clear()
      }
      // opencode calls this disposer on every config/location reload. It must NOT
      // kill the live bridge: the hook does not tell us whether a replacement
      // instance is coming, and tearing down here is what left wt1509 offline.
      return async () => {
        log(`CLEANUP ignored (owner kept alive; a new instance takes over on hot reload)`)
      }
    } catch (err) { console.error(`[ilink-bridge] FATAL: ${err}`); return async () => {} }
  },
}
