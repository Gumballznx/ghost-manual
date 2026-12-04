const fs = require('fs')
const path = require('path')
const pino = require('pino')
const { Boom } = require('@hapi/boom')
const {
  makeWASocket,
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion
} = require('@whiskeysockets/baileys')
const { getGroupMetadataCached, isLeaderCheck, isSubdonoCheck, getSenderCandidateKeys, sessaoPareada } = require('../utils/baileys')
const MessageQueue = require('../utils/queue')
const QRCode = require('qrcode')

const SESSIONS_DIR = path.resolve(__dirname, '../../session_subbots')
const DATA_FILE = path.resolve(__dirname, '../../data/subbots.json')

class SubbotManager {
  constructor() {
    this.activeSubbots = new Map() // numero -> { sock, numero, grupos, status, reconnectAttempts, queue, ... }
    this.groupToSubbot = new Map() // groupId -> numero
    this.processarMensagemFn = null
    this.processarEventoGrupoFn = null
    this.pairingTimeouts = new Map()

    this.carregarDados()
  }

  setProcessarMensagemFn(fn) {
    this.processarMensagemFn = fn
  }

  setProcessarEventoGrupoFn(fn) {
    this.processarEventoGrupoFn = fn
  }

  carregarDados() {
    try {
      if (!fs.existsSync(DATA_FILE)) {
        this.dados = { subbots: {}, autorizados: [], versaoVinculo: 2 }
        this.salvarDados()
      } else {
        const raw = fs.readFileSync(DATA_FILE, 'utf8')
        this.dados = JSON.parse(raw)
        if (!this.dados.subbots) this.dados.subbots = {}
        if (!Array.isArray(this.dados.autorizados)) this.dados.autorizados = []

        // Migração única: até aqui o sub-bot se vinculava sozinho a TODOS os grupos do
        // número ao conectar. Esses vínculos automáticos são descartados; o dono da
        // conexão escolhe de novo os grupos com .subbot vincular.
        if (this.dados.versaoVinculo !== 2) {
          for (const sb of Object.values(this.dados.subbots)) {
            if (sb && typeof sb === 'object') sb.grupos = []
          }
          this.dados.versaoVinculo = 2
          this.salvarDados()
          console.log('[SUBBOTS] Vínculos automáticos de grupos limpos; use .subbot vincular para escolher os grupos.')
        }

        let preencheuGrupoConexao = false
        for (const sb of Object.values(this.dados.subbots)) {
          if (sb && typeof sb === 'object' && !sb.grupoConexao && typeof sb.sessao === 'string') {
            const m = sb.sessao.match(/^subbot_temp_(120363\d+)gus$/)
            if (m) {
              sb.grupoConexao = `${m[1]}@g.us`
              preencheuGrupoConexao = true
            }
          }
        }
        if (preencheuGrupoConexao) this.salvarDados()

        this.limparRegistrosMortos()
      }
    } catch (e) {
      console.error('[SUBBOTS] Erro ao carregar subbots.json:', e.message)
      this.dados = { subbots: {}, autorizados: [] }
    }
  }

  // Remove da lista e da VPS os sub-bots que não podem mais conectar: desativados,
  // deslogados, sem sessão salva ou com número inválido (ex.: sem DDI).
  limparRegistrosMortos() {
    let removidos = 0
    for (const [num, sb] of Object.entries(this.dados.subbots || {})) {
      const pasta = this.pastaSessao(num)
      const temSessao = fs.existsSync(path.join(pasta, 'creds.json'))
      const numeroValido = String(num).startsWith('temp_') || this.validarNumeroComDDI(num).ok
      if (sb?.ativo === false || !temSessao || !numeroValido) {
        try { fs.rmSync(pasta, { recursive: true, force: true }) } catch {}
        delete this.dados.subbots[num]
        removidos++
      }
    }
    if (removidos) {
      this.salvarDados()
      console.log(`[SUBBOTS] 🧹 ${removidos} sub-bot(s) desconectado(s) removido(s) da lista e da VPS.`)
    }
  }

  // Sub-bots que aparecem nas listas: só os ONLINE, em ordem de criação.
  // A posição nesta lista é o número usado em ".subbot del <nº>" e ".subbot <nº> grupos".
  listaVisivel(sender, isOwnerOrSubdono) {
    const base = isOwnerOrSubdono ? this.listarSubbots() : this.getSubbotsDoUsuario(sender)
    return base
      .filter(sb => sb.online)
      .sort((a, b) => (a.criadoEm || 0) - (b.criadoEm || 0))
  }

