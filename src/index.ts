import * as net from 'net';
import * as fs from 'fs';
import * as path from 'path';
import { fileURLToPath } from 'url';

const PORT: number = 8083;
const HOST: string = '127.0.0.1';
const KEEP_ALIVE_TIMEOUT: number = 300 * 1000; // 300 segundos

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const PUBLIC_DIR: string = path.join(__dirname, '..', 'public');

const MIME_TYPES: { [key: string]: string } = {
    '.html': 'text/html',
    '.css': 'text/css',
    '.png': 'image/png',
    '.jpg': 'image/jpg',
    '.jpeg': 'image/jpeg',
    '.ico': 'image/x-icon',
    '.json': 'application/json',
    '.txt': 'text/plain',
    'default': 'application/octet-stream',
};

interface HttpResponse {
    statusCode: number;
    statusMessage: string;
    headers: { [key: string]: string };
    body: Buffer;
}

/**
 * Analisa a string de requisição HTTP para extrair Método, Caminho e Versão.
 * @param requestData A requisição HTTP bruta.
 * @returns Um objeto com os dados da requisição ou null se malformada.
 */
function parseHttpRequest(requestData: string): { method: string, url: string, version: string } | null {
    // Pega a primeira linha da requisição
    const lines: string[] = requestData.split('\r\n');
    if (lines.length === 0 || typeof lines[0] === 'undefined') return null;

    const requestLine: string = lines[0].trim();
    const parts = requestLine.split(/\s+/) as [string, string, string]; // divide por espaços

    if (parts.length !== 3) {
        console.log(`[LOG] 400: Requisição mal formada: ${requestLine}`);
        return null;
    }

    const [method, url, version] = parts;

    // suporte apenas a GET
    if (method !== 'GET') {
        console.log(`[LOG] 405: Método não suportado: ${method}`);
        return null;
    }

    return { method, url, version };
}

/**
 * Constrói e envia a resposta HTTP ao cliente.
 * @param socket O socket de conexão.
 * @param response O objeto de resposta (status, headers, body).
 * @param keepAlive Se a conexão deve ser mantida aberta (Keep-Alive).
 */
function sendResponse(socket: net.Socket, response: HttpResponse, keepAlive: boolean): void {
    const statusLine: string = `HTTP/1.1 ${response.statusCode} ${response.statusMessage}`;
    const headers: string[] = [statusLine];

    // headers padrões
    response.headers['Content-Length'] = response.body.length.toString();
    response.headers['Date'] = new Date().toUTCString();

    // se não for Keep-Alive, fecha a conexão
    if (!keepAlive) {
        response.headers['Connection'] = 'close';
    } else if (response.statusCode === 200) {
        response.headers['Connection'] = 'keep-alive';
    }

    for (const key in response.headers) {
        headers.push(`${key}: ${response.headers[key]}`);
    }

    const headerString: string = headers.join('\r\n') + '\r\n\r\n';

    socket.write(headerString, 'utf8', () => {
        socket.write(response.body, () => {
            // se não for Keep-Alive, fecha o socket.
            if (!keepAlive || response.statusCode !== 200) {
                socket.end();
            }
        });
    });
}

/**
 * Envia uma resposta de erro HTTP e fecha a conexão.
 * @param socket O socket de conexão.
 * @param statusCode O código de status HTTP (ex: 404).
 * @param statusMessage A mensagem de status (ex: Not Found).
 * @param keepAlive Indica se o Keep-Alive estava ativo (o erro forçará o fechamento).
 */
async function sendErrorResponse(
    socket: net.Socket,
    statusCode: number,
    statusMessage: string,
    keepAlive: boolean = false
): Promise<void> {

    let filePath: string;
    let contentType: string;

    if (statusCode === 404) {
        filePath = path.join(PUBLIC_DIR, '404.html');
        contentType = MIME_TYPES['.html'];
    } else {
        filePath = '';
        contentType = MIME_TYPES['.html'];
    }

    let body: Buffer;

    try {
        if (filePath && fs.existsSync(filePath)) {
            body = await fs.promises.readFile(filePath);
        } else {
            body = Buffer.from(`<!DOCTYPE html><html><head><title>${statusCode} ${statusMessage}</title></head><body><h1>${statusCode} ${statusMessage}</h1><p>Ocorreu um erro no servidor.</p></body></html>`, 'utf8');
        }
    } catch (e) {
        // falha ao ler o 404.html
        body = Buffer.from(`<h1>${statusCode} ${statusMessage}</h1>`, 'utf8');
    }

    const response: HttpResponse = {
        statusCode: statusCode,
        statusMessage: statusMessage,
        headers: {
            'Content-Type': contentType,
            'Connection': 'close',
        },
        body: body,
    };

    sendResponse(socket, response, false); // força o fechamento
}

/**
 * Roteia e serve o arquivo estático requisitado.
 * @param socket O socket de conexão.
 * @param request O objeto de requisição parseado.
 */
