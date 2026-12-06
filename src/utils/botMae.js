// Conexão mãe (socket principal): em grupos só serve menus, ligação de sub-bots e
// poucos comandos de apoio, e só em grupos autorizados com ".botmae autorizar".
// Tudo o resto (tabela, pagamentos, configuração, compras...) fica para os sub-bots.
const configManager = require('./configManager')
const { cardGhost } = require('./cardGhost')

const PERMITIDOS = new Set([
  // menus
  'menu', 'menumembro', 'menumemb', 'menucomum', 'menuadm', 'menudono', 'menuconect', 'menuconfigurar',
  'menunano', 'menunanos', 'menuprefix', 'menuprefixo', 'prefixmenu', 'prefixos', 'painelconect',
  'conexoes', 'configurarmenu', 'nano', 'nanos', 'ajuda', 'help', 'ping',
  // ligação e gestão de sub-bots
  'conect', 'conectar', 'qr', 'qrcode', 'subbot', 'subbots', 'delsubbot', 'deletesubbot', 'meusgrupos',
  'meusgruposub', 'desconectar', 'desconect', 'desconectarbot', 'statusconect',
  'conectarmae', 'conectarprincipal', 'reconectarmae', 'reconectarprincipal', 'pairmae', 'pairprincipal',
  'qrmae', 'qrprincipal',
  // apoio
  'linkgp', 'linkgrupo', 'grupos', 'listagrupos',
  // abrir/fechar grupo (e agendamento)
  'grupo', 'abrir', 'fechar'
])

function palavraDoComando(texto) {
  const t = String(texto || '')
    .replace(/[​-‏‪-‮⁠﻿]/g, '')
    .trim()
    .toLowerCase()
  // Só as letras iniciais: ".conect258851088066" (número colado) conta como "conect"
  const m = t.match(/^[^a-z0-9\s]{1,3}\s?([a-z]+)/)
  return m ? m[1] : ''
}

function grupoAutorizado(gid) {
  return configManager.getGroupEntry(gid)?.botMaeAutorizado === true
}

function definirAutorizacao(gid, valor) {
  const cfg = configManager.loadGroupConfig()
  const chave = gid.replace(/\./g, '___dot___')
  const alvo = cfg[chave] || cfg[gid] || (cfg[chave] = {})
  if (valor) alvo.botMaeAutorizado = true
  else delete alvo.botMaeAutorizado
  configManager.saveGroupConfig(cfg, true)
}

// true = a conexão mãe deve ignorar esta mensagem de grupo
function mensagemBloqueada(gid, texto) {
  const palavra = palavraDoComando(texto)
  if (palavra === 'botmae') return false
  if (!grupoAutorizado(gid)) return true
  return !PERMITIDOS.has(palavra)
}

// Comandos de ligação de sub-bots: se a mãe os ignorar por o grupo não estar autorizado, avisa
const COMANDOS_LIGACAO = new Set(['conect', 'conectar', 'qr', 'qrcode', 'subbot', 'subbots'])
const avisados = new Map() // grupo -> quando foi avisado
const JANELA_AVISO_MS = 10 * 60 * 1000

/** Deve a mãe explicar porque ignorou este comando? (1 aviso por grupo a cada 10 min) */
function deveAvisarNaoAutorizado(gid, texto, agora = Date.now()) {
  if (grupoAutorizado(gid)) return false
  if (!COMANDOS_LIGACAO.has(palavraDoComando(texto))) return false
  const ultimo = avisados.get(gid)
  if (ultimo !== undefined && agora - ultimo < JANELA_AVISO_MS) return false
  avisados.set(gid, agora)
  return true
}

const AVISO_NAO_AUTORIZADO = cardGhost('GRUPO NÃO AUTORIZADO', [
  ['⚠️', '*Este grupo ainda não está autorizado para a Conexão Mãe.*'],
  ['⛔', 'Por isso o comando foi ignorado.'],
  ['👑', 'O dono deve enviar aqui: *.botmae autorizar*']
])

module.exports = { deveAvisarNaoAutorizado, AVISO_NAO_AUTORIZADO, PERMITIDOS, palavraDoComando, grupoAutorizado, definirAutorizacao, mensagemBloqueada }
