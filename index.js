import './src/config/loadEnv.js'
import fs from 'fs'
import path from 'path'
import readline from 'readline'
import { connectBot } from './connection.js'
import messageHandler from './src/handler/messageHandler.js'
import { getBotConfig } from './src/config/botConfig.js'

console.log(`?? ${getBotConfig().botName} - INICIANDO`)

async function askConnectionMethod() {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    })

    return new Promise(resolve => {
        rl.question('\nEscolha o método de conexão:\n1 - QR Code\n2 - Códigos de Pareamento\n\nOpção (1 ou 2): ', (choice) => {
            rl.close()
            resolve(choice.trim())
        })
    })
}

async function askPhoneNumber() {
    const rl = readline.createInterface({
        input: process.stdin,
        output: process.stdout
    })

    return new Promise(resolve => {
        rl.question('Digite o número para conectar (somente dígitos, ex: 55869999999): ', (num) => {
            rl.close()
            resolve(num.trim())
        })
    })
}

async function start() {
    const authPath = path.resolve('./auth/creds.json')
    const hasAuth = fs.existsSync(authPath)

    if (hasAuth) {
        console.log("Sessão detectada! Conectando automaticamente...")
        connectBot(null, messageHandler, 'qr')
        return
    }

    const authDir = path.dirname(authPath)
    if (!fs.existsSync(authDir)) fs.mkdirSync(authDir, { recursive: true })

    // Pede mÃ©todo de conexÃ£o
    const method = await askConnectionMethod()
    
    if (method === '1') {
        // ConexÃ£o via QR Code
        console.log('\n1 - Modo QR Code selecionado')
        connectBot(null, messageHandler, 'qr')
    } else if (method === '2') {
        // ConexÃ£o via CÃ³digo de Pareamento
        console.log('\n2 - Modo Código de Pareamento selecionado')
        const phoneNumber = await askPhoneNumber()
        connectBot(phoneNumber, messageHandler, 'pairing')
    } else {
        console.log('Opção inválida! Usando QR Code por padrão...')
        connectBot(null, messageHandler, 'qr')
    }
}

start()

