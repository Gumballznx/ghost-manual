const test = require('node:test')
const assert = require('node:assert')
const { versaoWhatsApp, _limpar } = require('../src/utils/versaoWhatsApp')

test('usa a versão atual do web.whatsapp.com quando disponível', async () => {
  _limpar()
  const v = await versaoWhatsApp({ doWeb: async () => ({ version: [2, 3000, 1030000000], isLatest: true }), doBaileys: async () => ({ version: [2, 3000, 1] }) })
  assert.deepStrictEqual(v, [2, 3000, 1030000000])
})

test('sem resposta do web.whatsapp.com usa a do Baileys; guarda 30 min', async () => {
  _limpar()
  let chamadas = 0
  const deps = { agora: () => 1000, doWeb: async () => ({ version: [2, 3000, 9], isLatest: false }), doBaileys: async () => { chamadas++; return { version: [2, 3000, 7] } } }
  assert.deepStrictEqual(await versaoWhatsApp(deps), [2, 3000, 7])
  assert.deepStrictEqual(await versaoWhatsApp(deps), [2, 3000, 7])
  assert.strictEqual(chamadas, 1)
})

test('tudo a falhar: devolve undefined (o Baileys usa a sua versão interna)', async () => {
  _limpar()
  const v = await versaoWhatsApp({ doWeb: async () => { throw new Error('x') }, doBaileys: async () => { throw new Error('y') } })
  assert.strictEqual(v, undefined)
})
