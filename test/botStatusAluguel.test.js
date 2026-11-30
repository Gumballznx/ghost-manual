const test = require('node:test')
const assert = require('node:assert')
const fs = require('fs')
const path = require('path')
const Module = require('module')

const ROOT = path.join(__dirname, '..')
const CFG = path.join(ROOT, 'data/config.json')
const criou = !fs.existsSync(CFG)
if (criou) { fs.mkdirSync(path.dirname(CFG), { recursive: true }); fs.writeFileSync(CFG, JSON.stringify({ prefix: '.', dono: ['258000000000'] })) }

let grupo = {}
const mocks = {
  '../../utils/baileys': { isAdmin: async () => true, isOwnerCheck: () => true },
  '../../vendas/gruposConfig': { getGrupoConfig: () => ({}) },
  '../../utils/configManager': { loadGroupConfig: () => ({ 'g@g.us': grupo }) },
  '../../utils/firebaseDataLayer': { botStatusStore: { loadSync: () => ({ ativo: true }) } }
}
const orig = Module._load
Module._load = function (req, ...r) { return Object.prototype.hasOwnProperty.call(mocks, req) ? mocks[req] : orig.call(this, req, ...r) }
const botCmd = require('../src/comandos/adm/bot')
Module._load = orig
test.after(() => { if (criou) fs.rmSync(CFG, { force: true }) })

async function rodar() {
  const out = []
  await botCmd({ sendMessage: async (j, c) => out.push(c.text) }, {}, 'g@g.us', 's', '.bot')
  return out.join('\n')
}

test('.bot: aluguel permanente (authorized sem expiraEm) aparece como on e vitalício', async () => {
  grupo = { authorized: true }
  const t = await rodar()
  assert.match(t, /Aluguel:\* on/)
  assert.match(t, /Vitalício/)
  assert.match(t, /Status:\* on/)
  assert.doesNotMatch(t, /sem licença ativa/)
})

test('.bot: sem autorização continua off; com data de fim mostra os dias', async () => {
  grupo = {}
  assert.match(await rodar(), /Aluguel:\* off/)
  grupo = { authorized: true, expiraEm: Date.now() + 5 * 24 * 3600 * 1000 }
  assert.match(await rodar(), /dias?/)
  grupo = { authorized: true, expiraEm: Date.now() - 1000 }
  assert.match(await rodar(), /Aluguel:\* off/)
})
