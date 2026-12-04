import { getBotConfig } from "../../config/botConfig.js";
export default {
    name: "calc",
    aliases: ["calcular", "cal", "mat"],
    description: "Calculadora científica com expressões matemáticas",
    category: "fun",

    async run({ sock, msg, args }) {
        const from = msg.key.remoteJid;
        const pushName = msg.pushName || "Usuário";
        const botConfig = getBotConfig();
        const prefix = botConfig.prefix || "!";

        await sock.sendMessage(from, {
            react: { text: "⏳", key: msg.key }
        });

        try {
            const expressao = args.join(" ").trim();

            if (!expressao) {
                return await sock.sendMessage(
                    from,
                    {
                        text:
`🧮 *Calculadora Científica*

Digite uma expressão matemática.

*Exemplos:*
{prefix}calc 10 + 5 * 2
{prefix}calc (10 + 5) * 2
{prefix}calc 2 ** 10
{prefix}calc sqrt(144)
{prefix}calc sin(30)
{prefix}calc cos(60)
{prefix}calc tan(45)
{prefix}calc pi * 2

Use !calc ajuda para ver todas as funções disponíveis.`
                    },
                    { quoted: msg }
                );
            }

            if (expressao.toLowerCase() === "ajuda") {
                return await sock.sendMessage(
                    from,
                    {
                        text:
`🧮 *CALCULADORA CIENTÍFICA*

*Operações básicas*
+ Adição
- Subtração
* Multiplicação
/ Divisão
% Resto da divisão
** ou ^ Potenciação

*Funções matemáticas*
sqrt(x) - Raiz quadrada
cbrt(x) - Raiz cúbica
pow(x, y) - Potenciação
abs(x) - Valor absoluto
round(x) - Arredondamento
floor(x) - Arredondar para baixo
ceil(x) - Arredondar para cima

*Funções trigonométricas*
sin(x) - Seno
cos(x) - Cosseno
tan(x) - Tangente

Os ângulos são informados em graus.

*Logaritmos*
log(x) - Logaritmo base 10
log10(x) - Logaritmo base 10
ln(x) - Logaritmo natural

*Constantes*
pi - Número π
e - Número de Euler

*Exemplos*
{prefix}calc sqrt(256)
{prefix}calc pow(2, 10)
{prefix}calc sin(30) + cos(60)
{prefix}calc log(1000)
{prefix}calc ln(e)
{prefix}calc abs(-150)
{prefix}calc (10 + 5) * sqrt(16)
{prefix}calc 2^3 + 5*4

⚠️ Não utilize código JavaScript, apenas expressões matemáticas.`
                    },
                    { quoted: msg }
                );
            }

            // TOKENIZER

            function tokenize(input) {
                const tokens = [];
                let pos = 0;

                while (pos < input.length) {
                    const restante = input.slice(pos);

                    if (/^\s+/.test(restante)) {
                        pos += restante.match(/^\s+/)[0].length;
                        continue;
                    }

                    // Números inteiros, decimais e notação científica
                    const numero = restante.match(
                        /^(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?/
                    );

                    if (numero) {
                        tokens.push({
                            type: "number",
                            value: Number(numero[0])
                        });

                        pos += numero[0].length;
                        continue;
                    }

                    // Identificadores e nomes de funções
                    const identificador = restante.match(
                        /^[a-zA-Z_][a-zA-Z0-9_]*/
                    );

                    if (identificador) {
                        tokens.push({
                            type: "identifier",
                            value: identificador[0].toLowerCase()
                        });

                        pos += identificador[0].length;
                        continue;
                    }

                    // Potenciação
                    if (restante.startsWith("**")) {
                        tokens.push({ type: "operator", value: "^" });
                        pos += 2;
                        continue;
                    }

                    const caractere = input[pos];

                    if ("+-*/%^(),".includes(caractere)) {
                        tokens.push({
                            type: "operator",
                            value: caractere
                        });

                        pos++;
                        continue;
                    }

                    throw new Error(
                        `Caractere inválido: "${caractere}"`
                    );
                }

                tokens.push({ type: "EOF", value: null });

                return tokens;
            }

            // FUNÇÕES MATEMÁTICAS PERMITIDAS

            const grausParaRadianos = (graus) =>
                graus * (Math.PI / 180);

            const funcoes = {
                sqrt: {
                    min: 1,
                    max: 1,
                    fn: ([x]) => Math.sqrt(x)
                },

                cbrt: {
                    min: 1,
                    max: 1,
                    fn: ([x]) => Math.cbrt(x)
                },

                pow: {
                    min: 2,
                    max: 2,
                    fn: ([x, y]) => Math.pow(x, y)
                },

                abs: {
                    min: 1,
                    max: 1,
                    fn: ([x]) => Math.abs(x)
                },

                round: {
                    min: 1,
                    max: 1,
                    fn: ([x]) => Math.round(x)
                },

                floor: {
                    min: 1,
                    max: 1,
                    fn: ([x]) => Math.floor(x)
                },

                ceil: {
                    min: 1,
                    max: 1,
                    fn: ([x]) => Math.ceil(x)
                },

                sin: {
                    min: 1,
                    max: 1,
                    fn: ([x]) => Math.sin(grausParaRadianos(x))
                },

                cos: {
                    min: 1,
                    max: 1,
                    fn: ([x]) => Math.cos(grausParaRadianos(x))
                },

                tan: {
                    min: 1,
                    max: 1,
                    fn: ([x]) => {
                        const rad = grausParaRadianos(x);

                        if (Math.abs(Math.cos(rad)) < 1e-12) {
                            throw new Error(
                                "Tangente indefinida para esse ângulo."
                            );
                        }

                        return Math.tan(rad);
                    }
                },

                log: {
                    min: 1,
                    max: 1,
                    fn: ([x]) => Math.log10(x)
                },

                log10: {
                    min: 1,
                    max: 1,
                    fn: ([x]) => Math.log10(x)
                },

                ln: {
                    min: 1,
                    max: 1,
                    fn: ([x]) => Math.log(x)
                }
            };

            // ==========================================
            // PARSER MATEMÁTICO
            // ==========================================

            function calcular(input) {
                const tokens = tokenize(input);
                let index = 0;

                const atual = () => tokens[index];

                const consumir = (value) => {
                    if (atual().value === value) {
                        index++;
                        return true;
                    }

                    return false;
                };

                const exigir = (value) => {
                    if (!consumir(value)) {
                        throw new Error(
                            `Esperado "${value}" na expressão.`
                        );
                    }
                };

                // Soma e subtração
                function parseExpressao() {
                    let resultado = parseMultiplicacao();

                    while (
                        atual().value === "+" ||
                        atual().value === "-"
                    ) {
                        const operador = atual().value;
                        index++;

                        const direita = parseMultiplicacao();

                        resultado = operador === "+"
                            ? resultado + direita
                            : resultado - direita;
                    }

                    return resultado;
                }

                // Multiplicação, divisão e módulo
                // Também permite multiplicação implícita:
                // 2(3 + 4), 2pi e 2sqrt(16).
                function parseMultiplicacao() {
                    let resultado = parseUnario();

                    while (true) {
                        const operador = atual().value;

                        if (
                            operador === "*" ||
                            operador === "/" ||
                            operador === "%"
                        ) {
                            index++;

                            const direita = parseUnario();

                            if (operador === "*") {
                                resultado *= direita;
                            } else if (operador === "/") {
                                if (direita === 0) {
                                    throw new Error(
                                        "Não é possível dividir por zero."
                                    );
                                }

                                resultado /= direita;
                            } else {
                                if (direita === 0) {
                                    throw new Error(
                                        "Não é possível calcular módulo por zero."
                                    );
                                }

                                resultado %= direita;
                            }

                            continue;
                        }

                        // Multiplicação implícita
                        if (
                            atual().type === "number" ||
                            atual().type === "identifier" ||
                            operador === "("
                        ) {
                            resultado *= parseUnario();
                            continue;
                        }

                        break;
                    }

                    return resultado;
                }

                // Sinais positivos e negativos
                function parseUnario() {
                    if (consumir("+")) {
                        return parseUnario();
                    }

                    if (consumir("-")) {
                        return -parseUnario();
                    }

                    return parsePotencia();
                }

                // Potenciação com associatividade à direita
                function parsePotencia() {
                    const base = parsePrimario();

                    if (consumir("^")) {
                        const expoente = parseUnario();

                        return Math.pow(base, expoente);
                    }

                    return base;
                }

                // Números, constantes, funções e parênteses
                function parsePrimario() {
                    const token = atual();

                    if (token.type === "number") {
                        index++;
                        return token.value;
                    }

                    if (consumir("(")) {
                        const resultado = parseExpressao();

                        exigir(")");

                        return resultado;
                    }

                    if (token.type === "identifier") {
                        index++;

                        const nome = token.value;

                        // Constantes
                        const constantes = {
                            pi: Math.PI,
                            e: Math.E
                        };

                        if (Object.hasOwn(constantes, nome)) {
                            return constantes[nome];
                        }

                        // Funções
                        if (!Object.hasOwn(funcoes, nome)) {
                            throw new Error(
                                `Função ou constante desconhecida: ${nome}`
                            );
                        }

                        exigir("(");

                        const argumentos = [];

                        if (!consumir(")")) {
                            argumentos.push(parseExpressao());

                            while (consumir(",")) {
                                argumentos.push(parseExpressao());
                            }

                            exigir(")");
                        }

                        const funcao = funcoes[nome];

                        if (
                            argumentos.length < funcao.min ||
                            argumentos.length > funcao.max
                        ) {
                            throw new Error(
                                `Quantidade de argumentos inválida para ${nome}().`
                            );
                        }

                        return funcao.fn(argumentos);
                    }

                    throw new Error(
                        "Expressão matemática inválida ou incompleta."
                    );
                }

                const resultado = parseExpressao();

                if (atual().type !== "EOF") {
                    throw new Error(
                        `Elemento inesperado: "${atual().value}"`
                    );
                }

                if (!Number.isFinite(resultado)) {
                    throw new Error(
                        "O resultado não é um número válido."
                    );
                }

                return Object.is(resultado, -0) ? 0 : resultado;
            }

            // ==========================================
            // EXECUÇÃO E RESPOSTA
            // ==========================================

            const resultado = calcular(expressao);

            const resultadoFormatado = new Intl.NumberFormat(
                "pt-BR",
                {
                    maximumSignificantDigits: 12
                }
            ).format(resultado);

            const resposta =
`🧮 *Calculadora Científica*

👤 ${pushName}

📌 Expressão:
${expressao}

━━━━━━━━━━━━━━

✅ *Resultado: ${resultadoFormatado}*`;

            await sock.sendMessage(
                from,
                { text: resposta },
                { quoted: msg }
            );

            await sock.sendMessage(from, {
                react: { text: "✅", key: msg.key }
            });

        } catch (err) {
            console.error("Erro no comando calc:", err);

            await sock.sendMessage(from, {
                react: { text: "❌", key: msg.key }
            });

            await sock.sendMessage(
                from,
                {
                    text: `❌ *Erro na expressão matemática*\n\n${err.message}\n\nDigite !calc ajuda para consultar as funções disponíveis.`
                },
                { quoted: msg }
            );
        }
    }
};
