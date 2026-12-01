const test = require('node:test')
const assert = require('node:assert')
const { versaoWhatsApp, VERSAO_MINIMA, _limpar } = require('../src/utils/versaoWhatsApp')

const SW = 'self.x={"client_revision":1057100000,"y":1}'

test('usa a revisão do sw.js do WhatsApp Web', async () => {
  _limpar()
  const v = await versaoWhatsApp({ ler: async url => url.includes('sw.js') ? SW : '{}', doBaileys: async () => ({ version: [2, 3000, 1] }) })
  assert.deepStrictEqual(v, [2, 3000, 1057100000])
})

test('sw.js falha (400 no servidor): usa a lista do Baileys se for mais nova que o mínimo', async () => {
  _limpar()
  const v = await versaoWhatsApp({ ler: async () => { throw new Error('HTTP 400') }, doBaileys: async () => ({ version: [2, 3000, 1057000000] }) })
  assert.deepStrictEqual(v, [2, 3000, 1057000000])
})

test('só a lista do Baileys responde e está atrasada: nunca abaixo do mínimo', async () => {
  _limpar()
  const v = await versaoWhatsApp({ ler: async () => { throw new Error('HTTP 400') }, doBaileys: async () => ({ version: [2, 3000, 1043857760] }) })
  assert.deepStrictEqual(v, VERSAO_MINIMA)
})

test('nada responde: usa o mínimo; e guarda 30 min', async () => {
  _limpar()
  let n = 0
  const deps = { agora: () => 5, ler: async () => { n++; throw new Error('x') }, doBaileys: async () => { throw new Error('y') } }
  assert.deepStrictEqual(await versaoWhatsApp(deps), VERSAO_MINIMA)
  await versaoWhatsApp(deps)
  assert.strictEqual(n, 1)
})