  // Aceita a posição da lista (#9) ou o número de telefone com DDI
  resolverSubbot(ref, lista) {
    const txt = String(ref || '').replace(/^#/, '').trim()
    const digitos = txt.replace(/\D/g, '')
    if (!digitos) return null
    if (digitos.length <= 3) {
      const idx = parseInt(digitos, 10)
      return lista[idx - 1] ? { sb: lista[idx - 1], posicao: idx } : null
    }
    const pos = lista.findIndex(sb => String(sb.numero) === digitos)
    return pos >= 0 ? { sb: lista[pos], posicao: pos + 1 } : null
  }

  salvarDados() {
    try {
      const dir = path.dirname(DATA_FILE)
      if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true })
      fs.writeFileSync(DATA_FILE, JSON.stringify(this.dados, null, 2))
    } catch (e) {
      console.error('[SUBBOTS] Erro ao salvar subbots.json:', e.message)
    }
  }

  isAutorizado(sender, msg = null) {
    if (!sender) return false
    // 1. Mensagens do próprio bot ou Dono principal
    if (isLeaderCheck(sender, msg)) return true

    // 2. Subdonos registrados no bot
    if (isSubdonoCheck(sender)) return true

    // 3. Usuários autorizados explicitamente pelo dono/subdono
    const autorizados = this.dados.autorizados || []
    if (autorizados.length > 0) {
      const candidateKeys = typeof getSenderCandidateKeys === 'function'
        ? getSenderCandidateKeys(sender)
        : new Set([String(sender).split('@')[0].split(':')[0].replace(/\D/g, '')])

      for (const aut of autorizados) {
        const autLimpo = String(aut).replace(/\D/g, '')
        if (candidateKeys.has(aut) || candidateKeys.has(autLimpo) || candidateKeys.has(aut + '@s.whatsapp.net')) {
          return true
        }
      }
    }

    return false
  }

  autorizarUsuario(numero, porQuem = '') {
    const limpo = this.normalizarNumero(numero)
    if (!limpo || limpo.length < 8) {
      throw new Error('Número inválido para autorização. Informe com DDI (ex: 25884xxxxxxx).')
    }
    if (!Array.isArray(this.dados.autorizados)) this.dados.autorizados = []
    if (this.dados.autorizados.includes(limpo)) {
      return { status: 'ja_autorizado', numero: limpo }
    }
    this.dados.autorizados.push(limpo)
    this.salvarDados()
    return { status: 'sucesso', numero: limpo }
  }

  desautorizarUsuario(numero) {
    const limpo = this.normalizarNumero(numero)
    if (!Array.isArray(this.dados.autorizados) || !this.dados.autorizados.includes(limpo)) {
      return { status: 'nunca_autorizado', numero: limpo }
    }
    this.dados.autorizados = this.dados.autorizados.filter(a => String(a).replace(/\D/g, '') !== limpo)
    this.salvarDados()
    return { status: 'sucesso', numero: limpo }
  }

  listarAutorizados() {
    return this.dados.autorizados || []
  }

  normalizarNumero(numero) {
    if (!numero) return ''
    // IDs temporários ('temp_...') ficam como estão; só números de telefone viram dígitos
    if (String(numero).startsWith('temp_')) return String(numero)
    return String(numero).replace(/\D/g, '')
  }

  // Número de telefone tem de vir com DDI (ex.: 258 em Moçambique). Um número local
  // (ex.: 854028870) gera um código de pareamento para outro número e o WhatsApp recusa.
  validarNumeroComDDI(raw) {
    const numero = String(raw || '').replace(/\D/g, '')
    if (!numero) return { ok: false, numero, erro: 'Informe o número com DDI (ex.: 258841234567).' }
    if (/^8[2-7]\d{7}$/.test(numero)) {
      return { ok: false, numero, erro: `Número sem DDI. Use com o código do país: 258${numero}` }
    }
    if (numero.startsWith('0') || numero.length < 10 || numero.length > 15) {
      return { ok: false, numero, erro: 'Número inválido ou sem DDI. Informe o número completo com o código do país (ex.: 258841234567).' }
    }
    return { ok: true, numero }
  }

  // Número do sub-bot dono deste socket (null se for o bot principal)
  numeroDoSock(sock) {
    if (!sock) return null
    for (const [num, entry] of this.activeSubbots.entries()) {
      if (entry.sock === sock) return num
    }
    return null
  }

  // Socket que deve falar com o grupo: o sub-bot vinculado (se online) ou o bot principal.
  socketParaGrupo(groupId) {
    const sub = this.getSubbotDoGrupo(groupId)
    if (sub?.sock && sub.status === 'online') return sub.sock
    return global.primarySocket || null
  }

  // Como o sub-bot aparece para as pessoas: IDs temporários (.qr antes de conectar)
  // não são número de telefone e nunca devem aparecer em mensagens.
  rotulo(num) {
    const n = String(num || '')
    return n.startsWith('temp_') ? 'aguardando conexão' : `+${n}`
  }

  // Pasta de sessão do sub-bot. Sub-bots pareados por .qr nascem com um ID temporário e
  // são renomeados para o número real ao conectar; a pasta continua com o nome antigo,
  // por isso o nome dela fica gravado em subbots.json (campo 'sessao').
  pastaSessao(num) {
    const nome = this.dados.subbots?.[num]?.sessao || `subbot_${num}`
    return path.join(SESSIONS_DIR, nome)
  }

  temSubbotAtivoNoGrupo(groupId) {
    if (!groupId) return false
    const numero = this.groupToSubbot.get(groupId)
    if (!numero) return false
    const subbot = this.activeSubbots.get(numero)
    return Boolean(subbot && subbot.status === 'online' && subbot.sock)
  }

  getSubbotPorNumero(numero) {
    const limpo = this.normalizarNumero(numero)
    return this.activeSubbots.get(limpo) || null
  }

  getSubbotsDoUsuario(sender) {
    if (!sender) return []
    const candidateKeys = typeof getSenderCandidateKeys === 'function'
      ? getSenderCandidateKeys(sender)
      : new Set([String(sender).split('@')[0].split(':')[0].replace(/\D/g, '')])

    try {
      const { buscarNumero } = require('./core')
      const id = String(sender).split('@')[0].split(':')[0]
      const numReal = buscarNumero(id)
      if (numReal) {
        candidateKeys.add(numReal)
        candidateKeys.add(numReal + '@s.whatsapp.net')
      }
    } catch {}

    const resultado = []
    for (const [num, sb] of Object.entries(this.dados.subbots || {})) {
      const numLimpo = String(num).replace(/\D/g, '')
      const criadorLimpo = sb.criadoPor ? String(sb.criadoPor).split('@')[0].split(':')[0].replace(/\D/g, '') : ''

      if (candidateKeys.has(numLimpo) || candidateKeys.has(sb.criadoPor) || (criadorLimpo && candidateKeys.has(criadorLimpo))) {
        const active = this.activeSubbots.get(numLimpo)
        resultado.push({
          ...sb,
          online: Boolean(active && active.status === 'online'),
          status: active?.status || sb.status || 'offline'
        })
      }
    }
    return resultado
  }

  /**
   * Só 1 ligação por pessoa: a ligação que `sender` já tem com OUTRO número (ou null).
   * Conta as registadas (online ou não), porque as desligadas voltam a ligar sozinhas.
   */
  outraLigacaoDoUsuario(sender, numeroNovo = '') {
    const novo = String(numeroNovo || '').replace(/\D/g, '')
    const minhas = this.getSubbotsDoUsuario(sender)
      .filter(sb => {
        const num = String(sb.numero || '').replace(/\D/g, '')
        return num && !String(sb.numero || '').startsWith('temp_') && num !== novo
      })
    return minhas[0] || null
  }

  getSubbotDoGrupo(groupId) {
    const num = this.groupToSubbot.get(groupId)
    if (!num) return null
    return this.activeSubbots.get(num) || null
  }

  normalizarGrupoId(groupId) {
    return String(groupId || '').trim().replace(/___dot___/g, '.')
  }

  getGrupoConexao(numero) {
    const num = this.normalizarNumero(numero)
    const fromDados = this.dados.subbots?.[num]?.grupoConexao || null
    if (fromDados) return this.normalizarGrupoId(fromDados)
    const active = this.activeSubbots.get(num)
    return active?.grupoSolicitante ? this.normalizarGrupoId(active.grupoSolicitante) : null
  }

  podeVincularGrupo(numero, groupId) {
    const gid = this.normalizarGrupoId(groupId)
    if (!gid) return { ok: false, erro: 'Grupo inválido.' }
    const grupoConexao = this.getGrupoConexao(numero)
    if (grupoConexao && grupoConexao === gid) {
      return {
        ok: false,
        erro: 'Um sub-bot não pode ser vinculado ao mesmo grupo onde ele foi conectado.'
      }
    }
    return { ok: true }
  }

  // ---- Vínculos guardados (não dependem da sessão) -----------------------------------
  // Guardam-se por número do sub-bot e por quem o ligou. Se a sessão cair e o sub-bot religar
  // (mesmo número, ou outro número da mesma pessoa), os grupos voltam sozinhos. Só se perdem
  // com .subbot desvincular no grupo ou .delsubbot.
  donoDigitos(jidOuNumero) {
    return jidOuNumero ? String(jidOuNumero).split('@')[0].split(':')[0].replace(/\D/g, '') : ''
  }

  guardarVinculo(num, gid) {
    if (!this.dados.vinculosGuardados) this.dados.vinculosGuardados = { porNumero: {}, porDono: {} }
    const vg = this.dados.vinculosGuardados
    const add = (mapa, chave) => {
      if (!chave) return
      const lista = mapa[chave] || (mapa[chave] = [])
      if (!lista.includes(gid)) lista.push(gid)
    }
    add(vg.porNumero, num)
    add(vg.porDono, this.donoDigitos(this.dados.subbots[num]?.criadoPor))
  }

  esquecerVinculoGuardado(gid) {
    const vg = this.dados.vinculosGuardados
    if (!vg) return
    for (const mapa of [vg.porNumero || {}, vg.porDono || {}]) {
      for (const k of Object.keys(mapa)) {
        mapa[k] = (mapa[k] || []).filter(g => g !== gid)
        if (!mapa[k].length) delete mapa[k]
      }
    }
  }

  gruposGuardados(num, criadoPor) {
    const vg = this.dados.vinculosGuardados || {}
    const doNumero = (vg.porNumero || {})[num] || []
    if (doNumero.length) return [...doNumero]
    const antigos = (this.dados.vinculosAnteriores || {})[num]?.grupos || []
    if (antigos.length) return [...antigos]
    return [...((vg.porDono || {})[this.donoDigitos(criadoPor)] || [])]
  }

  vincularGrupo(numero, groupId) {
    const num = this.normalizarNumero(numero)
    const gid = this.normalizarGrupoId(groupId)
    const validacao = this.podeVincularGrupo(num, gid)
    if (!validacao.ok) {
      throw new Error(validacao.erro)
    }
    // Se o grupo estava com outro sub-bot, solta antes de vincular a este
    const anterior = this.groupToSubbot.get(gid)
    if (anterior && anterior !== num) this.desvincularGrupo(gid)
    if (!this.dados.subbots[num]) {
      this.dados.subbots[num] = {
        numero: num,
        grupos: [],
        criadoEm: Date.now(),
        ativo: true,
        status: 'offline'
      }
    }
    const sb = this.dados.subbots[num]
    if (!sb.grupos) sb.grupos = []
    if (!sb.grupos.includes(gid)) {
      sb.grupos.push(gid)
    }
    this.guardarVinculo(num, gid)
    this.salvarDados()
    this.groupToSubbot.set(gid, num)
    const active = this.activeSubbots.get(num)
    if (active && !active.grupos.includes(gid)) {
      active.grupos.push(gid)
    }
    return true
  }

  desvincularGrupo(groupId, intencional = true) {
    if (intencional) this.esquecerVinculoGuardado(groupId)
    let alterado = !!intencional
    for (const [num, sb] of Object.entries(this.dados.subbots)) {
      if (sb.grupos && sb.grupos.includes(groupId)) {
        sb.grupos = sb.grupos.filter(g => g !== groupId)
        alterado = true
      }
    }
    if (alterado) this.salvarDados()
    this.groupToSubbot.delete(groupId)
    for (const active of this.activeSubbots.values()) {
      if (active.grupos) {
        active.grupos = active.grupos.filter(g => g !== groupId)
      }
    }
    return true
  }

  listarSubbots() {
    const lista = []
    for (const [num, item] of Object.entries(this.dados.subbots)) {
      const active = this.activeSubbots.get(num)
      lista.push({
        numero: num,
        grupos: item.grupos || [],
        criadoEm: item.criadoEm,
        criadoPor: item.criadoPor,
        ativo: item.ativo !== false,
        status: active?.status || item.status || 'offline',
        online: Boolean(active && active.status === 'online')
      })
    }
    return lista
  }

  async conectarSubbot({
    numero = '',
    method = 'code',
    grupoId = null,
    autorJid = '',
    onPairingCode = null,
    onQrCode = null,
    onConnected = null,
    onError = null
  }) {
    // IDs temporários (sub-bot pedido por .qr antes de saber o número) não podem ser
    // reduzidos aos dígitos: 'temp_<id do grupo>' virava o ID do GRUPO, abria outra pasta
    // de sessão e pedia código de pareamento para esse "número", que nunca é válido.
    let num = this.normalizarNumero(numero)
    if (method === 'code' && !num.startsWith('temp_')) {
      const v = this.validarNumeroComDDI(num)
      if (!v.ok) throw new Error(v.erro)
    }

    if (!num) {
      num = grupoId ? 'temp_' + String(grupoId).replace(/[^a-zA-Z0-9]/g, '') : 'temp_' + Date.now()
    }

    if (!fs.existsSync(SESSIONS_DIR)) {
      fs.mkdirSync(SESSIONS_DIR, { recursive: true })
    }

    const sessionPath = this.pastaSessao(num)
    if (!fs.existsSync(sessionPath)) {
      fs.mkdirSync(sessionPath, { recursive: true })
    }

    const grupoOrigem = (grupoId && String(grupoId).endsWith('@g.us'))
      ? this.normalizarGrupoId(grupoId)
      : (this.dados.subbots[num]?.grupoConexao ? this.normalizarGrupoId(this.dados.subbots[num].grupoConexao) : null)

    // Registra / atualiza registro no subbots.json
    if (!this.dados.subbots[num]) {
      this.dados.subbots[num] = {
        numero: num,
        sessao: path.basename(sessionPath),
        // Conectar NÃO vincula grupo nenhum: o dono da conexão escolhe depois,
        // com .subbot vincular, em quais grupos o sub-bot atende.
        grupos: [],
        grupoConexao: grupoOrigem,
        criadoEm: Date.now(),
        criadoPor: autorJid,
        ativo: true,
        status: method === 'qr' ? 'aguardando_qr' : 'pareando'
      }
    } else {
      this.dados.subbots[num].ativo = true
      this.dados.subbots[num].sessao = path.basename(sessionPath)
      this.dados.subbots[num].status = method === 'qr' ? 'aguardando_qr' : 'pareando'
      if (grupoOrigem) {
        this.dados.subbots[num].grupoConexao = grupoOrigem
      }
    }
    this.salvarDados()


    // Se já havia um socket antigo aberto, fecha de forma limpa
    const anterior = this.activeSubbots.get(num)
    if (anterior?.sock) {
      try { anterior.sock.ws?.close() } catch {}
      try { anterior.sock.ev?.removeAllListeners() } catch {}
    }

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath)
    const version = await require('../utils/versaoWhatsApp').versaoWhatsApp()

    const queue = new MessageQueue(2, 600) // Rate-limiting leve anti-ban

    const sock = makeWASocket({
      getMessage: require('../utils/mensagensEnviadas').getMessage,
      version,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      // O WhatsApp só aceita códigos de pareamento de navegadores/SOs conhecidos.
      // Um nome personalizado (ex.: 'GhostBot Sub') faz o celular recusar o código como inválido.
      browser: ['Ubuntu', 'Chrome', '20.0.04'],
      auth: state,
      emitOwnEvents: false,
      markOnlineOnConnect: true,
      syncFullHistory: false,
      keepAliveIntervalMs: 30000,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      cachedGroupMetadata: async (jid) => getGroupMetadataCached(sock, jid)
    })
    require('../utils/mensagensEnviadas').registarSocket(sock)

    const subbotEntry = {
      sock,
      numero: num,
      method,
      grupos: this.dados.subbots[num].grupos || [],
      status: sessaoPareada(state.creds) ? 'conectando' : (method === 'qr' ? 'aguardando_qr' : 'pareando'),
      reconnectAttempts: 0,
      attempts: 0,
      queue,
      grupoSolicitante: grupoOrigem
    }
    this.activeSubbots.set(num, subbotEntry)

    // Camada Anti-Ban Proativa: Envelope de envio de mensagens
    const originalSendMessage = sock.sendMessage.bind(sock)
    sock.sendMessage = async (jid, content, options = {}, isHighPriority = null) => {
      // Reações são instantâneas sem presença
      if (content && content.react) {
        try {
          return await originalSendMessage(jid, content, options)
        } catch {
          return null
        }
      }

      const high = (typeof isHighPriority === 'boolean')
        ? isHighPriority
        : (options && options.isHighPriority !== undefined ? !!options.isHighPriority : true)
      const timeoutMs = (options && options.timeoutMs) ? options.timeoutMs : (high ? 7000 : 5000)

      return await queue.add(async () => {
        // Anti-ban: Simula digitação humana antes de enviar texto
        if (content && content.text && !content.react) {
          try {
            await sock.sendPresenceUpdate('composing', jid)
            await new Promise(r => setTimeout(r, 600))
          } catch {}
        }
        return await originalSendMessage(jid, content, options)
      }, high, timeoutMs)
    }

    // Solicitar código de pareamento caso não esteja registrado e method seja 'code'
    // Só pede código para sessão AINDA NÃO pareada, e nunca para um ID temporário.
    // Antes, sub-bots pareados por QR (registered=false) pediam um código a cada reinício.
    if (!sessaoPareada(sock.authState.creds) && method === 'code' && !num.startsWith('temp_')) {
      const timeoutKey = `pairing_${num}`
      if (this.pairingTimeouts.has(timeoutKey)) {
        clearTimeout(this.pairingTimeouts.get(timeoutKey))
      }

      const requestPairing = async (retry = 0) => {
        if (sessaoPareada(sock.authState.creds)) return
        try {
          console.log(`[SUBBOT ${num}] 🔑 Solicitando código de pareamento...`)
          const rawCode = await sock.requestPairingCode(num)
          const formattedCode = rawCode?.match(/.{1,4}/g)?.join('-') || rawCode
          console.log(`[SUBBOT ${num}] ✅ Código gerado com sucesso: ${formattedCode}`)

          if (typeof onPairingCode === 'function') {
            onPairingCode(formattedCode, rawCode)
          }
        } catch (err) {
          console.error(`[SUBBOT ${num}] ❌ Erro ao solicitar código:`, err.message)
          if (retry < 3) {
            const t = setTimeout(() => requestPairing(retry + 1), 3500)
            this.pairingTimeouts.set(timeoutKey, t)
          } else if (!erroAvisado && typeof onError === 'function') {
            erroAvisado = true
            onError(err)
          }
        }
      }

      const tInit = setTimeout(() => requestPairing(0), 3000)
      this.pairingTimeouts.set(timeoutKey, tInit)
    }

    sock.ev.on('creds.update', saveCreds)

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update

      // Evento QR Code
      if (qr && method === 'qr') {
        subbotEntry.attempts = (subbotEntry.attempts || 0) + 1
        if (subbotEntry.attempts > 5) {
          console.log(`[SUBBOT ${num}] Limite de tentativas de QR atingido.`)
          if (typeof onError === 'function') {
            onError(new Error('Limite de 5 tentativas atingido. Execute .qr para tentar novamente.'))
          }
          this.desconectarSubbot(num, true).catch(() => {})
          return
        }
        try {
          const qrBuffer = await QRCode.toBuffer(qr, { scale: 8, margin: 2 })
          if (typeof onQrCode === 'function') {
            onQrCode(qrBuffer, qr, subbotEntry.attempts, 5)
          }
        } catch (qrErr) {
          console.error(`[SUBBOT ${num}] Erro ao gerar buffer do QR:`, qrErr.message)
        }
      }

      if (connection === 'open') {
        let connectedNum = sock.user?.id ? sock.user.id.split(':')[0].split('@')[0].replace(/\D/g, '') : num

        // Se o identificador inicial era temporário (ex: temp_...), atualiza para o número real conectado
        if (connectedNum && connectedNum !== num) {
          const grupoConexao = this.dados.subbots[num]?.grupoConexao || subbotEntry.grupoSolicitante || this.dados.subbots[connectedNum]?.grupoConexao || null
          this.dados.subbots[connectedNum] = {
            numero: connectedNum,
            sessao: path.basename(sessionPath),
            grupos: subbotEntry.grupos,
            grupoConexao,
            criadoEm: Date.now(),
            criadoPor: autorJid,
            ativo: true,
            status: 'online'
          }
          delete this.dados.subbots[num]
          this.salvarDados()

          this.activeSubbots.set(connectedNum, subbotEntry)
          this.activeSubbots.delete(num)
          subbotEntry.numero = connectedNum

          for (const gid of subbotEntry.grupos) {
            this.groupToSubbot.set(gid, connectedNum)
          }
          num = connectedNum
        }

        subbotEntry.status = 'online'
        subbotEntry.jaConectou = true // ficou online nesta execução do processo
        subbotEntry.reconnectAttempts = 0
        if (this.forbiddenSeguidos) this.forbiddenSeguidos.delete(num)
        if (this.dados.subbots[num]) {
          this.dados.subbots[num].status = 'online'
          this.salvarDados()
        }

        console.log(`\n==================================================`)
        console.log(`🎉 [SUBBOT CONECTADO] Sub-Bot +${num} está ONLINE!`)
        console.log(`==================================================\n`)

        // Restaurar SÓ os grupos que o dono da conexão vinculou (.subbot vincular).
        // Antes, todos os grupos em que o número participava eram vinculados sozinhos.
        let gruposVinculados = this.dados.subbots[num]?.grupos || subbotEntry.grupos || []
        // Sessão caiu e voltou (ou a mesma pessoa religou com outro número): repõe os grupos
        // guardados, se nenhum outro sub-bot ativo os tiver.
        if (!gruposVinculados.length && this.dados.subbots[num]) {
          const repostos = this.gruposGuardados(num, this.dados.subbots[num].criadoPor || autorJid).filter(gid => {
            const dono = this.groupToSubbot.get(gid)
            return !dono || dono === num
          })
          if (repostos.length) {
            this.dados.subbots[num].grupos = repostos
            gruposVinculados = repostos
            for (const gid of repostos) this.guardarVinculo(num, gid)
            console.log(`[SUBBOT ${num}] 🔗 ${repostos.length} grupo(s) guardado(s) repostos automaticamente.`)
          }
          if (this.dados.vinculosAnteriores?.[num]) delete this.dados.vinculosAnteriores[num]
          this.salvarDados()
        }
        subbotEntry.grupos = [...gruposVinculados]
        for (const gid of subbotEntry.grupos) {
          this.groupToSubbot.set(gid, num)
        }

        if (typeof onConnected === 'function') {
          onConnected(num)
        }

      } else if (connection === 'close') {
        const reason = new Boom(lastDisconnect?.error)?.output?.statusCode
        const reasonName = Object.entries(DisconnectReason).find(([key, value]) => value === reason)?.[0] || 'UNKNOWN'
        console.log(`[SUBBOT ${num}] 🔌 Desconectado - Código: ${reason} (${reasonName})`)

        subbotEntry.status = 'offline'
        if (this.dados.subbots[num]) this.dados.subbots[num].status = 'offline'
        this.salvarDados()

        // Pareamento ainda não concluído (o código/QR não foi aceito a tempo).
        // Antes, a reconexão automática pedia um NOVO código em silêncio: o código que o
        // usuário estava digitando deixava de valer e o novo nunca era mostrado.
        // Exceção: 515 (restartRequired) é o reinício normal logo após o pareamento dar certo.
        // creds.account só é preenchido quando o WhatsApp confirma o pareamento (código ou QR);
        // creds.registered não serve, porque continua false em sessões pareadas por QR.
        const pareamentoConcluido = sessaoPareada(sock.authState?.creds)
        if (!pareamentoConcluido && reason !== DisconnectReason.restartRequired) {
          const timeoutKey = `pairing_${num}`
          if (this.pairingTimeouts.has(timeoutKey)) {
            clearTimeout(this.pairingTimeouts.get(timeoutKey))
            this.pairingTimeouts.delete(timeoutKey)
          }
          try { sock.ev.removeAllListeners() } catch {}
          try { sock.ws?.close() } catch {}
          try {
            if (fs.existsSync(sessionPath)) fs.rmSync(sessionPath, { recursive: true, force: true })
          } catch {}
          if (this.activeSubbots.get(num) === subbotEntry) this.activeSubbots.delete(num)
          // Nunca chegou a conectar: some da lista
          if (this.dados.subbots[num]) {
            delete this.dados.subbots[num]
            this.salvarDados()
          }
          console.log(`[SUBBOT ${num}] ⌛ Pareamento não concluído (código ${reason}). Sessão descartada; gere um novo código.`)
          if (typeof onError === 'function') {
            // A dica de como gerar outro código (.conect / .qr) fica a cargo de quem mostra o erro
            onError(new Error(`O código de pareamento expirou ou foi recusado antes da conexão (código ${reason}). Digite o código no celular logo depois de recebê-lo.`))
          }
          return
        }

        // 403 pode ser passageiro (ex.: logo a seguir a um 503 do WhatsApp): só apaga a sessão
        // depois de 3 seguidos sem nenhuma ligação aberta pelo meio. 401 é definitivo.
        if (!this.forbiddenSeguidos) this.forbiddenSeguidos = new Map()
        const n403 = reason === DisconnectReason.forbidden ? (this.forbiddenSeguidos.get(num) || 0) + 1 : 0
        this.forbiddenSeguidos.set(num, n403)
        const isLoggedOut = reason === DisconnectReason.loggedOut || n403 >= 3
        if (isLoggedOut) this.forbiddenSeguidos.delete(num)

        if (isLoggedOut) {
          console.log(`[SUBBOT ${num}] ⚠️ Sessão encerrada/deslogada pelo WhatsApp. Apagando arquivos da sessão...`)
          try { sock.ws?.close() } catch {}
          try {
            if (fs.existsSync(sessionPath)) {
              fs.rmSync(sessionPath, { recursive: true, force: true })
            }
          } catch (e) {
            console.error(`[SUBBOT ${num}] Erro ao apagar sessão:`, e.message)
          }

          // Notifica os grupos sobre o failover SÓ se o sub-bot estava de fato atendendo
          // nesta execução. Se o 401 vier na restauração do boot (ex.: sessão antiga já
          // desvinculada no celular), o grupo já estava com o bot principal e o aviso
          // só confundia; nesse caso fica apenas no log.
          const avisarGrupos = !!subbotEntry.jaConectou && !String(num).startsWith('temp_')
          if (!avisarGrupos) {
            console.log(`[SUBBOT ${num}] Sessão não estava atendendo nesta execução; grupos não serão avisados.`)
          }
          const gruposAvisar = [...subbotEntry.grupos]
          for (const gid of gruposAvisar) {
            this.groupToSubbot.delete(gid)
            const mainSock = global.primarySocket || global.sock
            if (mainSock && avisarGrupos) {
              try {
                mainSock.sendMessage(gid, {
                  text: `⚠️ *AVISO DE SUB-BOT:*\n\nO Sub-Bot *${this.rotulo(num)}* foi deslogado do WhatsApp.\n🔄 *Failover Ativado:* O Bot Principal assumiu o atendimento deste grupo imediatamente.`
                }).catch(() => {})
              } catch {}
            }
          }

          // Avisa só no grupo onde a ligação foi conectada (nunca no PV) para religar
          if (avisarGrupos) {
            const reg = this.dados.subbots[num] || {}
            const mainSock = global.primarySocket || global.sock
            const texto = `⚠️ *SUB-BOT DESLOGADO*\n\nO WhatsApp terminou a sessão do sub-bot *${this.rotulo(num)}*. Os comandos deixam de ser atendidos até religar.\n\n🔄 Para religar: no celular do sub-bot, apague este aparelho em *Aparelhos conectados* (se ainda aparecer) e envie *.conect ${num}* ou *.qr*. Os grupos vinculados voltam sozinhos ao religar.`
            const destinos = new Set()
            if (reg.grupoConexao) destinos.add(reg.grupoConexao)
            if (mainSock) for (const d of destinos) { try { mainSock.sendMessage(d, { text: texto }).catch(() => {}) } catch {} }
          }

          // Guarda os grupos vinculados: ao religar o mesmo número voltam sozinhos (antes perdiam-se
          // e o sub-bot religado não respondia em grupo nenhum até novo .subbot vincular).
          const gruposDele = [...new Set([...(this.dados.subbots[num]?.grupos || []), ...(subbotEntry.grupos || [])])]
          if (gruposDele.length) {
            if (!this.dados.vinculosAnteriores) this.dados.vinculosAnteriores = {}
            this.dados.vinculosAnteriores[num] = { grupos: gruposDele, em: Date.now() }
          }

          // Deslogado pelo WhatsApp: sai da lista e da VPS (pasta já apagada acima)
          delete this.dados.subbots[num]
          this.salvarDados()
          this.activeSubbots.delete(num)
        } else {
          // Queda de rede transitória: reconectar se ativo
          if (this.dados.subbots[num]?.ativo) {
            subbotEntry.reconnectAttempts++
            const delay = Math.min(3000 * Math.pow(2, subbotEntry.reconnectAttempts - 1), 30000)
            console.log(`[SUBBOT ${num}] 🔄 Reconectando em ${Math.round(delay / 1000)}s... (Tentativa ${subbotEntry.reconnectAttempts})`)
            setTimeout(() => {
              this.conectarSubbot({
                numero: num,
                method: subbotEntry.method,
                grupoId: subbotEntry.grupoSolicitante,
                autorJid,
                // Só repassa os avisos no reinício logo após o pareamento (515), para o
                // usuário receber o "conectado"; quedas futuras não reenviam a mensagem.
                onConnected: reason === DisconnectReason.restartRequired ? onConnected : null,
                onError: reason === DisconnectReason.restartRequired ? onError : null
              }).catch(err => console.error(`[SUBBOT ${num}] Erro reconexão:`, err.message))
            }, delay)
          }
        }
      }
    })

    // Escuta mensagens diretamente no socket do sub-bot
    sock.ev.on('messages.upsert', async (chatUpdate) => {
      try {
        if (!chatUpdate.messages || !chatUpdate.messages.length) return
        if (typeof this.processarMensagemFn !== 'function') return

        for (const msg of chatUpdate.messages) {
          // Em grupo, o sub-bot só atende onde foi vinculado; nos demais quem responde
          // é o bot principal (evita respostas duplicadas e atendimento não autorizado).
          const jid = msg?.key?.remoteJid || ''
          // Mensagem que o sub-bot não conseguiu decifrar: regista o motivo exato (stub do Baileys)
          if (!msg?.message) {
            const quem = String(msg?.key?.participant || msg?.key?.remoteJid || '').replace(/\D/g, '').slice(-3)
            const motivo = (msg?.messageStubParameters || []).map(x => String(x).slice(0, 80)).join(' | ')
            console.log(`[SUBBOT ${num}] [NAO DECIFRADA ${new Date().toISOString()}] chat=${jid.slice(0, 12)} de=***${quem} fromMe=${!!msg?.key?.fromMe} stubType=${msg?.messageStubType ?? '-'} motivo=${motivo || '-'}`)
            continue
          }
          if (jid.endsWith('@g.us') && this.groupToSubbot.get(jid) !== num) {
            // Exceção: o comando de vínculo, para o dono poder vincular um grupo onde
            // só o sub-bot está (sem precisar do bot principal no grupo).
            const m = msg?.message || {}
            const bruto = m.conversation || m.extendedTextMessage?.text || ''
            // Marcas invisíveis (LRM, zero-width...) à frente não podem esconder o comando
            const t = bruto.replace(/[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g, '').trim()
            const parece = /subbot/i.test(t)
            if (parece || !msg?.message) {
              const quem = String(msg?.key?.participant || '').replace(/\D/g, '').slice(-3)
              console.log(`[SUBBOT ${num}] [GRUPO NAO VINCULADO ${new Date().toISOString()}] ${jid.slice(0, 12)} de ***${quem} tipo=${Object.keys(m)[0] || 'SEM-CONTEUDO(nao decifrada)'} texto=${JSON.stringify(bruto.slice(0, 40))} aceito=${/^\S\s*subbot\s+(vincular|associar)\b/i.test(t)}`)
            }
            if (!/^\S\s*subbot\s+(vincular|associar)\b/i.test(t)) continue
            // Entrega o texto já limpo ao processador
            if (m.conversation) m.conversation = t
            else if (m.extendedTextMessage) m.extendedTextMessage.text = t
          }
          try {
            await this.processarMensagemFn(sock, msg)
          } catch (mErr) {
            console.error(`[SUBBOT ${num}] Erro ao processar mensagem:`, mErr.message)
          }
        }
      } catch (e) {
        console.error(`[SUBBOT ${num}] Erro no lote de mensagens:`, e.message)
      }
    })

    // Escuta entradas, saídas e alterações de participantes nos grupos vinculados a este sub-bot
    sock.ev.on('group-participants.update', async (update) => {
      try {
        const gid = update?.id
        if (!gid || !gid.endsWith('@g.us')) return
        if (this.groupToSubbot.get(gid) !== num) return
        if (typeof this.processarEventoGrupoFn === 'function') {
          await this.processarEventoGrupoFn(sock, update)
        }
      } catch (e) {
        console.error(`[SUBBOT ${num}] Erro ao processar evento de grupo:`, e.message)
      }
    })

    return { numero: num, sock }
  }

  async desconectarSubbot(numero, apagarSessao = true) {
    const num = this.normalizarNumero(numero)
    const active = this.activeSubbots.get(num)
    const sessionPath = this.pastaSessao(num)

    if (active?.sock) {
      try { active.sock.ws?.close() } catch {}
      try { active.sock.ev?.removeAllListeners() } catch {}
    }

    if (this.dados.subbots[num]) {
      this.dados.subbots[num].ativo = false
      this.dados.subbots[num].status = 'desconectado'
      if (apagarSessao) {
        if (this.dados.vinculosGuardados?.porNumero) delete this.dados.vinculosGuardados.porNumero[num] // .delsubbot: remoção de propósito
        delete this.dados.subbots[num]
      }
      this.salvarDados()
    }

    // Limpar mapeamento de grupos
    for (const [gid, subNum] of this.groupToSubbot.entries()) {
      if (subNum === num) {
        this.groupToSubbot.delete(gid)
      }
    }

    this.activeSubbots.delete(num)

    if (apagarSessao) {
      if (fs.existsSync(sessionPath)) {
        try {
          fs.rmSync(sessionPath, { recursive: true, force: true })
        } catch (e) {
          console.error(`[SUBBOT ${num}] Erro ao apagar pasta de sessão:`, e.message)
        }
      }
    }

    return true
  }

  async iniciarSubbotsExistentes(processarMensagemFn, processarEventoGrupoFn = null) {
    if (processarMensagemFn) {
      this.setProcessarMensagemFn(processarMensagemFn)
    }
    if (processarEventoGrupoFn) {
      this.setProcessarEventoGrupoFn(processarEventoGrupoFn)
    }

    // Restaurar sessões só uma vez por processo, para não abrir sockets duplicados
    if (this.subbotsRestaurados) return
    this.subbotsRestaurados = true

    // Vínculos que já existiam antes desta versão passam a ficar guardados também
    for (const [n, sb] of Object.entries(this.dados.subbots || {})) {
      for (const gid of sb.grupos || []) this.guardarVinculo(n, gid)
    }
    this.salvarDados()

    console.log('[SUBBOTS] 🔍 Verificando sub-bots salvos para inicialização...')
    const salvos = Object.values(this.dados.subbots || {})
    let iniciados = 0

    for (const sb of salvos) {
      if (!sb.numero || sb.ativo === false) continue
      const sessionPath = this.pastaSessao(sb.numero)
      const credsPath = path.join(sessionPath, 'creds.json')

      if (fs.existsSync(credsPath)) {
        console.log(`[SUBBOTS] 🚀 Restaurando sessão do sub-bot +${sb.numero}...`)
        this.conectarSubbot({
          numero: sb.numero,
          autorJid: sb.criadoPor
        }).catch(err => {
          console.error(`[SUBBOTS] Falha ao restaurar sub-bot +${sb.numero}:`, err.message)
        })
        iniciados++
      }
    }

    console.log(`[SUBBOTS] Total de sub-bot(s) restaurados: ${iniciados}`)
  }

  /**
   * Conectar ou Reconectar a Conexão Principal (Mãe) via WhatsApp remoto!
   * Permite que Dono/Subdono gerem Pairing Code ou QR Code para a pasta ./session
   * mesmo que a conexão principal tenha caído ou sido desconectada.
   */
  async conectarMae({
    numero = '',
    method = 'code',
    onPairingCode = null,
    onQrCode = null,
    onConnected = null,
    onError = null
  }) {
    if (global.primaryConnected && global.primarySocket) {
      throw new Error('A Conexão Principal (Mãe) já está ONLINE e conectada!')
    }

    const sessionFolder = 'session'
    const sessionPath = path.resolve(__dirname, '../../', sessionFolder)
    if (!fs.existsSync(sessionPath)) {
      fs.mkdirSync(sessionPath, { recursive: true })
    }

    let num = this.normalizarNumero(numero)
    if (method === 'code') {
      const v = this.validarNumeroComDDI(num)
      if (!v.ok) throw new Error(v.erro)
    }

    // Se já houver um socket principal antigo tentando reconectar, fechar
    if (global.primarySocket) {
      try { global.primarySocket.ws?.close() } catch {}
      try { global.primarySocket.ev?.removeAllListeners() } catch {}
      global.primarySocket = null
      global.sock = null
    }

    // Pedido explícito de novo código/QR com a mãe offline: começa sempre do zero. Credenciais
    // antigas (tentativa falhada ou sessão já desligada no celular) faziam o WhatsApp recusar
    // cada novo código com 401, ou nem chegava a pedir código.
    try { fs.rmSync(sessionPath, { recursive: true, force: true }) } catch {}
    try { fs.mkdirSync(sessionPath, { recursive: true }) } catch {}

    const { state, saveCreds } = await useMultiFileAuthState(sessionPath)
    const version = await require('../utils/versaoWhatsApp').versaoWhatsApp()

    const sock = makeWASocket({
      getMessage: require('../utils/mensagensEnviadas').getMessage,
      version,
      logger: pino({ level: 'silent' }),
      printQRInTerminal: false,
      browser: ['Ubuntu', 'Chrome', '20.0.04'],
      auth: state,
      emitOwnEvents: true,
      markOnlineOnConnect: true,
      keepAliveIntervalMs: 30000,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000,
      cachedGroupMetadata: async (jid) => getGroupMetadataCached(sock, jid)
    })
    require('../utils/mensagensEnviadas').registarSocket(sock)

    global.primarySocket = sock
    global.sock = sock

    let qrAttempts = 0
    let pairingTimeout = null
    let ligou = false
    let erroAvisado = false

    // Envoltório de mensagens da conexão mãe usando a messageQueue global
    const originalSendMessage = sock.sendMessage.bind(sock)
    sock.sendMessage = async (jid, content, options = {}, isHighPriority = null) => {
      if (content && content.react) {
        try {
          const reactTimeout = new Promise((_, rej) => setTimeout(() => rej(new Error('React timeout')), 2500))
          return await Promise.race([originalSendMessage(jid, content, options), reactTimeout])
        } catch (e) {
          return null
        }
      }
      const high = (typeof isHighPriority === 'boolean')
        ? isHighPriority
        : (options && options.isHighPriority !== undefined ? !!options.isHighPriority : true)
      const timeoutMs = (options && options.timeoutMs) ? options.timeoutMs : (high ? 7000 : 5000)
      if (global.messageQueue) {
        return await global.messageQueue.add(() => originalSendMessage(jid, content, options), high, timeoutMs)
      }
      return await originalSendMessage(jid, content, options)
    }

    // Pairing code se method === 'code' e creds não registradas
    if (!sessaoPareada(sock.authState.creds) && method === 'code') {
      const requestPairing = async (retry = 0) => {
        if (sessaoPareada(sock.authState.creds)) return
        try {
          console.log(`[CONEXÃO PRINCIPAL] 🔑 Solicitando código de pareamento para ${num}...`)
          const rawCode = await sock.requestPairingCode(num)
          const formattedCode = rawCode?.match(/.{1,4}/g)?.join('-') || rawCode
          console.log(`[CONEXÃO PRINCIPAL] ✅ Código gerado: ${formattedCode}`)
          if (typeof onPairingCode === 'function') {
            onPairingCode(formattedCode, rawCode)
          }
        } catch (err) {
          console.error(`[CONEXÃO PRINCIPAL] ❌ Erro ao solicitar código:`, err.message)
          if (retry < 3) {
            pairingTimeout = setTimeout(() => requestPairing(retry + 1), 3000)
          } else if (!erroAvisado && typeof onError === 'function') {
            erroAvisado = true
            onError(err)
          }
        }
      }
      pairingTimeout = setTimeout(() => requestPairing(0), 3000)
    }

    sock.ev.on('creds.update', saveCreds)

    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update

      if (qr && method === 'qr') {
        qrAttempts++
        if (qrAttempts > 5) {
          if (!erroAvisado && typeof onError === 'function') {
            erroAvisado = true
            onError(new Error('Limite de 5 tentativas de QR Code para Conexão Principal atingido.'))
          }
          try { sock.ws?.close() } catch {}
          return
        }
        try {
          const qrBuffer = await QRCode.toBuffer(qr, { scale: 8, margin: 2 })
          if (typeof onQrCode === 'function') {
            onQrCode(qrBuffer, qr, qrAttempts, 5)
          }
        } catch (e) {
          console.error('[CONEXÃO PRINCIPAL] Erro ao gerar QR buffer:', e.message)
        }
      }

      if (connection === 'open') {
        global.sockConnected = true
        global.primaryConnected = true
        global.sock = sock
        global.primarySocket = sock
        if (pairingTimeout) clearTimeout(pairingTimeout)
        // A fila global fica pausada desde a queda da conexão principal; liberar envios
        if (global.messageQueue) global.messageQueue.resume()

        console.log(`\n==================================================`)
        console.log(`✅ CONEXÃO PRINCIPAL (MÃE) RESTAURADA COM SUCESSO!`)
        console.log(`==================================================\n`)

        try {
          const configPath = path.resolve(__dirname, '../../data/config.json')
          if (fs.existsSync(configPath) && num) {
            const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'))
            cfg.botNumber = num
            fs.writeFileSync(configPath, JSON.stringify(cfg, null, 2))
          }
        } catch {}

        ligou = true
        if (typeof onConnected === 'function') {
          onConnected(num || sock.user?.id)
        }
      } else if (connection === 'close') {
        const reason = new Boom(lastDisconnect?.error)?.output?.statusCode
        console.log(`[CONEXÃO PRINCIPAL] Fechada com código: ${reason}`)
        global.sockConnected = false
        global.primaryConnected = false
        if (global.messageQueue) {
          global.messageQueue.flush()
          global.messageQueue.pause()
        }
        if (pairingTimeout) { clearTimeout(pairingTimeout); pairingTimeout = null }
        try { sock.ev.removeAllListeners() } catch {}
        if (global.primarySocket === sock) { global.primarySocket = null; global.sock = null }

        const pareada = sessaoPareada(sock.authState?.creds)
        const deslogada = reason === DisconnectReason.loggedOut || reason === DisconnectReason.forbidden
        if (!pareada || deslogada) {
          // Código/QR não aceite, expirado ou recusado: apaga as credenciais a meio, senão a próxima
          // tentativa reaproveita-as e o WhatsApp responde 401 vezes sem conta.
          try { fs.rmSync(sessionPath, { recursive: true, force: true }) } catch {}
          try { fs.mkdirSync(sessionPath, { recursive: true }) } catch {}
          console.log(`[CONEXÃO PRINCIPAL] Sessão descartada (código ${reason}).`)
          if (!erroAvisado && typeof onError === 'function') {
            erroAvisado = true
            onError(new Error(ligou
              ? `A conexão principal foi desligada pelo WhatsApp (código ${reason}). Gere um novo código para voltar a ligar.`
              : `O código de pareamento expirou ou foi recusado antes da conexão (código ${reason}). Gere um novo e digite-o logo depois de recebê-lo.`))
          }
          return
        }

        // Pareada (ex.: 515 logo depois de digitar o código, ou queda de rede): passa para a
        // ligação principal do index.js, que reconecta sozinha e trata todas as mensagens.
        if (!ligou && typeof onConnected === 'function') global.aoLigarMae = onConnected
        setTimeout(() => {
          if (global.primaryConnected) return
          if (typeof global.reconectarMae === 'function') {
            global.reconectarMae().catch(err => console.error('[CONEXÃO PRINCIPAL] Erro ao religar:', err.message))
          }
        }, 1500)
      }
    })

    // Processar mensagens na conexão principal
    sock.ev.on('messages.upsert', async (chatUpdate) => {
      try {
        if (!chatUpdate.messages || !chatUpdate.messages.length) return
        if (typeof this.processarMensagemFn !== 'function') return
        for (const msg of chatUpdate.messages) {
          try {
            await this.processarMensagemFn(sock, msg)
          } catch (mErr) {
            console.error('[CONEXÃO PRINCIPAL] Erro ao processar mensagem:', mErr.message)
          }
        }
      } catch (e) {
        console.error('[CONEXÃO PRINCIPAL] Erro no lote de mensagens:', e.message)
      }
    })

    sock.ev.on('group-participants.update', async (update) => {
      try {
        if (typeof this.processarEventoGrupoFn === 'function') {
          await this.processarEventoGrupoFn(sock, update)
        }
      } catch (e) {
        console.error('[CONEXÃO PRINCIPAL] Erro ao processar evento de grupo:', e.message)
      }
    })

    return { sock }
  }
}

const subbotManager = new SubbotManager()
module.exports = subbotManager