async function handleRequest(
    socket: net.Socket,
    request: { method: string, url: string, version: string }
): Promise<void> {

    let urlPath: string = request.url === '/' ? '/index.html' : request.url;

    // decodifica a URL
    try {
        urlPath = decodeURIComponent(urlPath);
    } catch (e) {
        return sendErrorResponse(socket, 400, 'Bad Request', request.version === 'HTTP/1.1');
    }

    const safePath: string = path.normalize(urlPath).replace(/^(\.\.(\/|\\|$))+/, '');
    const fullPath: string = path.join(PUBLIC_DIR, safePath);

    const relativePath = path.relative(PUBLIC_DIR, fullPath);

    if (relativePath.startsWith('..')) {
        console.log(`[LOG] 403: Tentativa de Directory Traversal detectada: ${request.url} -> ${fullPath}`);
        return sendErrorResponse(socket, 403, 'Forbidden', request.version === 'HTTP/1.1');
    }

    try {
        // verifica se o arq existe e é um arq, pq pode ser um dir
        const stat = await fs.promises.stat(fullPath);
        if (!stat.isFile()) {
            return sendErrorResponse(socket, 404, 'Not Found', request.version === 'HTTP/1.1');
        }

        // lê o conteúdo do arquivo
        const fileContent: Buffer = await fs.promises.readFile(fullPath);

        // MIME Type
        const ext: string = path.extname(fullPath).toLowerCase();
        const contentType: string = MIME_TYPES[ext] || MIME_TYPES['default'];

        const response: HttpResponse = {
            statusCode: 200,
            statusMessage: 'OK',
            headers: {
                'Content-Type': contentType,
                'Keep-Alive': `timeout=${KEEP_ALIVE_TIMEOUT / 1000}, max=100`,
                'Server': 'Apache-0.5-TS'
            },
            body: fileContent,
        };

        // envia a resposta com Keep-Alive
        const keepAlive = request.version === 'HTTP/1.1';
        sendResponse(socket, response, keepAlive);

    } catch (e: any) {
        // se a leitura falhar, é um 404
        if (e.code === 'ENOENT') {
            console.log(`[LOG] 404: Arquivo não encontrado: ${fullPath}`);
            return sendErrorResponse(socket, 404, 'Not Found', request.version === 'HTTP/1.1');
        }

        // qlqr outro erro é por conta do servidor
        console.error(`[ERRO] 500: Erro ao servir arquivo: ${fullPath}. Erro: ${e.message}`);
        return sendErrorResponse(socket, 500, 'Internal Server Error', request.version === 'HTTP/1.1');
    }
}

// 1. Criação do Servidor TCP (Net.Server)
const server: net.Server = net.createServer((socket: net.Socket) => {

    const remoteAddress: string = socket.remoteAddress || 'unknown';
    const remotePort: number = socket.remotePort || 0;

    console.log(`[LOG] Cliente conectado: ${remoteAddress}:${remotePort}`);

    let requestData: string = '';

    // ativa o timeout para fechar a conexão por inatividade
    socket.setTimeout(KEEP_ALIVE_TIMEOUT);

    socket.on('timeout', () => {
        console.log(`[LOG] Timeout (${KEEP_ALIVE_TIMEOUT / 1000}s) atingido. Fechando socket.`);
        socket.end();
    });

    socket.on('data', (data: Buffer) => {
        // reseta o timeout a cada novo dado
        socket.setTimeout(KEEP_ALIVE_TIMEOUT);

        requestData += data.toString('utf8');

        // verifica se foi recebido a linha divisória do cabeçalho
        if (requestData.includes('\r\n\r\n')) {

            // processamento de requisição
            const request = parseHttpRequest(requestData);

            if (!request) {
                // erro de parsing
                sendErrorResponse(socket, 400, 'Bad Request', false);
            } else {
                // processa a requisição e serve o arquivo
                handleRequest(socket, request)
                    .catch(e => {
                        console.error(`[ERRO GERAL] Falha no handleRequest: ${e.message}`);
                        sendErrorResponse(socket, 500, 'Internal Server Error', request.version === 'HTTP/1.1');
                    });
            }

            // limpa o buffer para receber a próxima requisição na mesma conexão
            requestData = '';

        }
    });

    socket.on('close', () => {
        console.log(`[LOG] Cliente desconectado: ${remoteAddress}:${remotePort}`);
        // limpa para n ter vazamento de memória
        socket.setTimeout(0);
    });

    socket.on('error', (err: Error) => {
        console.error(`[ERRO] Socket: ${err.message}`);
        socket.end();
    });
});


// Inicia o servidor
server.listen(PORT, HOST, () => {
    console.log(`\n*** Servidor Web Primitivo (TCP/TS) rodando em http://${HOST}:${PORT} ***`);
    console.log(`*** Pasta 'public' sendo servida de: ${PUBLIC_DIR} ***`);
});