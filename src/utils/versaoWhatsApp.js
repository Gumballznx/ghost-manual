// Versão do WhatsApp Web anunciada ao ligar. Se for velha, o WhatsApp recusa a ligação com 405
// (todos os bots e sub-bots ficam em ciclo de reconexão). Ordem:
//   1) sw.js do web.whatsapp.com (client_revision), com cabeçalhos de navegador
//   2) web.whatsapp.com/check-update (currentVersion)
//   3) lista do Baileys no GitHub (pode estar atrasada)
// Nunca anuncia menos do que VERSAO_MINIMA. Guarda o resultado 30 min.
const https = require('https')
const baileys = require('@whiskeysockets/baileys')

const VALIDADE_MS = 30 * 60 * 1000
// Versão aceite conhecida (01/12/2026). Serve de mínimo quando as fontes falham ou estão atrasadas.
const VERSAO_MINIMA = [2, 3000, 1048960956]
const CABECALHOS = {
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    'Accept': '*/*',
    'Accept-Language': 'pt-PT,pt;q=0.9,en;q=0.8'
}

let guardada = null

function obterTexto(url, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, { headers: CABECALHOS, timeout: timeoutMs }, res => {
            if (res.statusCode !== 200) { res.resume(); return reject(new Error(`HTTP ${res.statusCode}`)) }
            let corpo = ''
            res.setEncoding('utf8')
            res.on('data', d => { corpo += d; if (corpo.length > 5_000_000) req.destroy(new Error('grande demais')) })
            res.on('end', () => resolve(corpo))
        })
        req.on('error', reject)
        req.on('timeout', () => req.destroy(new Error('tempo esgotado')))
    })
}

function comparar(a, b) {
    for (let i = 0; i < 3; i++) {
        const d = (Number(a[i]) || 0) - (Number(b[i]) || 0)
        if (d !== 0) return d
    }
    return 0
}

function maior(a, b) { return !a ? b : (!b ? a : (comparar(a, b) >= 0 ? a : b)) }

async function doSwJs(ler) {
    const txt = await ler('https://web.whatsapp.com/sw.js')
    const m = String(txt).match(/\\?"client_revision\\?":\s*(\d+)/)
    return m ? [2, 3000, Number(m[1])] : null
}

async function doCheckUpdate(ler) {
    const txt = await ler('https://web.whatsapp.com/check-update?version=2.3000.1000000000&platform=web')
    const dados = JSON.parse(txt)
    const v = String(dados.currentVersion || '').split('.').map(Number)
    return v.length === 3 && v.every(n => Number.isFinite(n) && n > 0) ? v : null
}

async function versaoWhatsApp(deps = {}) {
    const agora = (deps.agora || Date.now)()
    if (guardada && agora - guardada.em < VALIDADE_MS) return guardada.version
    const ler = deps.ler || obterTexto
    const fontes = [
        ['web.whatsapp.com/sw.js', () => doSwJs(ler)],
        ['web.whatsapp.com/check-update', () => doCheckUpdate(ler)],
        ['lista do Baileys', async () => {
            const r = await (deps.doBaileys || baileys.fetchLatestBaileysVersion)()
            return r && Array.isArray(r.version) ? r.version : null
        }]
    ]
    for (const [nome, fonte] of fontes) {
        try {
            const v = await fonte()
            if (v) {
                const final = maior(v, VERSAO_MINIMA)
                guardada = { version: final, em: agora }
                console.log(`[WA-VERSAO] ${nome}: ${v.join('.')}${final !== v ? ` (abaixo do mínimo; uso ${final.join('.')})` : ''}`)
                return final
            }
        } catch (e) {
            console.warn(`[WA-VERSAO] ${nome} falhou: ${e.message}`)
        }
    }
    guardada = { version: VERSAO_MINIMA, em: agora }
    console.warn(`[WA-VERSAO] Nenhuma fonte respondeu; uso o mínimo ${VERSAO_MINIMA.join('.')}`)
    return VERSAO_MINIMA
}

function _limpar() { guardada = null }

module.exports = { versaoWhatsApp, VERSAO_MINIMA, _limpar, _comparar: comparar }
