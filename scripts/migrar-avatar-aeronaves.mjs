#!/usr/bin/env node
// Migração somente de cópia: não remove nem altera objetos na origem.
// Configure os remotes do rclone antes de executar, por exemplo:
//   RCLONE_SOURCE=cloudflare-avatar-aeronaves:avatar-aeronaves
//   RCLONE_DESTINATION=cloudflare-share:share
// O modo padrão apenas lista o plano. Use --execute para copiar.

import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)
const source = process.env.RCLONE_SOURCE || 'r2-avatar-aeronaves:avatar-aeronaves'
const destination = process.env.RCLONE_DESTINATION || 'r2-share:share'
const execute = process.argv.includes('--execute')
const expectedPrefix = 'aeronaves/images/'
const destinationPrefix = 'avatar-aeronaves/'

function destinoPara(origem) {
  if (!origem.startsWith(expectedPrefix)) return null
  return destinationPrefix + origem.slice(expectedPrefix.length)
}

async function listarObjetos() {
  const { stdout } = await execFileAsync('rclone', [
    'lsf', source,
    '--recursive',
    '--files-only',
    '--format', 'p',
    '--s3-no-check-bucket',
  ])
  return stdout.split(/\r?\n/).map(linha => linha.trim()).filter(Boolean)
}

async function copiar(origem, destino) {
  await execFileAsync('rclone', [
    'copyto',
    `${source}/${origem}`,
    `${destination}/${destino}`,
    '--s3-no-check-bucket',
    '--no-traverse',
  ])
}

async function main() {
  const relatorio = { encontrados: 0, elegiveis: 0, copiados: 0, ignorados: 0, erros: 0 }
  const erros = []
  let objetos

  try {
    objetos = await listarObjetos()
  } catch (error) {
    console.error('ERRO ao listar a origem:', error instanceof Error ? error.message : String(error))
    process.exitCode = 1
    return
  }

  relatorio.encontrados = objetos.length
  for (const origem of objetos) {
    const destino = destinoPara(origem)
    if (!destino) {
      relatorio.ignorados++
      continue
    }

    relatorio.elegiveis++
    if (!execute) {
      console.log(`[dry-run] ${origem} -> ${destino}`)
      continue
    }

    try {
      await copiar(origem, destino)
      relatorio.copiados++
      console.log(`[copiado] ${origem} -> ${destino}`)
    } catch (error) {
      relatorio.erros++
      const detalhe = `${origem}: ${error instanceof Error ? error.message : String(error)}`
      erros.push(detalhe)
      console.error(`[erro] ${detalhe}`)
    }
  }

  console.log('\nRelatório')
  console.log(`- modo: ${execute ? 'execute (somente cópia)' : 'dry-run (nenhuma cópia)'}`)
  console.log(`- objetos encontrados: ${relatorio.encontrados}`)
  console.log(`- elegíveis para migração: ${relatorio.elegiveis}`)
  console.log(`- ignorados fora de ${expectedPrefix}: ${relatorio.ignorados}`)
  console.log(`- copiados: ${relatorio.copiados}`)
  console.log(`- erros: ${relatorio.erros}`)
  if (erros.length) {
    console.log('- detalhes dos erros:')
    for (const erro of erros) console.log(`  - ${erro}`)
    process.exitCode = 1
  }
}

main().catch(error => {
  console.error('ERRO inesperado:', error instanceof Error ? error.message : String(error))
  process.exitCode = 1
})
