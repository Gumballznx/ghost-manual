const test = require('node:test')
const assert = require('node:assert')
const Module = require('module')

// configManager falso em memória
const cfg = {}
const fake = {
  loadGroupConfig: () => cfg,
  getGroupEntry: gid => cfg[gid.replace(/\./g, '___dot___')] || cfg[gid] || {},
  saveGroupConfig: () => {}
}
const orig = Module._load
Module._load = function (req, ...r) { return req.endsWith('configManager') ? fake : orig.call(this, req, ...r) }
const botMae = require('../src/utils/botMae')
Module._load = orig

const G = '120363000000000001@g.us'

test('palavra do comando ignora prefixo e marcas invisiveis', () => {
  assert.strictEqual(botMae.palavraDoComando('.Menu'), 'menu')
  assert.strictEqual(botMae.palavraDoComando('‎!botmae autorizar'), 'botmae')
  assert.strictEqual(botMae.palavraDoComando('ola'), '')
  assert.strictEqual(botMae.palavraDoComando(''), '')
})

test('grupo nao autorizado: so .botmae passa', () => {
  assert.strictEqual(botMae.mensagemBloqueada(G, '.menu'), true)
  assert.strictEqual(botMae.mensagemBloqueada(G, '.tabela'), true)
  assert.strictEqual(botMae.mensagemBloqueada(G, ''), true)
  assert.strictEqual(botMae.mensagemBloqueada(G, '.botmae autorizar'), false)
})

test('grupo autorizado: menus e ligacoes passam, o resto fica para os sub-bots', () => {
  botMae.definirAutorizacao(G, true)
  assert.strictEqual(botMae.grupoAutorizado(G), true)
  for (const c of ['.menu', '.menuadm', '.conect 2588', '.qr', '.subbot vincular', '.linkgp', '.grupos', '.grupo abrir 08:00', '.fechar'])
    assert.strictEqual(botMae.mensagemBloqueada(G, c), false, c)
  for (const c of ['.tabela', '.pagamentos', '.config', '.comprar', '.enviarmb 84 1GB', '.ban', 'ola', '845568576 10GB'])
    assert.strictEqual(botMae.mensagemBloqueada(G, c), true, c)
})

test('remover autorizacao volta a bloquear', () => {
  botMae.definirAutorizacao(G, false)
  assert.strictEqual(botMae.grupoAutorizado(G), false)
  assert.strictEqual(botMae.mensagemBloqueada(G, '.menu'), true)
})

test('número colado ao comando não escapa à lista de comandos permitidos', () => {
  assert.strictEqual(botMae.palavraDoComando('.conect258851088066'), 'conect')
  assert.strictEqual(botMae.palavraDoComando('.QR'), 'qr')
})

test('aviso de grupo não autorizado só para comandos de ligação e uma vez por janela', () => {
  const G2 = '120363000000000002@g.us'
  const t0 = 1_000_000
  assert.strictEqual(botMae.deveAvisarNaoAutorizado(G2, '.menu', t0), false)
  assert.strictEqual(botMae.deveAvisarNaoAutorizado(G2, '.tabela', t0), false)
  assert.strictEqual(botMae.deveAvisarNaoAutorizado(G2, '.conect 258851088066', t0), true)
  assert.strictEqual(botMae.deveAvisarNaoAutorizado(G2, '.conect258851088066', t0 + 60_000), false)
  assert.strictEqual(botMae.deveAvisarNaoAutorizado(G2, '.qr', t0 + 11 * 60_000), true)
  botMae.definirAutorizacao(G2, true)
  assert.strictEqual(botMae.deveAvisarNaoAutorizado(G2, '.conect 258851088066', t0 + 30 * 60_000), false)
})

test('botMaeCmd: avisa quando grupo ja esta autorizado ou ja foi removido', async () => {
  const path = require('path')
  const fakeBaileys = {
    isOwnerCheck: () => true,
    isSubdonoCheck: () => false
  }
  const fakeSm = {
    atualizarConviteGrupo: async () => '',
    salvarCodigoConviteGrupo: () => true,
    obterCodigoConviteGrupo: () => ''
  }
  const origLoad = Module._load
  Module._load = function (req, ...r) {
    if (req.endsWith('configManager')) return fake
    if (req.endsWith('baileys')) return fakeBaileys
    if (req.endsWith('config.json')) return { prefix: '.' }
    if (req.endsWith('subbotManager')) return fakeSm
    return origLoad.call(this, req, ...r)
  }
  const cmdPath = path.resolve(__dirname, '../src/comandos/adm/botMaeCmd.js')
  delete require.cache[cmdPath]
  const botMaeCmd = require('../src/comandos/adm/botMaeCmd')
  Module._load = origLoad

  const enviadas = []
  const sock = { sendMessage: async (_jid, payload) => { enviadas.push(payload.text) } }
  const G3 = '120363000000000003@g.us'
  const sender = '258870000000@s.whatsapp.net'

  await botMaeCmd(sock, {}, G3, sender, '.botmae remover')
  assert.match(enviadas[0], /JÁ REMOVIDO/)

  await botMaeCmd(sock, {}, G3, sender, '.botmae autorizar')
  assert.match(enviadas[1], /BOT MÃE AUTORIZADO/)

  await botMaeCmd(sock, {}, G3, sender, '.botmae autorizar')
  assert.match(enviadas[2], /JÁ AUTORIZADO/)

  await botMaeCmd(sock, {}, G3, sender, '.botmae remover')
  assert.match(enviadas[3], /BOT MÃE REMOVIDO/)
})
