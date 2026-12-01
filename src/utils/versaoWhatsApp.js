// Versão do WhatsApp Web anunciada ao ligar. Se for velha, o WhatsApp recusa a ligação com 405
// (todos os bots e sub-bots ficam em ciclo de reconexão). Lê a versão atual no próprio
// web.whatsapp.com; se falhar, usa a do Baileys; guarda 30 min para não pedir a cada ligação.
const baileys = require('@whiskeysockets/baileys')

const VALIDADE_MS = 30 * 60 * 1000
let guardada = null

async function versaoWhatsApp(deps = {}) {
    const agora = (deps.agora || Date.now)()
    if (guardada && agora - guardada.em < VALIDADE_MS) return guardada.version
    const doWeb = deps.doWeb || baileys.fetchLatestWaWebVersion
    const doBaileys = deps.doBaileys || baileys.fetchLatestBaileysVersion
    try {
        if (typeof doWeb === 'function') {
            const r = await doWeb({
                timeout: 10000,
                headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36' }
            })
            if (r && r.isLatest && Array.isArray(r.version)) {
                guardada = { version: r.version, em: agora }
                console.log(`[WA-VERSAO] Versão do WhatsApp Web: ${r.version.join('.')}`)
                return r.version
            }
        }
    } catch {}
    try {
        const r = await doBaileys()
        if (r && Array.isArray(r.version)) {
            guardada = { version: r.version, em: agora }
            console.log(`[WA-VERSAO] Versão do Baileys (web.whatsapp.com não respondeu): ${r.version.join('.')}`)
            return r.version
        }
    } catch {}
    return guardada ? guardada.version : undefined
}

function _limpar() { guardada = null }

module.exports = { versaoWhatsApp, _limpar }
