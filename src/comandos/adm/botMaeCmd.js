const config = require('../../../data/config.json')
const { isOwnerCheck, isSubdonoCheck } = require('../../utils/baileys')
const botMae = require('../../utils/botMae')
const { cardGhost } = require('../../utils/cardGhost')

function getSubbotManager() {
  return require('../../bot/subbotManager')
}

async function botMaeCmd(sock, msg, from, sender, text) {
  const partes = String(text || '').trim().split(/\s+/)
  if (botMae.palavraDoComando(partes[0]) !== 'botmae') return false
  const prefix = config.prefix || '.'

  if (!(isOwnerCheck(sender, msg) || isSubdonoCheck(sender))) {
    await sock.sendMessage(from, {
      text: cardGhost('ACESSO RESTRITO', [
        ['⛔', '*Apenas o Dono ou Subdono podem usar este comando.*']
      ])
    }, { quoted: msg })
    return true
  }
  if (!from.endsWith('@g.us')) {
    await sock.sendMessage(from, {
      text: cardGhost('USO EM GRUPO', [
        ['👥', '*Use este comando dentro do grupo desejado.*'],
        ['💡', `Exemplo: \`${prefix}botmae autorizar\``],
        ['📌', `Opções: \`${prefix}botmae autorizar | remover | status\``]
      ])
    }, { quoted: msg })
    return true
  }

  const acao = (partes[1] || 'status').toLowerCase()
  const ativo = botMae.grupoAutorizado(from)
  if (acao === 'autorizar' || acao === 'on') {
    if (ativo) {
      await sock.sendMessage(from, {
        text: cardGhost('JÁ AUTORIZADO', [
          ['ℹ️', '*Este grupo já está autorizado para a Conexão Mãe.*'],
          ['💡', `Para remover a autorização, use \`${prefix}botmae remover\`.`]
        ])
      }, { quoted: msg })
      return true
    }
    botMae.definirAutorizacao(from, true)
    let codeSalvo = ''
    try { codeSalvo = await getSubbotManager().atualizarConviteGrupo(sock, from) } catch {}
    await sock.sendMessage(from, {
      text: cardGhost('BOT MÃE AUTORIZADO', [
        ['✅', '*Conexão Mãe liberada neste grupo.*'],
        ['📋', 'Responde a menus, ligação de sub-bots, link do grupo, listagem e abrir/fechar.'],
        ['🤖', 'Os demais comandos ficam para os sub-bots.'],
        [codeSalvo ? '🔗' : '💡', codeSalvo ? 'Link de entrada automática salvo em cache.' : `Se o bot não for admin, salve o link com \`${prefix}botmae link <url>\`.`]
      ])
    }, { quoted: msg })
  } else if (acao === 'link') {
    const sm = getSubbotManager()
    const rawLink = partes.slice(2).join(' ').trim()
    if (rawLink) {
      const ok = sm.salvarCodigoConviteGrupo(from, rawLink)
      if (!ok) {
        await sock.sendMessage(from, {
          text: cardGhost('LINK INVÁLIDO', [
            ['❌', '*Envie um link válido do WhatsApp.*'],
            ['💡', `Exemplo: \`${prefix}botmae link https://chat.whatsapp.com/...\``]
          ])
        }, { quoted: msg })
        return true
      }
      await sock.sendMessage(from, {
        text: cardGhost('LINK SALVO', [
          ['🔗', '*Link do grupo salvo para entrada automática!*'],
          ['🤖', 'Mesmo se a Conexão Mãe cair e o sub-bot líder não for admin, novos números conseguem entrar ou pedir entrada por este link.']
        ])
      }, { quoted: msg })
      return true
    }
    const tentou = await sm.atualizarConviteGrupo(sock, from)
    const atual = tentou || sm.obterCodigoConviteGrupo(from)
    await sock.sendMessage(from, {
      text: cardGhost('LINK DE ENTRADA DO GRUPO', [
        [atual ? '🟢' : '🔴', atual ? '*Link salvo e pronto para entrada automática.*' : '*Nenhum link salvo ainda.*'],
        ['💡', `Para definir manualmente: \`${prefix}botmae link <url>\``]
      ])
    }, { quoted: msg })
  } else if (acao === 'remover' || acao === 'off') {
    if (!ativo) {
      await sock.sendMessage(from, {
        text: cardGhost('JÁ REMOVIDO', [
          ['ℹ️', '*Este grupo já não está autorizado para a Conexão Mãe.*'],
          ['💡', `Para liberar neste grupo, use \`${prefix}botmae autorizar\`.`]
        ])
      }, { quoted: msg })
      return true
    }
    botMae.definirAutorizacao(from, false)
    await sock.sendMessage(from, {
      text: cardGhost('BOT MÃE REMOVIDO', [
        ['🚫', '*Autorização removida deste grupo.*'],
        ['🔇', `Passa a ignorar os comandos aqui, exceto \`${prefix}botmae\`.`]
      ])
    }, { quoted: msg })
  } else {
    await sock.sendMessage(from, {
      text: cardGhost('STATUS DO BOT MÃE', [
        [ativo ? '🟢' : '🔴', `*Neste grupo:* ${ativo ? 'AUTORIZADO' : 'NÃO autorizado'}`],
        ['💡', `Use \`${prefix}botmae autorizar\` ou \`${prefix}botmae remover\`.`]
      ])
    }, { quoted: msg })
  }
  return true
}

botMaeCmd.nome = 'botmae'
botMaeCmd.categoria = 'adm'
botMaeCmd.descricao = 'Autoriza o bot mãe a responder (menus e ligações) neste grupo'
botMaeCmd.uso = '.botmae autorizar | remover | status'
botMaeCmd.execute = botMaeCmd

module.exports = botMaeCmd
