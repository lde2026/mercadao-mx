import crypto from 'node:crypto';
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import * as repo from './repositorio.js';
import { log } from './log.js';
import { adaptador, PLATAFORMAS } from './adapters/index.js';
import { concluirLead } from './fluxo-lead.js';
import { registrarEvento, perfilDoLead, esquecerLead, mascararIp } from './eventos.js';
import { calcularAcesso, avisoDeCobranca, avisoDeCota, avisoDeTeste } from './billing/acesso.js';
import {
  PLANOS, precoDoPlano, IMPLANTACAO, DESCONTO_ANUAL,
  precoDaImplantacao, FORMAS_IMPLANTACAO, PARCELAS_IMPLANTACAO, DESCONTO_AVISTA,
} from './billing/planos.js';
import { MODELOS } from './modelos.js';
import { sugerirFluxo, temRedator } from './redator.js';
import * as asaas from './billing/asaas.js';
import * as kiwify from './billing/kiwify.js';
import { agendar } from './tarefas.js';
import { credenciaisProntas } from './credenciais.js';
import { registrarRotasOauth, concluirOauth, configuracaoOauth } from './oauth.js';
import { enviarRecuperacaoSenha, avisarOperador } from './avisos.js';
import { TERMOS } from './termos.js';
import { CHAVE_DEMO, fluxoDemo, cupomDemo, LOJA_DEMO } from './demo.js';
import { exigirAmbiente } from './ambiente.js';
import { ipDoCliente, SALTOS_CONFIAVEIS } from './rede.js';
import {
  carregarConta, exigirConta, exigirOperador, ehOperador, aplicarRegua, entrar,
  exigirAtendimento, montarCookie, limparCookie,
} from './auth.js';
import * as atendimento from './atendimento.js';
import * as atendeai from './billing/atendeai.js';
import { interpretar, temAssistente } from './atendente.js';
import { acharLink, lerPagina, lerLoja } from './pagina.js';
import * as whatsapp from './whatsapp.js';
import * as demonstracao from './demonstracao.js';
import * as agente from './agente.js';
import { compararConstante } from './cripto.js';

const aqui = path.dirname(fileURLToPath(import.meta.url));
const app = express();
app.disable('x-powered-by');
// Numero exato de saltos confiaveis, nunca `true`: ver src/rede.js.
app.set('trust proxy', SALTOS_CONFIAVEIS);

/**
 * Express 4 nao captura promessa rejeitada de handler async: a falha some e a
 * requisicao fica pendurada ate o cliente desistir, segurando a conexao. Como
 * quase toda rota aqui e async, embrulhamos uma vez, no topo, em vez de
 * lembrar de tratar em cada uma. O erro passa a chegar no handler do fim do
 * arquivo, que registra e responde 500.
 *
 * Handler de erro tem quatro argumentos e fica de fora: embrulhar ele mudaria
 * a aridade e o Express deixaria de reconhece-lo como tratador de erro.
 */
function embrulhar(fn) {
  if (typeof fn !== 'function' || fn.length === 4) return fn;
  const embrulhado = (req, res, proximo) => {
    try {
      return Promise.resolve(fn(req, res, proximo)).catch(proximo);
    } catch (erro) {
      return proximo(erro);
    }
  };
  Object.defineProperty(embrulhado, 'name', { value: fn.name });
  return embrulhado;
}
for (const metodo of ['get', 'post', 'put', 'delete', 'options', 'use']) {
  const original = app[metodo].bind(app);
  app[metodo] = (...args) => original(...args.map(embrulhar));
}

const URL_PUBLICA = process.env.URL_PUBLICA || 'http://localhost:3000';
const PRODUCAO = process.env.NODE_ENV === 'production';

/**
 * Quem chega por http vai para https.
 *
 * O painel nunca precisou disto porque o Cloudflare esta na frente dele e ja
 * redireciona. A landing foi apontada direto para o servidor, e sem o
 * redirecionamento o navegador abria a pagina em http e carimbava "nao
 * seguro" no endereco, com o certificado valido e tudo. Numa pagina de venda
 * isso e o primeiro que o visitante le.
 *
 * O destino nunca sai do Host recebido sem conferencia: ele e escolhido pelo
 * cliente, e redirecionar para o que vier transforma esta rota num
 * encaminhador para qualquer site. So os hosts que a instalacao reconhece
 * passam; qualquer outro segue sem redirecionar.
 *
 * Sem x-forwarded-proto nao ha redirecionamento: e assim que o Railway bate
 * no /saude por dentro, em http, e nao pode levar 301 nessa checagem.
 */
function ehHostProprio(host) {
  // Lido na chamada, nao na carga: as listas de host sao declaradas mais
  // abaixo, e montar o conjunto aqui em cima deixaria o arquivo sem subir.
  const limpo = String(host || '').toLowerCase().split(':')[0];
  if (!limpo) return false;
  if (HOST_LANDING.includes(limpo)) return true;
  if (HOST_ATENDEAI.includes(limpo)) return true;
  try { return new URL(URL_PUBLICA).hostname.toLowerCase() === limpo; } catch { return false; }
}

app.use((req, res, proximo) => {
  const protocolo = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  if (!protocolo || protocolo === 'https') return proximo();
  if (!ehHostProprio(req.headers.host)) return proximo();
  return res.redirect(301, `https://${String(req.headers.host).toLowerCase()}${req.originalUrl}`);
});

/**
 * Cabecalhos de seguranca. O widget e o rastreador sao carregados dentro da
 * loja do cliente, entao eles ficam de fora do frame-ancestors; o painel
 * nunca deve abrir dentro de iframe de terceiro.
 */
app.use((req, res, proximo) => {
  res.set('X-Content-Type-Options', 'nosniff');
  res.set('Referrer-Policy', 'strict-origin-when-cross-origin');
  if (PRODUCAO) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  if (ehLanding(req) || ehVitrineAtendeAi(req)) {
    // A landing usa fonte do Google. Ela nao tem sessao, nao tem formulario e
    // nao toca em dado de ninguem, entao abrir a folha de estilo e a fonte
    // nao aumenta o que um atacante alcanca. O script continua so do proprio
    // dominio, que e a linha que importa.
    res.set('X-Frame-Options', 'DENY');
    res.set('Content-Security-Policy',
      "default-src 'self'; script-src 'self'; "
      + "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; "
      + "font-src 'self' https://fonts.gstatic.com; img-src 'self' data:; "
      + "connect-src 'self'; frame-src https://www.youtube.com https://player.vimeo.com; "
      + "frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
    return proximo();
  }
  const publico = req.path === '/widget.js' || req.path === '/rastreador.js'
    || req.path.startsWith('/w/') || req.path === '/e' || req.path.startsWith('/webhook/')
    || req.path.startsWith('/tray/') || req.path.startsWith('/nuvemshop/');
  if (!publico) {
    res.set('X-Frame-Options', 'DENY');
    res.set('Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; "
      + "connect-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'self'");
  }
  proximo();
});

/**
 * A landing mora no mesmo servidor, escolhida pelo Host.
 *
 * Ela podia ficar numa hospedagem estatica, mas seria mais uma conta, mais um
 * deploy e mais um lugar onde o preco escrito na pagina envelhece separado do
 * preco cobrado no produto. Aqui ela sobe no mesmo commit que o resto.
 *
 * Quem chega por capta ve so a pagina de venda. As rotas de API, widget e
 * webhook nem sao oferecidas nesse host, e o painel continua em captapp.
 */
const HOST_LANDING = String(process.env.HOST_LANDING || 'capta.lojadoecommerce.com.br')
  .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);

const PASTA_LANDING = path.join(aqui, '..', 'landing');
const PAGINAS_LANDING = {
  '/': 'index.html',
  '/termos': 'termos.html',
  '/privacidade': 'privacidade.html',
};

function ehLanding(req) {
  const host = String(req.headers.host || '').toLowerCase().split(':')[0];
  return HOST_LANDING.includes(host);
}

const estaticoLanding = express.static(PASTA_LANDING, { maxAge: '5m' });

app.use((req, res, proximo) => {
  if (!ehLanding(req)) return proximo();
  // O Railway bate no /saude pelo dominio que ele quiser; respondendo so no
  // host do painel, o servico apareceria fora do ar sem estar.
  if (req.path === '/saude') return proximo();

  const caminho = req.path.replace(/\/+$/, '') || '/';
  const pagina = PAGINAS_LANDING[caminho];
  if (pagina) return res.sendFile(path.join(PASTA_LANDING, pagina));

  // Endereco errado numa pagina de venda nao merece tela de erro: leva de
  // volta para a oferta.
  return estaticoLanding(req, res, () => res.redirect(302, '/'));
});

/**
 * O Atende Ai: mesma aplicacao, outro Host, outro nome.
 *
 * O modulo de atendimento e vendido separado e tem nome proprio, entao ele
 * ganha o endereco dele. Nao e um segundo servico: e o mesmo processo, o
 * mesmo banco e o mesmo deploy, respondendo diferente conforme o dominio pelo
 * qual o navegador chegou. Dois deploys separados seria duas contas, dois
 * commits e dois lugares onde a mesma informacao envelhece.
 *
 * A raiz e a pagina de venda; /app e o painel de sempre. Os arquivos do
 * painel sao pedidos pela raiz (/painel.js), entao eles continuam valendo
 * aqui, e /api tambem, senao o painel carregaria sem conseguir falar com o
 * servidor.
 */
const HOST_ATENDEAI = String(process.env.HOST_ATENDEAI || 'atendeai.lojadoecommerce.com.br')
  .split(',').map((h) => h.trim().toLowerCase()).filter(Boolean);

const PASTA_ATENDEAI = path.join(aqui, '..', 'atendeai');
const PASTA_PAINEL = path.join(aqui, '..', 'painel');
const estaticoAtendeAi = express.static(PASTA_ATENDEAI, { maxAge: '5m' });
const estaticoPainel = express.static(PASTA_PAINEL, { index: false });

/*
 * A marca tambem pode chegar por cabecalho, e nao so pelo Host.
 *
 * O plano do Railway so aceita dois dominios proprios, e os dois ja estao
 * ocupados pelo capta e pelo captapp. Entao o atendeai entra pelo Cloudflare,
 * que troca o Host por um que o Railway conhece antes de encostar aqui. Com o
 * Host reescrito, o unico jeito de saber por onde o visitante entrou e o
 * Cloudflare contar, e e isso que este cabecalho faz.
 *
 * Ele carrega um segredo, e nao um "sim": cabecalho que qualquer um pode
 * mandar e qualquer um escolhendo qual produto a tela mostra. O estrago seria
 * pequeno, porque o que muda e so qual pagina publica a propria pessoa ve,
 * mas o segredo custa uma variavel de ambiente e tira a duvida.
 *
 * Sem MARCA_ATENDEAI no ambiente o cabecalho nao vale nada, e so o Host
 * decide. E o que mantem a instalacao de quem nao usa Cloudflare igual.
 */
const MARCA_ATENDEAI = String(process.env.MARCA_ATENDEAI || '');
const CABECALHO_MARCA = 'x-capta-marca';

function ehAtendeAi(req) {
  const host = String(req.headers.host || '').toLowerCase().split(':')[0];
  if (HOST_ATENDEAI.includes(host)) return true;
  const marca = String(req.headers[CABECALHO_MARCA] || '');
  return Boolean(MARCA_ATENDEAI) && Boolean(marca)
    && compararConstante(marca, MARCA_ATENDEAI);
}

/**
 * Neste dominio, tudo que nao e o painel nem a API e pagina de venda.
 *
 * A distincao decide o cabecalho de seguranca: a vitrine carrega fonte do
 * Google e ganha a CSP mais frouxa da landing, enquanto o painel continua com
 * a regra fechada de sempre. Sem isso, ou a pagina abre sem tipografia, ou o
 * painel afrouxa junto, e e o painel que tem sessao e dado de cliente.
 */
function ehVitrineAtendeAi(req) {
  // Pela porta do caminho, a vitrine e tudo embaixo de /atendeai menos o
  // painel. Os arquivos do painel sao pedidos pela raiz, entao eles nem
  // passam por aqui.
  if (req.path === PREFIXO_ATENDEAI || req.path.startsWith(`${PREFIXO_ATENDEAI}/`)) {
    return !(req.path === `${PREFIXO_ATENDEAI}/app`
      || req.path.startsWith(`${PREFIXO_ATENDEAI}/app/`));
  }
  if (!ehAtendeAi(req)) return false;
  return !(req.path === '/app' || req.path.startsWith('/app/')
    || req.path.startsWith('/api/') || req.path === '/painel.js' || req.path === '/painel.css');
}

app.use((req, res, proximo) => {
  if (!ehAtendeAi(req)) return proximo();
  // A resposta depende do cabecalho, e nao so do endereco: cache que guardar
  // uma e servir na outra entrega o produto errado.
  res.set('Vary', CABECALHO_MARCA);

  // O que a aplicacao precisa que continue existindo neste host. O /interno
  // esta aqui porque o agente le a base pelo dominio que o lojista conhece:
  // sem isto ele cairia na pagina de venda em vez da base, e o atendimento
  // responderia com nada sem erro nenhum aparecer.
  if (req.path === '/saude' || req.path.startsWith('/api/')
      || req.path.startsWith('/interno/')) return proximo();
  if (req.path === '/painel.js' || req.path === '/painel.css') {
    return estaticoPainel(req, res, () => res.status(404).end());
  }

  // Sem a barra o painel nao acharia os proprios arquivos, e quem entrou pelo
  // Atende Ai quer a base, nao o resumo de leads.
  // Sem destino fixo: o painel decide a primeira tela, e conta nova vai
  // para o Comecar. Com "#/atendimento" aqui, o endereco que o visitante
  // pediu, como o "#/criar" do botao da landing, era jogado fora no
  // redirecionamento e ele caia no login em vez do cadastro.
  if (req.path === '/app') return res.redirect(302, '/app/');
  if (req.path.startsWith('/app/')) return res.sendFile(path.join(PASTA_PAINEL, 'index.html'));

  const caminho = req.path.replace(/\/+$/, '') || '/';
  // Termos e privacidade sao os mesmos da casa, e nao copia que desencontra.
  const juridica = PAGINAS_LANDING[caminho];
  if (juridica && caminho !== '/') return res.sendFile(path.join(PASTA_LANDING, juridica));

  return estaticoAtendeAi(req, res, () => estaticoLanding(req, res, () => res.redirect(302, '/')));
});

/**
 * O Atende Ai tambem atende por caminho, e nao so por dominio.
 *
 * O plano do Railway nao tem vaga para um terceiro dominio proprio, e a zona
 * de DNS nao esta num lugar que permita reescrever o Host. Entao, ate o
 * endereco proprio existir, o produto atende em /atendeai no dominio do
 * painel. E a mesma pagina e o mesmo painel: muda o lugar, nao o conteudo.
 *
 * Por isso os enderecos dentro da pagina sao relativos. O mesmo arquivo serve
 * na raiz do dominio proprio e embaixo do /atendeai, e nao ha duas versoes
 * para manter em dia, que e como uma delas envelhece sem ninguem ver.
 */
const PREFIXO_ATENDEAI = '/atendeai';

/*
 * Os dois primeiros sao expressao regular, e nao texto, porque o Express
 * casa "/atendeai" com "/atendeai/" tambem: com texto, o redirecionamento
 * que acrescenta a barra cairia nele mesmo, para sempre.
 *
 * A barra importa: sem ela o navegador resolve "app" contra a raiz do
 * dominio e o lojista cai no painel do Captapp.
 */
app.get(/^\/atendeai$/, (_req, res) => res.redirect(302, `${PREFIXO_ATENDEAI}/`));

app.get(/^\/atendeai\/app$/, (_req, res) => (
  res.redirect(302, `${PREFIXO_ATENDEAI}/app/`)
));
app.get(/^\/atendeai\/app\//, (_req, res) => (
  res.sendFile(path.join(PASTA_PAINEL, 'index.html'))
));

// O painel pede /painel.js e /api pela raiz, e neste dominio e dali mesmo que
// eles saem: nao ha nada a reescrever.
app.use(PREFIXO_ATENDEAI, estaticoAtendeAi);

/**
 * Termos e privacidade respondem em qualquer dominio.
 *
 * Elas sao linkadas de fora: da pagina de venda do Captapp, da do Atende Ai e
 * do aceite no cadastro. Amarrar as duas a um dominio so significa que o dia
 * em que esse dominio sair do ar, ou deixar de ser pago, e o dia em que a
 * loja fica sem contrato publicado, e isso e obrigacao legal, nao enfeite.
 *
 * Os arquivos continuam morando na pasta da landing: e uma copia so, servida
 * de varios lugares, e nao varias copias para desencontrar.
 */
for (const [caminho, arquivo] of Object.entries(PAGINAS_LANDING)) {
  if (caminho === '/') continue;
  app.get(caminho, (_req, res) => res.sendFile(path.join(PASTA_LANDING, arquivo)));
}
app.get('/legal.css', (_req, res) => res.sendFile(path.join(PASTA_LANDING, 'legal.css')));

/** Para o Railway e para o monitoramento. Confere o banco, nao so o processo. */
app.get('/saude', async (_req, res) => {
  try {
    const { consultar } = await import('./db.js');
    await consultar('select 1');
    res.json({ ok: true, banco: true });
  } catch (erro) {
    res.status(503).json({ ok: false, banco: false });
  }
});

// --------------------------------------------------------------- webhooks ---
// Corpo cru antes do parser de JSON: a assinatura e conferida sobre os bytes
// exatos que chegaram, e o JSON.parse seguido de stringify muda os bytes.

/*
 * O WhatsApp da loja.
 *
 * Este e o unico lugar do projeto em que um modelo fala direto com alguem que
 * nao e cliente nosso. O caminho inteiro mora aqui: a Meta entrega a mensagem,
 * o phone_number_id diz de qual loja ela e, a base vira resposta e a resposta
 * volta pela Meta.
 *
 * A confirmacao do cadastro do webhook vem antes de tudo, e sem corpo: e so a
 * Meta perguntando se este endereco e nosso mesmo.
 */
app.get('/webhook/whatsapp', (req, res) => {
  const desafio = whatsapp.desafioDoWebhook(req.query);
  if (desafio === null) {
    log.aviso('whatsapp.verificacao_recusada', {});
    return res.status(403).end();
  }
  res.type('text/plain').send(desafio);
});

app.post('/webhook/whatsapp', express.raw({ type: '*/*', limit: '512kb' }), async (req, res) => {
  if (!whatsapp.assinaturaConfere(req.body, req.headers['x-hub-signature-256'])) {
    log.aviso('whatsapp.assinatura_recusada', {});
    return res.status(401).end();
  }

  let corpo;
  try {
    corpo = JSON.parse(req.body.toString('utf8'));
  } catch {
    return res.status(400).end();
  }

  /*
   * Responder antes de pensar.
   *
   * A Meta reenvia o evento se a gente demorar, e pensar aqui demora: e uma
   * chamada ao modelo mais uma de envio. Demorar viraria mensagem repetida
   * para o cliente e conta dobrada para a loja.
   */
  res.status(200).end();

  for (const mensagem of whatsapp.lerEvento(corpo)) {
    atenderMensagem(mensagem).catch((erro) => {
      log.erro('whatsapp.atendimento_falhou', { motivo: erro.message });
    });
  }
});

/**
 * O ciclo de uma mensagem.
 *
 * Em ordem: de quem e, ja vi essa, guarda a fala, manda o que o lojista
 * escreveu no painel, e so entao responde. Guardar a fala vem antes de
 * responder de proposito: se o modelo falhar, o lojista ainda ve que um
 * cliente chamou, em vez de a mensagem desaparecer.
 */
async function atenderMensagem(msg) {
  const conta = await repo.contaPorPhoneId(msg.phoneId);
  if (!conta || !conta.modulo_atendimento) return;
  if (!(await repo.primeiraVezQueVejo(conta.id, msg.id))) return;

  const texto = msg.tipo === 'text' ? String(msg.texto || '').trim() : '';
  const atend = await repo.registrarFala(conta.id, {
    cliente: msg.de,
    nome: msg.nome,
    direcao: 'cliente',
    texto: texto || `[${msg.tipo || 'mensagem'} que eu ainda nao sei ler]`,
  });
  if (!atend) return;

  const token = repo.tokenDoWhatsapp(conta);
  if (!token) {
    log.erro('whatsapp.sem_token', { conta_id: conta.id });
    return;
  }

  const mandar = async (resposta, comoHumano = false) => {
    await whatsapp.enviarTexto({
      phoneId: conta.whatsapp_phone_id, token, para: msg.de, texto: resposta, contaId: conta.id,
    });
    await repo.registrarFala(conta.id, {
      cliente: msg.de, direcao: comoHumano ? 'humano' : 'agente', texto: resposta,
    });
    await atendimento.somarConsumo(conta.id, 1);
  };

  // O que o lojista escreveu no painel sai antes da resposta automatica: ele
  // escreveu primeiro, e chegar depois do robo seria conversa fora de ordem.
  await despacharFila(conta, token, msg.de, mandar);

  if (conta.atendimento_pausado) {
    /*
     * Recado no maximo uma vez por hora por conversa. Sem o teto, um cliente
     * mandando cinco mensagens seguidas receberia cinco vezes o mesmo aviso,
     * e a loja pagaria as cinco.
     */
    if (conta.atendimento_recado
      && await repo.consumirLimite(`recado:${atend.id}`, 3600, 1)) {
      await mandar(conta.atendimento_recado);
    }
    return;
  }

  // Assumida pelo lojista: o agente fica calado nela, e so nela.
  if (atend.estado !== 'ia') return;

  if (!texto) {
    await mandar('Recebi a sua mensagem, mas por aqui eu só consigo ler texto. Pode escrever o que você precisa?');
    return;
  }

  /*
   * Teto diario por conta, bem acima de qualquer faixa.
   *
   * Ele nao e regra de plano: passar da faixa vira excedente na fatura, nao
   * silencio. Isto aqui e freio de incendio, para um laco de mensagem nao
   * virar conta de milhares de reais numa madrugada.
   */
  if (!(await repo.consumirLimite(`agente:${conta.id}`, 86400, 3000))) {
    log.erro('agente.teto_diario', { conta_id: conta.id });
    return;
  }

  const linha = await atendimento.base(conta.id);

  /*
   * Sem base, o agente nao fala.
   *
   * Um numero pode ser conectado antes de a base estar pronta, e e o que
   * acontece quando se liga um numero que ja atende de verdade. Sem este
   * corte, o agente responderia "vou confirmar com a equipe" a tudo, com
   * cliente de verdade do outro lado, e a loja pagaria cada uma dessas
   * respostas vazias.
   *
   * A conversa passa para o lojista em vez de ficar muda: ela aparece como
   * esperando por ele, e o aviso de conversa parada leva um e-mail. Calar e
   * marcar e melhor que falar sem saber.
   */
  if (!baseDaParaAtender(linha)) {
    await repo.definirEstadoAtendimento(conta.id, atend.id, 'humano');
    log.aviso('agente.sem_base', { conta_id: conta.id, atendimento_id: atend.id });
    await repo.alertarUmaVezNoMes({
      contaId: conta.id, tipo: 'agente_sem_base', gravidade: 'erro',
      mensagem: 'Chegou mensagem no WhatsApp e a base ainda nao esta pronta.'
        + ' O agente nao respondeu, para nao falar o que nao sabe.',
      dados: {},
    });
    return;
  }

  const historico = await repo.falasDaConversa(conta.id, atend.id, 12);
  // A fala que acabou de entrar ja esta no historico; a pergunta vai separada.
  const anteriores = historico.slice(0, -1);

  let resposta;
  try {
    resposta = await agente.responder({
      base: atendimento.conteudo(linha), historico: anteriores, pergunta: texto, contaId: conta.id,
    });
  } catch (erro) {
    log.erro('agente.falhou', { conta_id: conta.id, motivo: erro.message });
    await repo.alertar({
      contaId: conta.id, tipo: 'agente_falhou', gravidade: 'erro',
      mensagem: 'O agente nao conseguiu responder um cliente no WhatsApp.',
      dados: { atendimento_id: atend.id },
    });
    return;
  }

  await mandar(resposta);
}

/** O que o lojista escreveu no painel para este cliente, na ordem. */
async function despacharFila(conta, token, cliente, mandar) {
  const alvo = repo.numeroCanonico(cliente);
  const fila = await repo.saidaPendente(conta.id, 10);
  for (const item of fila) {
    if (repo.numeroCanonico(item.cliente) !== alvo) continue;
    try {
      await mandar(item.texto, true);
      await repo.marcarSaidaEntregue(conta.id, item.id);
    } catch (erro) {
      // Nao marca entregue: sai na proxima. Melhor repetir que sumir.
      log.erro('whatsapp.fila_falhou', { conta_id: conta.id, motivo: erro.message });
      return;
    }
  }
}

app.post('/webhook/asaas', express.raw({ type: '*/*', limit: '256kb' }), async (req, res) => {
  if (!asaas.conferirToken(req.headers)) {
    log.aviso('webhook.recusado', { origem: 'asaas', motivo: 'token' });
    return res.status(401).end();
  }
  try {
    const resultado = await asaas.processarWebhook(JSON.parse(req.body.toString('utf8')));
    res.json(resultado);
  } catch (erro) {
    log.erro('webhook.falhou', { origem: 'asaas', motivo: erro.message });
    await repo.alertar({
      tipo: 'webhook_cobranca_falhou', gravidade: 'erro',
      mensagem: `Webhook do Asaas nao processou: ${erro.message}`,
      dados: { origem: 'asaas' },
    });
    res.status(500).json({ erro: 'falha ao processar' });
  }
});

app.post('/webhook/kiwify', express.raw({ type: '*/*', limit: '256kb' }), async (req, res) => {
  const bruto = req.body.toString('utf8');
  if (!kiwify.conferirAssinatura(bruto, req.query.signature)) {
    log.aviso('webhook.recusado', { origem: 'kiwify', motivo: 'assinatura' });
    return res.status(401).end();
  }
  try {
    res.json(await kiwify.processarWebhook(JSON.parse(bruto)));
  } catch (erro) {
    log.erro('webhook.falhou', { origem: 'kiwify', motivo: erro.message });
    await repo.alertar({
      tipo: 'webhook_cobranca_falhou', gravidade: 'erro',
      mensagem: `Webhook da Kiwify nao processou: ${erro.message}`,
      dados: { origem: 'kiwify' },
    });
    res.status(500).json({ erro: 'falha ao processar' });
  }
});

/** Webhook de pedido da loja. A verificacao muda por plataforma. */
app.post('/webhook/loja/:chave', express.raw({ type: '*/*', limit: '512kb' }),
  limitar({ porChave: 600, porIp: 120 }), async (req, res) => {
  const conexao = await repo.buscarConexaoPorChave(req.params.chave);
  if (!conexao) return res.status(404).end();

  const api = adaptador(conexao.plataforma);
  const bruto = req.body.toString('utf8');

  // Conferir a assinatura ANTES de qualquer coisa cara. A chave da loja e
  // publica, viaja no HTML de toda vitrine; sem esta ordem, quem a copiasse
  // forcava o servidor a decifrar credencial e, na Tray, a gastar rodadas de
  // renovacao de token que podem invalidar a credencial do cliente.
  const credenciais = await repo.credenciaisDaConexao(conexao.conta_id, conexao.id);
  if (!api.verificarWebhook?.(credenciais, bruto, req.headers)) {
    log.aviso('webhook.recusado', {
      conta_id: conexao.conta_id, conexao_id: conexao.id, motivo: 'assinatura',
    });
    return res.status(401).end();
  }

  try {
    // Quem sabe ler o pedido na API le de novo: o corpo do webhook so
    // aponta o id. No WooCommerce o corpo assinado ja e o pedido inteiro.
    let normalizado;
    if (api.lerPedido) {
      const idPedido = api.idDoWebhook ? api.idDoWebhook(bruto) : JSON.parse(bruto).id;
      normalizado = await api.lerPedido(await credenciaisProntas(conexao), idPedido);
      // Pedido ainda nao pago: responde 200 para a plataforma nao reenviar e
      // espera a proxima notificacao.
      if (!normalizado) return res.json({ ok: true, ignorado: 'nao pago' });
    } else {
      const pedido = JSON.parse(bruto);
      normalizado = {
        idExterno: String(pedido.id),
        valor: Number(pedido.total || 0),
        cupomCodigo: pedido.coupon_lines?.[0]?.code || null,
        feitoEm: pedido.date_created_gmt ? `${pedido.date_created_gmt}Z` : new Date().toISOString(),
      };
    }

    const gravado = await repo.registrarPedido({
      contaId: conexao.conta_id, conexaoId: conexao.id, ...normalizado,
    });
    log.info('pedido.registrado', {
      conta_id: conexao.conta_id, conexao_id: conexao.id,
      atribuido: Boolean(gravado?.lead_id),
    });
    res.json({ ok: true });
  } catch (erro) {
    log.erro('pedido.falhou', {
      conta_id: conexao.conta_id, conexao_id: conexao.id, motivo: erro.message,
    });
    res.status(500).json({ erro: 'falha ao registrar pedido' });
  }
});

// Teto de corpo depois dos webhooks, que tem o proprio.
app.use(express.json({ limit: '32kb' }));

// ------------------------------------------------------- limite e publico ---

/**
 * /e e /w/* aceitam requisicao de qualquer navegador do mundo. Sem teto, uma
 * tarde basta para encher o banco de lead falso ou queimar o lote de cupons de
 * um cliente. O limite conta por chave e por IP: so por chave, um atacante
 * derruba a loja inteira; so por IP, ele troca de IP.
 */
function limitar({ porChave, porIp, janela = 60, chaveNoCorpo = false }) {
  return async (req, res, proximo) => {
    // O /e recebe a chave da loja no corpo, e nao na rota. Sem isto o balde
    // por chave era um so para o mundo inteiro: uma loja sob ataque derrubava
    // o rastreamento de todas as outras, e nenhuma tinha teto proprio.
    const chave = req.params.chave || (chaveNoCorpo ? req.body?.chave : null) || 'sem-chave';
    const ip = ipDoCliente(req) || 'sem-ip';
    const [okChave, okIp] = await Promise.all([
      repo.consumirLimite(`chave:${chave}`, janela, porChave),
      repo.consumirLimite(`ip:${ip}:${chave}`, janela, porIp),
    ]);
    if (!okChave || !okIp) {
      log.aviso('limite.estourado', { chave_loja: chave, por: okChave ? 'ip' : 'chave' });
      return res.status(429).json({ erro: 'muitas requisicoes' });
    }
    proximo();
  };
}

/**
 * O widget roda no dominio da loja do cliente, entao a origem e sempre outra.
 *
 * A origem e devolvida especifica e nao como curinga porque o sendBeacon do
 * rastreador manda credenciais sempre, e o navegador recusa curinga nesse
 * caso. Liberar credencial aqui nao abre nada: estas rotas nao leem cookie,
 * autenticam pela chave da loja, e o cookie do painel e SameSite Lax, entao
 * nem chega a viajar.
 *
 * Allow-Headers com Content-Type e obrigatorio: sem ele o preflight do POST
 * com JSON e recusado e nenhum lead sai de loja nenhuma.
 */
function liberarOrigem(req, res, proximo) {
  const origem = req.headers.origin;
  // Sem Allow-Credentials: nenhuma rota publica le cookie de sessao, e o
  // cabecalho so serviria de armadilha para a proxima rota que lesse.
  res.set('Access-Control-Allow-Origin', origem || '*');
  res.set('Access-Control-Allow-Headers', 'Content-Type');
  res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.set('Access-Control-Max-Age', '86400');
  res.set('Vary', 'Origin');
  proximo();
}

app.options('/w/*', liberarOrigem, (_req, res) => res.status(204).end());
app.options('/e', liberarOrigem, (_req, res) => res.status(204).end());

/**
 * Demonstracao publica. Vem antes das rotas de chave de verdade porque a
 * chave `demo` e reservada: ela nunca pode cair na busca por conexao, nem que
 * alguem consiga cadastrar uma loja com esse valor.
 */
app.get(`/w/fluxo/${CHAVE_DEMO}`, liberarOrigem, limitar({ porChave: 600, porIp: 60 }), (_req, res) => {
  res.set('Cache-Control', 'public, max-age=120');
  res.json(fluxoDemo());
});

app.post(`/w/lead/${CHAVE_DEMO}`, liberarOrigem, limitar({ porChave: 300, porIp: 20 }), (req, res) => {
  // Nada de banco: ver o porque em src/demo.js. O corpo volta junto para a
  // pagina da demonstracao poder mostrar o lead no painel sem guardar nada.
  const corpo = req.body || {};
  res.json({
    demo: true,
    leadId: 'demo',
    cupom: cupomDemo(),
    lead: {
      nome: String(corpo.nome || '').slice(0, 120),
      email: String(corpo.email || '').slice(0, 160),
      telefone: String(corpo.telefone || '').slice(0, 40),
      respostas: Array.isArray(corpo.respostas) ? corpo.respostas.slice(0, 4) : [],
    },
  });
});

/** Configuracao do widget. A conexao e conferida antes de qualquer trabalho. */
app.get('/w/fluxo/:chave', liberarOrigem, limitar({ porChave: 600, porIp: 60 }), async (req, res) => {
  const fluxo = await repo.fluxoPorChave(req.params.chave);
  if (!fluxo) return res.status(404).json({ erro: 'nao encontrado' });
  // Loja pausada pelo lojista: o widget some da vitrine sem mexer na instalacao.
  if (fluxo.status_conexao === 'pausada') return res.status(204).end();

  const acesso = await acessoDaConta(fluxo.conta_id);
  if (!acesso.widget) return res.status(204).end();

  res.set('Cache-Control', 'public, max-age=120');
  res.json({
    convite: fluxo.convite,
    consentimento: fluxo.consentimento,
    perguntas: (fluxo.perguntas || []).slice(0, 3),
    recompensa: fluxo.recompensa || 'cupom',
    modo: fluxo.modo || 'chat',
    abrirApos: fluxo.abrir_apos || 0,
    cor: fluxo.cor || null,
    botaoFormato: fluxo.botao_formato || 'retangular',
    botaoPosicao: fluxo.botao_posicao || 'direita-inferior',
    loja: fluxo.nome_loja,
    rastrear: acesso.rastreamento,
    // So quando o beneficio e o contato humano: o WhatsApp da loja vira o
    // botao da tela final. Com cupom, o botao seria distracao.
    whatsapp: ['diagnostico', 'especialista', 'consultoria'].includes(fluxo.recompensa)
      ? (fluxo.whatsapp || '').replace(/\D/g, '') || null
      : null,
  });
});

/** Fim do chat: grava o lead e tenta o cupom, nessa ordem. */
app.post('/w/lead/:chave', liberarOrigem, limitar({ porChave: 120, porIp: 10 }), async (req, res) => {
  const fluxo = await repo.fluxoPorChave(req.params.chave);
  if (!fluxo) return res.status(404).json({ erro: 'nao encontrado' });
  if (fluxo.status_conexao === 'pausada') return res.status(204).end();

  const acesso = await acessoDaConta(fluxo.conta_id);
  if (!acesso.widget) return res.status(204).end();

  const { nome, email, telefone, respostas, anonimoId, consentimento } = req.body || {};
  if (!consentimento) return res.status(400).json({ erro: 'consentimento obrigatorio' });
  if (!nome || (!email && !telefone)) {
    return res.status(400).json({ erro: 'nome e um contato sao obrigatorios' });
  }

  const conexao = await repo.buscarConexaoPorChave(req.params.chave);
  try {
    const { lead, cupom, recompensa } = await concluirLead({
      conexao,
      fluxo,
      nome: String(nome).slice(0, 120),
      email: email ? String(email).slice(0, 160) : null,
      telefone: telefone ? String(telefone).slice(0, 40) : null,
      respostas: Array.isArray(respostas) ? respostas.slice(0, 3) : [],
      anonimoId: anonimoId ? String(anonimoId).slice(0, 64) : null,
      redeMascarada: null,
    });
    // O leadId volta porque o widget chama window.__captaIdentificar com ele.
    // Conhecer o id nao da acesso a nada: /api/leads/:id exige sessao e
    // confere o dono, que e o que o teste de isolamento garante.
    res.json({
      ok: true,
      leadId: lead.id,
      recompensa,
      cupom: cupom.status === 'criado' ? cupom.codigo : null,
      desconto: cupom.status === 'criado' ? cupom.desconto : null,
    });
  } catch (erro) {
    log.erro('lead.falhou', { conexao_id: conexao?.id, motivo: erro.message });
    res.status(500).json({ erro: 'falha ao registrar' });
  }
});

/** Rastreamento de navegacao. Entra nos dois planos, e so depois do aceite. */
app.post('/e', liberarOrigem, limitar({ porChave: 3000, porIp: 240, chaveNoCorpo: true }), async (req, res) => {
  const { chave, anonimoId, tipo, url, titulo, dados } = req.body || {};
  if (!chave || !anonimoId) return res.status(204).end();

  const conexao = await repo.buscarConexaoPorChave(String(chave));
  if (!conexao) return res.status(204).end();

  const acesso = await acessoDaConta(conexao.conta_id);
  if (!acesso.rastreamento) return res.status(204).end();

  await registrarEvento({
    conexao, anonimoId: String(anonimoId).slice(0, 64), tipo, url, titulo, dados,
    // Nunca o cabecalho cru: ele e escrito pelo cliente. A rede que a gente
    // guarda por LGPD tem que ser a de verdade, ou nao serve para nada.
    ip: ipDoCliente(req),
  });
  res.status(204).end();
});

async function acessoDaConta(contaId) {
  const [assinatura, abertas, leadsNoMes, conta] = await Promise.all([
    repo.assinaturaDaConta(contaId),
    repo.cobrancasEmAberto(contaId),
    repo.leadsNoMes(contaId),
    repo.buscarConta(contaId),
  ]);
  const acesso = calcularAcesso({
    assinatura, cobrancasAbertas: abertas, leadsNoMes, testeAte: conta?.teste_ate,
  });
  // Cota atingida e chance de upgrade, entao vira alerta, mas um por mes.
  if (acesso.cotaEstourada) {
    await repo.alertarUmaVezNoMes({
      contaId, tipo: 'cota_atingida', gravidade: 'aviso',
      mensagem: `Cota de ${acesso.cotaLeads} leads do mês atingida. O chat saiu do ar na loja.`,
    });
  }
  return acesso;
}

// ---------------------------------------------------- conexao por oauth ---

// Paginas de callback das plataformas. Publicas: quem chega aqui ainda nao
// esta logado no Captapp, e o bilhete que sai daqui so vale com sessao.
// O limite existe porque cada chamada vira requisicao HTTP de saida para a
// loja; sem ele, a callback e um amplificador de graca.
app.use(['/tray', '/nuvemshop'], limitar({ porChave: 60, porIp: 20 }));
registrarRotasOauth(app);

// ------------------------------------------------------------ painel: api ---

/**
 * A base de conhecimento para o agente de WhatsApp.
 *
 * Esta e a unica rota do projeto em que um id na URL decide de quem e o dado,
 * e a excecao e deliberada: aqui nao existe sessao para consultar. Quem
 * chama e um servico nosso, nao um navegador, e a autorizacao e a chave de
 * servico no cabecalho. Por isso ela fica fora de /api, que exige sessao, e
 * por isso a comparacao da chave e em tempo constante.
 *
 * Sem CHAVE_SERVICO no ambiente a rota recusa tudo. O contrario, tratar a
 * falta da chave como "sem exigencia", publicaria a base de conhecimento de
 * todos os clientes para a internet no primeiro deploy sem a variavel.
 */
app.get('/interno/base/:contaId', limitarPor('base-interna', 60, 120), async (req, res) => {
  if (!chaveDeServicoOk(req)) {
    log.aviso('base.interna_negada', { conta_id: req.params.contaId });
    return res.status(401).json({ erro: 'nao autorizado' });
  }

  const conta = await repo.buscarConta(req.params.contaId);
  if (!conta || !conta.modulo_atendimento) return res.status(404).json({ erro: 'nao encontrada' });

  const linha = await atendimento.base(conta.id);
  // A pausa viaja junto: o agente precisa saber que esta parado no mesmo
  // lugar em que le a base, senao continuaria respondendo por horas depois
  // de o lojista ter puxado o freio.
  res.set('Cache-Control', 'no-store').json({
    conta: { id: conta.id, nome: conta.nome },
    base: atendimento.conteudo(linha),
    atualizadoEm: linha.atualizado_em,
    pausado: Boolean(conta.atendimento_pausado),
    recado: conta.atendimento_recado || null,
  });
});

/**
 * O agente conta aqui quantas mensagens mandou.
 *
 * Mesma porta e mesma chave da rota que entrega a base: para o agente e uma
 * integracao so. Aceita lote em "enviadas" porque chamada por mensagem, numa
 * instalacao com dezenas de lojas, vira transito que nao precisa existir.
 *
 * O teto por minuto e alto de proposito: aqui todos os agentes das lojas
 * chegam pelo mesmo endereco, entao apertar isto seria apertar o cliente
 * grande por causa do vizinho.
 */
/**
 * De que loja e este numero.
 *
 * O agente recebe a mensagem sabendo em qual numero ela chegou, e nao de qual
 * conta do Capta. Sem esta rota, a ligacao entre os dois e uma tabela escrita
 * a mao na plataforma do agente, que desencontra no dia em que uma loja troca
 * de numero e ninguem lembra dos dois lugares.
 *
 * Devolve a base junto porque e isso que o agente ia pedir em seguida: duas
 * viagens por mensagem recebida, numa instalacao com dezenas de lojas, e
 * transito que nao precisa existir.
 */
app.get('/interno/numero/:numero', limitarPor('numero-interno', 60, 1200), async (req, res) => {
  if (!chaveDeServicoOk(req)) {
    log.aviso('numero.negado', {});
    return res.status(401).json({ erro: 'nao autorizado' });
  }

  const conta = await repo.contaPorNumeroAtendimento(req.params.numero);
  if (!conta || !conta.modulo_atendimento) return res.status(404).json({ erro: 'nao encontrada' });

  const linha = await atendimento.base(conta.id);
  // A pausa viaja junto: o agente precisa saber que esta parado no mesmo
  // lugar em que le a base, senao continuaria respondendo por horas depois
  // de o lojista ter puxado o freio.
  res.set('Cache-Control', 'no-store').json({
    conta: { id: conta.id, nome: conta.nome },
    base: atendimento.conteudo(linha),
    atualizadoEm: linha.atualizado_em,
    pausado: Boolean(conta.atendimento_pausado),
    recado: conta.atendimento_recado || null,
  });
});

/*
 * A chave de servico das rotas internas.
 *
 * Comparacao em tempo constante e chave vazia valendo recusa: sem a segunda
 * parte, uma instalacao que esquecesse CHAVE_SERVICO aceitaria qualquer
 * Bearer vazio e abriria a base de todas as contas.
 */
function chaveDeServicoOk(req) {
  const esperada = process.env.CHAVE_SERVICO;
  const cabecalho = String(req.headers.authorization || '');
  const oferecida = cabecalho.startsWith('Bearer ') ? cabecalho.slice(7) : '';
  return Boolean(esperada) && Boolean(oferecida) && compararConstante(oferecida, esperada);
}

app.post('/interno/base/:contaId/consumo', limitarPor('consumo-interno', 60, 1200), async (req, res) => {
  if (!chaveDeServicoOk(req)) {
    log.aviso('consumo.negado', { conta_id: req.params.contaId });
    return res.status(401).json({ erro: 'nao autorizado' });
  }

  const conta = await repo.buscarConta(req.params.contaId);
  if (!conta || !conta.modulo_atendimento) return res.status(404).json({ erro: 'nao encontrada' });

  const marca = await atendimento.somarConsumo(conta.id, (req.body || {}).enviadas);
  res.set('Cache-Control', 'no-store').json({
    competencia: marca.competencia, enviadas: marca.enviadas,
  });
});

/*
 * O espelho das conversas do WhatsApp no painel.
 *
 * O agente manda cada fala que entra e cada uma que ele responde. O que
 * volta e o estado do atendimento, e e por ele que o agente sabe se deve
 * continuar respondendo: assumido pelo lojista, ele cala a boca naquela
 * conversa sem precisar de uma segunda chamada para perguntar.
 *
 * O numero do cliente final entra no banco porque e a chave da conversa, e
 * nao entra em log nenhum: ele e dado pessoal de alguem que nem cliente
 * nosso e.
 */
app.post('/interno/atendimentos/:contaId', limitarPor('atendimento-interno', 60, 1800), async (req, res) => {
  if (!chaveDeServicoOk(req)) {
    log.aviso('atendimento_interno.negado', { conta_id: req.params.contaId });
    return res.status(401).json({ erro: 'nao autorizado' });
  }

  const conta = await repo.buscarConta(req.params.contaId);
  if (!conta || !conta.modulo_atendimento) return res.status(404).json({ erro: 'nao encontrada' });

  const corpo = req.body || {};
  const atend = await repo.registrarFala(conta.id, {
    cliente: corpo.cliente,
    nome: corpo.nome,
    direcao: corpo.direcao,
    texto: corpo.texto,
  });
  if (!atend) return res.status(400).json({ erro: 'informe cliente e texto' });

  log.info('atendimento.fala', { conta_id: conta.id, atendimento_id: atend.id });
  res.set('Cache-Control', 'no-store').json({
    id: atend.id,
    estado: atend.estado,
    // O agente le isto e para. Nome explicito para nao depender de ele
    // interpretar o estado certo do nosso lado.
    responder: atend.estado === 'ia' && !conta.atendimento_pausado,
  });
});

/*
 * O que o agente tem para enviar, e a confirmacao de que enviou.
 *
 * Duas rotas e nao uma porque entregar mensagem pode falhar no meio: o
 * agente pega a fila, envia, e so entao confirma. Se ele morrer entre as
 * duas, a mensagem continua na fila e sai na proxima rodada, que e melhor
 * que sumir.
 */
app.get('/interno/saida/:contaId', limitarPor('saida-interna', 60, 1800), async (req, res) => {
  if (!chaveDeServicoOk(req)) return res.status(401).json({ erro: 'nao autorizado' });
  const conta = await repo.buscarConta(req.params.contaId);
  if (!conta || !conta.modulo_atendimento) return res.status(404).json({ erro: 'nao encontrada' });
  const fila = await repo.saidaPendente(conta.id, req.query.limite);
  res.set('Cache-Control', 'no-store').json({ fila });
});

app.post('/interno/saida/:contaId/:id/entregue', limitarPor('saida-interna', 60, 1800), async (req, res) => {
  if (!chaveDeServicoOk(req)) return res.status(401).json({ erro: 'nao autorizado' });
  const conta = await repo.buscarConta(req.params.contaId);
  if (!conta || !conta.modulo_atendimento) return res.status(404).json({ erro: 'nao encontrada' });

  const saiu = await repo.marcarSaidaEntregue(conta.id, req.params.id);
  if (!saiu) return res.status(404).json({ erro: 'nao encontrada' });

  // So agora vira fala da conversa: a tela do lojista passa de "aguardando
  // envio" para a mensagem entregue de verdade.
  const dono = await repo.atendimentoComFalas(conta.id, saiu.atendimento_id);
  await repo.registrarFala(conta.id, {
    cliente: dono.cliente, direcao: 'humano', texto: saiu.texto,
  });
  res.json({ id: saiu.id, entregue: true });
});

app.use(carregarConta);

/** Sem teto, o login e forca bruta livre. Dez por minuto por IP e folgado para gente e apertado para robo. */
function limitarPor(prefixo, janela, teto) {
  return async (req, res, proximo) => {
    const ok = await repo.consumirLimite(`${prefixo}:${ipDoCliente(req) || 'sem-ip'}`, janela, teto);
    if (!ok) {
      log.aviso('limite.estourado', { rota: req.path, por: 'ip' });
      return res.status(429).json({ erro: 'muitas tentativas, espere um pouco' });
    }
    proximo();
  };
}

// Criar conta e raro; varrer e-mails para descobrir quem e cliente, nao. Como
// a resposta distingue e-mail ja cadastrado, o teto e o que impede a
// enumeracao da base virar um script de um minuto. Vinte por hora deixa
// passar o escritorio inteiro atras do mesmo IP de operadora e ainda assim
// torna a varredura inviavel.
const limitarCadastro = limitarPor('cadastro', 3600, 20);

async function limitarEntrada(req, res, proximo) {
  const ok = await repo.consumirLimite(`entrada:${ipDoCliente(req) || 'sem-ip'}`, 60, 10);
  if (!ok) {
    log.aviso('limite.estourado', { rota: req.path, por: 'ip' });
    return res.status(429).json({ erro: 'muitas tentativas, espere um minuto' });
  }
  proximo();
}

/** Versao vigente dos termos, para a tela de entrada montar o aceite. Publica de proposito. */
app.get('/api/termos', (_req, res) => {
  res.set('Cache-Control', 'public, max-age=3600');
  res.json(TERMOS);
});

app.post('/api/cadastro', limitarEntrada, limitarCadastro, async (req, res) => {
  const { nome, email, senha, aceite, whatsapp } = req.body || {};
  if (!nome || !email || !senha) return res.status(400).json({ erro: 'campos obrigatorios' });

  /*
   * O WhatsApp e pedido no cadastro, e nao depois nas configuracoes.
   *
   * E por ele que se fala com quem acabou de assinar, e quem nunca preenche
   * um campo opcional e justamente a conta que some antes da primeira
   * conversa. Dez digitos e o minimo que da para discar: DDD mais oito.
   */
  const fone = repo.soDigitos(whatsapp);
  if (fone.length < 10) return res.status(400).json({ erro: 'informe um WhatsApp com DDD' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) return res.status(400).json({ erro: 'e-mail invalido' });
  if (String(senha).length < 8) return res.status(400).json({ erro: 'senha de no minimo 8 caracteres' });
  // Sem aceite nao se cria conta: o registro de quem aceitou o que, e quando,
  // e o que sustenta a cobranca e a politica de dados depois.
  if (aceite !== true) return res.status(400).json({ erro: 'e preciso aceitar os termos de uso e a politica de privacidade' });

  // Conta de operador nunca nasce pelo cadastro publico.
  //
  // Quem esta em OPERADOR_EMAILS ve o Captapp inteiro e entra na conta de
  // qualquer cliente. O e-mail do operador e publico: esta no rodape da
  // landing e nas paginas juridicas, porque a LGPD exige contato visivel.
  // Sem esta trava, bastava um estranho se cadastrar com esse e-mail antes
  // de nos para receber o painel de administracao junto com a conta.
  //
  // A resposta e a mesma de e-mail ja cadastrado, de proposito: dizer "esse
  // e o e-mail do dono" transformaria o cadastro em confirmacao de alvo.
  if (ehOperador(String(email).trim())) return res.status(409).json({ erro: 'email ja cadastrado' });

  try {
    const conta = await repo.criarConta({
      nome: String(nome).trim().slice(0, 120), email: String(email).trim(), senha: String(senha),
      whatsapp: fone,
      termosVersao: TERMOS.versao, termosRede: mascararIp(ipDoCliente(req)),
    });
    const sessaoId = await repo.criarSessao(conta.id);
    log.info('conta.criada', { conta_id: conta.id });
    res.set('Set-Cookie', montarCookie(sessaoId))
      .json({ conta: { id: conta.id, nome: conta.nome, email: conta.email } });
  } catch (erro) {
    if (erro.code === '23505') return res.status(409).json({ erro: 'email ja cadastrado' });
    throw erro;
  }
});

app.post('/api/login', limitarEntrada, async (req, res) => {
  const { email, senha } = req.body || {};
  const entrada = await entrar(String(email || ''), String(senha || ''));
  if (!entrada) return res.status(401).json({ erro: 'email ou senha invalidos' });
  res.set('Set-Cookie', montarCookie(entrada.sessaoId))
    .json({ conta: { id: entrada.conta.id, nome: entrada.conta.nome, email: entrada.conta.email } });
});

/**
 * Esqueci a senha. A resposta e a mesma exista o e-mail ou nao, para a rota
 * nao servir de lista de clientes. O token so viaja no e-mail.
 */
app.post('/api/senha/esqueci', limitarEntrada, async (req, res) => {
  const email = String(req.body?.email || '').trim();
  if (email) {
    const recuperacao = await repo.criarRecuperacaoSenha(email);
    if (recuperacao) {
      // O envio sai sem await de proposito: esperar o POST ao provedor faria
      // a resposta demorar centenas de milissegundos so quando o e-mail
      // existe, e esse atraso denuncia a base de clientes para quem mede.
      enviarRecuperacaoSenha(recuperacao)
        .then((envio) => log.info('senha.recuperacao_pedida', { conta_id: recuperacao.conta.id, enviado: envio.enviado }))
        .catch((erro) => log.aviso('senha.recuperacao_falhou', { conta_id: recuperacao.conta.id, motivo: erro.message }));
    }
  }
  res.json({ ok: true, mensagem: 'Se o e-mail estiver cadastrado, o link para a senha nova chega em instantes.' });
});

app.post('/api/senha/nova', limitarEntrada, async (req, res) => {
  const { token, senha } = req.body || {};
  if (!token || !senha) return res.status(400).json({ erro: 'token e senha sao obrigatorios' });
  if (String(senha).length < 8) return res.status(400).json({ erro: 'senha de no minimo 8 caracteres' });
  const contaId = await repo.usarRecuperacaoSenha(String(token), String(senha));
  if (!contaId) return res.status(400).json({ erro: 'link invalido ou vencido, peca um novo' });
  log.info('senha.recuperada', { conta_id: contaId });
  res.json({ ok: true });
});

app.post('/api/sair', async (req, res) => {
  if (req.sessaoId) await repo.apagarSessao(req.sessaoId);
  res.set('Set-Cookie', limparCookie()).json({ ok: true });
});

app.use('/api', exigirConta, aplicarRegua);

/**
 * Rastro da personificacao. Uma linha por acao que muda estado ou exporta
 * dado, para a pergunta "quem exportou a base deste cliente" ter resposta.
 */
app.use('/api', (req, _res, proximo) => {
  if (req.operadorId && (req.method !== 'GET' || req.path.endsWith('.csv'))) {
    log.aviso('operador.agiu', {
      operador_id: req.operadorId, conta_id: req.conta.id, metodo: req.method, rota: req.path,
    });
  }
  proximo();
});

app.get('/api/eu', async (req, res) => {
  const assinatura = await repo.assinaturaDaConta(req.conta.id);
  /*
   * O estado da ativacao vem junto do /eu porque e ele que decide a primeira
   * tela. Buscar isso depois, numa segunda chamada, faria o painel abrir no
   * Resumo e so entao pular para o Comecar, com a tela piscando na cara de
   * quem esta entrando pela primeira vez.
   */
  const atendeAi = req.conta.moduloAtendimento
    ? {
      numero: Boolean(req.conta.numeroAtendimento),
      solicitado: Boolean(req.conta.numeroSolicitado),
      base: baseDaParaAtender(await atendimento.base(req.conta.id)),
    }
    : null;

  /*
   * A palavra do operador ganha da deducao. Sem ela, quem assina o Atende
   * Ai e tem loja conectada ve as telas de captacao, que e o certo para quem
   * usa os dois e errado para quem conectou uma loja no teste e meses depois
   * comprou so o atendimento.
   */
  const temCapta = req.conta.moduloCapta === null
    ? !req.conta.moduloAtendimento || (await repo.contarConexoes(req.conta.id)) > 0
    : req.conta.moduloCapta;

  /*
   * Cota e teste falam de lead e do chat do site: sao do Capta.
   *
   * Numa conta que comprou so o atendimento, "seu teste de 7 dias acabou e o
   * chat saiu do ar na loja" anuncia o fim de um produto que ela nao tem, e
   * contradiz na mesma tela a cortesia de sessenta dias que ela acabou de
   * ganhar. Fatura em aberto continua aparecendo para todo mundo: aquilo e
   * dinheiro, e vale para os dois produtos.
   */
  const aviso = avisoDeCobranca(req.acesso)
    || (temCapta ? (avisoDeCota(req.acesso) || avisoDeTeste(req.acesso)) : null);

  res.json({
    conta: { ...req.conta, operador: ehOperador(req.conta.email) },
    assinatura,
    acesso: req.acesso,
    aviso,
    planos: PLANOS,
    // O painel so desenha o assistente quando ele existe de verdade. Botao que
    // responde "nao configurado" e pior que botao nenhum.
    redator: temRedator(),
    /*
     * Modulos ligados nesta conta. O menu se monta a partir disto.
     *
     * "capta" nao e assinatura, e se a parte de captacao faz sentido para
     * esta conta: quem assina so o Atende Ai nao tem loja conectada e nao
     * precisa ver tela de widget e de cupom. Conta antiga, sem o modulo novo,
     * ve tudo como sempre viu.
     */
    /*
     * Ativado quer dizer: numero entregue a nos e base com o minimo. Enquanto
     * nao estiver, o painel abre no Comecar, porque qualquer outra tela seria
     * um numero zerado de um atendimento que ainda nao existe.
     */
    atendeAi: atendeAi && {
      ...atendeAi,
      ativado: (atendeAi.numero || atendeAi.solicitado) && atendeAi.base,
    },
    modulos: {
      atendimento: Boolean(req.conta.moduloAtendimento),
      capta: temCapta,
    },
  });
});

/**
 * O modulo de atendimento no painel.
 *
 * A base e as versoes vem juntas numa chamada so: a tela mostra as duas ao
 * mesmo tempo, e separar em duas rotas so faria a coluna da esquerda e o
 * topo da pagina aparecerem em momentos diferentes.
 */
/** A mensagem como a tela le: mesmo nome de campo que o resto do painel. */
/*
 * A base ja da para o agente responder?
 *
 * A regra mora em atendimento.js porque ela aparece em tres lugares: a lista
 * de prontidao do painel, a decisao de o assistente conduzir a ativacao e o
 * diagnostico do operador. Os tres tem que concordar, senao a tela diz que
 * falta base enquanto o assistente ja trata a conversa como manutencao.
 */
function baseDaParaAtender(linha) {
  return atendimento.faltaNaBase(atendimento.conteudo(linha)).pronta;
}

/*
 * Avisa o operador quando um cliente termina a ativacao.
 *
 * Roda depois de toda gravacao de base. Sem isto, a unica forma de saber que
 * um cliente entrou no ar era abrir o Admin e reparar. Quem ativa fora do
 * horario comercial passava a noite inteira no ar sem ninguem ter olhado.
 *
 * A marca no banco e que faz disto um aviso e nao um lembrete diario.
 */
async function avisarSeAtivou(conta, linha) {
  if (!conta.moduloAtendimento) return;
  if (!(conta.numeroAtendimento || conta.numeroSolicitado)) return;
  if (!baseDaParaAtender(linha)) return;

  const agora = await repo.marcarAtivada(conta.id);
  if (!agora) return;

  log.info('atendeai.ativada', { conta_id: conta.id });
  await avisarOperador({
    contaId: conta.id,
    tipo: 'cliente_ativou',
    mensagem: `${agora.nome} terminou a ativacao do Atende Ai e esta pronta para atender.`,
    dados: {
      numero: agora.numero_atendimento || agora.numero_solicitado,
      confirmado: agora.numero_atendimento ? 'sim' : 'nao, so informado',
    },
  });
}

function mensagemParaTela(m) {
  return {
    id: m.id, papel: m.papel, texto: m.texto,
    proposta: m.proposta, estado: m.estado, criadoEm: m.criado_em,
  };
}

app.get('/api/atendimento', exigirAtendimento, async (req, res) => {
  const [linha, historico, conversa, consumo] = await Promise.all([
    atendimento.base(req.conta.id),
    atendimento.versoes(req.conta.id),
    atendimento.mensagens(req.conta.id),
    atendimento.consumoDoMes(req.conta.id),
  ]);
  res.json({
    base: atendimento.conteudo(linha),
    atualizadoEm: linha.atualizado_em,
    versoes: historico.map((v) => ({
      id: v.id, autor: v.autor_email, origem: v.origem, criadoEm: v.criado_em,
    })),
    campos: atendimento.CAMPOS,
    estruturados: atendimento.ESTRUTURADOS,
    // A tabela de precos vem do codigo e nao escrita na tela: preco que a
    // pagina mostra diferente do que a fatura cobra e problema de consumidor.
    faixas: atendeai.FAIXAS,
    ativacoes: atendeai.ATIVACOES,
    faixaPedida: req.conta.faixaSolicitada || null,
    excedente: atendeai.EXCEDENTE,
    descontoAnual: atendeai.DESCONTO_ANUAL,
    conversa: conversa.map(mensagemParaTela),
    consumo: {
      enviadas: consumo.enviadas,
      atualizadoEm: consumo.atualizado_em,
      ...atendeai.situacao(consumo.enviadas, req.conta.faixaAtendimento),
    },
    // O que ainda falta para o atendimento entrar no ar. A tela mostra isso
    // enquanto faltar algo e some quando estiver tudo de pe: lista de
    // pendencia que nunca zera deixa de ser lida.
    pausa: {
      pausado: req.conta.atendimentoPausado,
      recado: req.conta.atendimentoRecado,
    },
    prontidao: {
      numero: req.conta.numeroAtendimento,
      solicitado: req.conta.numeroSolicitado,
      // O WhatsApp do cadastro adianta o campo do passo 1. Quase sempre e o
      // mesmo numero, e quando nao for ele troca: melhor que digitar de novo
      // o que acabou de digitar na tela anterior.
      sugerido: req.conta.whatsapp || null,
      base: baseDaParaAtender(linha),
      // O que falta, por nome de campo: a tela precisa dizer qual, nao so
      // que falta alguma coisa.
      falta: atendimento.faltaNaBase(atendimento.conteudo(linha)),
      cortesiaAte: req.conta.cortesiaAte,
      atendendo: Boolean(consumo.atualizado_em),
    },
    assistente: temAssistente(),
  });
});

app.put('/api/atendimento', exigirAtendimento, async (req, res) => {
  // De quem e a base nao se discute: vem da sessao. O corpo so diz o que
  // muda, e campo que nao existe some na normalizacao do modulo.
  const linha = await atendimento.salvar(req.conta.id, req.body || {}, {
    autorEmail: req.conta.email,
    operadorId: req.operadorId,
    origem: 'formulario',
  });
  if (!linha) return res.status(404).json({ erro: 'nao encontrada' });
  // Depois de responder nao da: o aviso manda e-mail e pode demorar. Antes
  // da resposta prenderia a tela do lojista por causa de um e-mail nosso.
  res.json({ base: atendimento.conteudo(linha), atualizadoEm: linha.atualizado_em });
  avisarSeAtivou(req.conta, linha).catch((erro) => {
    log.erro('ativacao.aviso_falhou', { conta_id: req.conta.id, motivo: erro.message });
  });
});

/**
 * O chat de comando da base.
 *
 * Nada aqui grava na base. O que a rota faz e guardar o pedido, pedir a
 * leitura ao assistente e guardar a resposta: se for proposta, ela fica
 * pendente esperando o clique em confirmar, que e outra rota.
 *
 * A proposta anterior morre no primeiro passo, antes mesmo da chamada ao
 * modelo. E a regra que o lojista espera sem saber que espera: ele pediu uma
 * coisa, leu a proposta, nao gostou e escreveu outra. Se a primeira
 * continuasse valendo, um clique distraido aplicaria o que ele abandonou.
 */
/**
 * O freio de mao do lojista.
 *
 * Pausar nao apaga nada e nao entra no historico de versoes: e estado de
 * operacao, nao conhecimento. Religar e um clique, e e ele quem decide a
 * hora, sem falar com a gente e sem esperar deploy.
 */
/**
 * O lojista informa o numero dele; nos confirmamos.
 *
 * Ele nao escreve no numero que roteia conversa, e a separacao e de
 * seguranca: bastaria digitar o do vizinho para receber a base e as
 * conversas da outra loja. O que ele faz aqui e dizer qual e o dele, e isso
 * vira a primeira tarefa da nossa ativacao.
 */
app.post('/api/atendimento/numero', exigirAtendimento, async (req, res) => {
  const numero = repo.soDigitos((req.body || {}).numero);
  if (numero.length < 10) {
    return res.status(400).json({ erro: 'informe o WhatsApp com DDD' });
  }
  if (!repo.ehNumeroBrasileiro(numero)) {
    return res.status(400).json({
      erro: 'esse número não parece um WhatsApp brasileiro',
      explicacao: 'Confira: são o DDD e mais 8 ou 9 dígitos. Um dígito a mais passa despercebido e o agente nunca recebe conversa nenhuma.',
    });
  }
  const agora = await repo.pedirNumeroAtendimento(req.conta.id, numero);
  if (!agora) return res.status(404).json({ erro: 'conta nao encontrada' });
  log.info('atendimento.numero_pedido', { conta_id: req.conta.id });
  res.json({ solicitado: agora.numero_solicitado });
});

/*
 * Os atendimentos no painel.
 *
 * Tudo filtrado por req.conta.id, inclusive a abertura de um atendimento
 * pelo id: o id na URL diz qual conversa, nunca de quem ela e.
 */
app.get('/api/atendimentos', exigirAtendimento, async (req, res) => {
  const [lista, contagem] = await Promise.all([
    repo.listarAtendimentos(req.conta.id, { limite: req.query.limite }),
    repo.contarAtendimentos(req.conta.id),
  ]);
  res.json({ atendimentos: lista, contagem });
});

app.get('/api/atendimentos/:id', exigirAtendimento, async (req, res) => {
  const achado = await repo.atendimentoComFalas(req.conta.id, req.params.id);
  if (!achado) return res.status(404).json({ erro: 'nao encontrado' });
  // A fila vem junto: e o que ele escreveu e ainda nao saiu. Sem ela, a
  // mensagem some da tela entre o clique e a entrega.
  const fila = await repo.filaDaConversa(req.conta.id, req.params.id);
  res.json({ ...achado, fila });
});

/*
 * Responder pelo painel.
 *
 * O painel nao fala com o WhatsApp: quem fala e o agente. Entao aqui a
 * mensagem so entra na fila, e ela aparece como aguardando ate o agente
 * confirmar a entrega. Escrever "enviado" antes disso faria o lojista achar
 * que respondeu um cliente que nao recebeu nada.
 *
 * Mandar uma resposta assume a conversa: quem esta escrevendo a mao nao quer
 * a IA respondendo por cima no segundo seguinte.
 */
app.post('/api/atendimentos/:id/mensagem', exigirAtendimento, async (req, res) => {
  const texto = String((req.body || {}).texto || '').trim().slice(0, 4000);
  if (texto.length < 1) return res.status(400).json({ erro: 'escreva a mensagem' });

  const naFila = await repo.enfileirarSaida(req.conta.id, req.params.id, texto);
  if (!naFila) return res.status(404).json({ erro: 'nao encontrado' });
  await repo.definirEstadoAtendimento(req.conta.id, req.params.id, 'humano');

  log.info('atendimento.resposta_enfileirada', {
    conta_id: req.conta.id, atendimento_id: req.params.id,
  });
  res.json({ fila: naFila, estado: 'humano' });
});

/**
 * Assumir e devolver uma conversa.
 *
 * Assumir nao manda mensagem nenhuma: o lojista responde pelo WhatsApp dele,
 * como ja faria. O que muda aqui e que o agente para de responder NAQUELA
 * conversa, e so nela, em vez de o lojista ter que pausar a loja inteira
 * para atender um cliente.
 */
app.post('/api/atendimentos/:id/estado', exigirAtendimento, async (req, res) => {
  const estado = String((req.body || {}).estado || '');
  if (!repo.ehEstadoAtendimento(estado)) return res.status(400).json({ erro: 'estado invalido' });
  const agora = await repo.definirEstadoAtendimento(req.conta.id, req.params.id, estado);
  if (!agora) return res.status(404).json({ erro: 'nao encontrado' });
  log.info('atendimento.estado', { conta_id: req.conta.id, atendimento_id: agora.id, estado });
  res.json(agora);
});

/*
 * O lojista pede para mudar de faixa.
 *
 * Pedir nao troca nada: a faixa que vale continua a mesma ate alguem abrir a
 * assinatura nova no Asaas. Antes disto a tela dizia "fale com a gente", o
 * que na pratica era o lojista com o plano estourando e sem nenhum botao
 * para apertar as onze da noite.
 */
app.post('/api/atendimento/faixa', exigirAtendimento, async (req, res) => {
  const faixa = String((req.body || {}).faixa || '');
  if (!atendeai.ehFaixa(faixa)) return res.status(400).json({ erro: 'faixa invalida' });

  const agora = await repo.pedirFaixa(req.conta.id, faixa);
  if (!agora) return res.status(404).json({ erro: 'conta nao encontrada' });

  log.info('atendeai.faixa_pedida', { conta_id: req.conta.id, faixa });
  res.json({ atual: agora.faixa_atendimento, pedida: agora.faixa_solicitada });

  avisarOperador({
    contaId: req.conta.id,
    tipo: 'faixa_pedida',
    mensagem: `${req.conta.nome} pediu para mudar para a faixa ${atendeai.FAIXAS[faixa].nome}.`,
    dados: { de: agora.faixa_atendimento || 'nenhuma', para: faixa },
  }).catch((erro) => log.erro('faixa.aviso_falhou', { conta_id: req.conta.id, motivo: erro.message }));
});

app.post('/api/atendimento/pausa', exigirAtendimento, async (req, res) => {
  const corpo = req.body || {};
  const agora = await repo.pausarAtendimento(req.conta.id, {
    pausado: Boolean(corpo.pausado),
    recado: corpo.recado === undefined ? null : corpo.recado,
  });
  if (!agora) return res.status(404).json({ erro: 'conta nao encontrada' });
  log.info('atendimento.pausa', { conta_id: req.conta.id, pausado: agora.atendimento_pausado });
  res.json({ pausado: agora.atendimento_pausado, recado: agora.atendimento_recado });
});

app.post('/api/atendimento/chat', exigirAtendimento, async (req, res) => {
  if (!temAssistente()) {
    return res.status(503).json({
      erro: 'o assistente nao esta ligado nesta instalacao',
      explicacao: 'Falta a chave da API no servidor. Edite pelo formulário ao lado.',
    });
  }

  // Teto largo de proposito: ele cola o historico de atendimentos de um dia
  // inteiro para o assistente tirar dali o que vira base. Mil caracteres
  // cortariam a terceira conversa no meio.
  const pedido = String((req.body || {}).texto || '').trim().slice(0, 8000);
  if (pedido.length < 3) return res.status(400).json({ erro: 'escreva o que voce quer mudar' });

  /*
   * O link da loja, quando ele cola um.
   *
   * Isso acontece antes do limite do assistente de proposito: pagina que nao
   * abre e respondida aqui mesmo, sem chamada ao modelo, e nao faz sentido
   * descontar uma das vinte do dia por um link torto. A busca tem limite
   * proprio porque ela sai do nosso servidor para um endereco que quem esta
   * do outro lado escolheu, e isso se mede separado.
   */
  /*
   * A base e lida antes do link porque ela muda o que dizer quando a pagina
   * nao abre. Na ativacao o lojista acabou de ser convidado a mandar o site:
   * responder "me conte o que mudou" ali e mandar ele adivinhar o que fazer
   * numa conversa que mal comecou.
   */
  const linhaBase = await atendimento.base(req.conta.id);
  const atual = atendimento.conteudo(linhaBase);
  const ativacao = !baseDaParaAtender(linhaBase);
  const saidaDoErro = ativacao
    ? ' Me conte por aqui mesmo: nome da loja, o que ela vende, até onde você entrega'
      + ' e o horário de atendimento.'
    : ' Me conte aqui o que mudou e eu monto a alteração.';

  const link = acharLink(pedido);
  let pagina = null;
  let recado = null;
  if (link) {
    const cabePagina = await repo.consumirLimite(`pagina:${req.conta.id}`, 86400, 10);
    if (!cabePagina) {
      recado = 'Já abri dez páginas por aqui hoje.' + saidaDoErro;
    } else {
      // Na ativacao le a loja inteira, e nao so a pagina que ele mandou: a
      // home nao tem politica de troca, ela tem o link para a politica de
      // troca. Depois da ativacao, quando ele cola um link, e quase sempre
      // uma pagina especifica que ele quer que eu leia, entao segue so ela.
      const lida = ativacao
        ? await lerLoja(link, { contaId: req.conta.id })
        : await lerPagina(link, { contaId: req.conta.id });
      if (lida.erro) {
        recado = `Não consegui ler ${link}: ${lida.erro}.` + saidaDoErro;
      } else {
        pagina = lida;
      }
    }
  }

  if (!recado) {
    const cabe = await repo.consumirLimite(`atendente:${req.conta.id}`, 86400, 20);
    if (!cabe) {
      return res.status(429).json({
        erro: 'voce ja usou o assistente vinte vezes hoje',
        explicacao: 'O limite volta amanhã. Até lá dá para editar pelo formulário.',
      });
    }
  }

  await atendimento.descartarPendentes(req.conta.id);
  const minha = await atendimento.registrarMensagem(req.conta.id, {
    papel: 'lojista', texto: pedido, autorEmail: req.conta.email,
  });

  if (recado) {
    const aviso = await atendimento.registrarMensagem(req.conta.id, {
      papel: 'assistente', texto: recado, estado: 'conversa',
    });
    return res.json({ minha: mensagemParaTela(minha), resposta: mensagemParaTela(aviso) });
  }

  let leitura;
  try {
    leitura = await interpretar({
      pedido,
      base: atual,
      conversa: await atendimento.mensagens(req.conta.id, 12),
      contaId: req.conta.id,
      pagina,
      // Base vazia quer dizer que esta conversa e a ativacao, e nao uma
      // manutencao: o assistente conduz as perguntas em vez de esperar um
      // pedido de alteracao que o lojista novo nao sabe que tem que fazer.
      ativacao,
    });
  } catch (erro) {
    log.aviso('assistente.falhou', { conta_id: req.conta.id, motivo: erro.message });
    return res.status(502).json({
      erro: 'nao consegui ler o pedido agora',
      explicacao: 'Tente de novo em um minuto, ou edite pelo formulário.',
    });
  }

  /*
   * Parar acontece na hora; voltar pede confirmacao.
   *
   * A assimetria e de risco, nao de gosto. Quem escreve "pare, eu assumo"
   * esta com um cliente na mao e nao pode esperar um clique. Religar no
   * automatico e o contrario: o agente voltaria a responder por cima de um
   * atendimento humano em andamento, e ninguem veria acontecer.
   */
  if (leitura.tipo === 'acao' && leitura.acao === 'pausar') {
    await repo.pausarAtendimento(req.conta.id, { pausado: true });
    const dita = await atendimento.registrarMensagem(req.conta.id, {
      papel: 'assistente', texto: leitura.texto,
      proposta: { acao: 'pausar', feito: true }, estado: 'conversa',
    });
    log.info('atendimento.pausa', { conta_id: req.conta.id, pausado: true, origem: 'chat' });
    return res.json({
      minha: mensagemParaTela(minha), resposta: mensagemParaTela(dita),
      pausa: { pausado: true, recado: req.conta.atendimentoRecado },
    });
  }

  const resposta = await atendimento.registrarMensagem(req.conta.id, {
    papel: 'assistente',
    texto: leitura.texto,
    proposta: leitura.tipo === 'proposta'
      ? { mudancas: leitura.mudancas, antes: leitura.antes }
      : leitura.tipo === 'acao' ? { acao: leitura.acao } : null,
    estado: leitura.tipo === 'proposta' || leitura.tipo === 'acao' ? 'pendente' : 'conversa',
  });

  res.json({ minha: mensagemParaTela(minha), resposta: mensagemParaTela(resposta) });
});

app.post('/api/atendimento/chat/:id/confirmar', exigirAtendimento, async (req, res) => {
  // Acao nao passa por salvar(): nao e conhecimento, nao cria versao e nao
  // tem "de X para Y" para comparar. Por isso ela resolve aqui, antes.
  const pendente = await atendimento.propostaPendente(req.conta.id);
  if (pendente && pendente.id === req.params.id && pendente.proposta
      && pendente.proposta.acao === 'retomar') {
    const agora = await repo.pausarAtendimento(req.conta.id, { pausado: false });
    await atendimento.marcarConfirmada(req.conta.id, req.params.id);
    log.info('atendimento.pausa', { conta_id: req.conta.id, pausado: false, origem: 'chat' });
    return res.json({ pausa: { pausado: agora.atendimento_pausado, recado: agora.atendimento_recado } });
  }

  const saida = await atendimento.confirmar(req.conta.id, req.params.id, {
    autorEmail: req.conta.email,
    operadorId: req.operadorId,
  });

  if (saida.erro === 'sem_proposta') {
    return res.status(404).json({ erro: 'essa proposta nao esta mais valendo' });
  }
  if (saida.erro === 'proposta_vencida') {
    return res.status(409).json({
      erro: 'essa proposta foi substituida por outra',
      explicacao: 'A conversa seguiu depois dela. Peça de novo o que você quer mudar.',
    });
  }
  if (saida.erro === 'base_mudou') {
    // Alguem salvou pelo formulario entre a proposta e o clique. O "de X para
    // Y" que ele leu na tela ja nao descreve o que aconteceria.
    return res.status(409).json({
      erro: 'a base mudou depois desta proposta',
      explicacao: 'Alguém editou o formulário no meio do caminho. Peça a alteração de novo para eu comparar com o valor de agora.',
    });
  }

  res.json({
    base: atendimento.conteudo(saida.base),
    atualizadoEm: saida.base.atualizado_em,
  });
  // Este e o caminho em que a ativacao termina na pratica: o lojista conversa
  // com o assistente e confirma a proposta.
  avisarSeAtivou(req.conta, saida.base).catch((erro) => {
    log.erro('ativacao.aviso_falhou', { conta_id: req.conta.id, motivo: erro.message });
  });
});

app.post('/api/atendimento/chat/:id/descartar', exigirAtendimento, async (req, res) => {
  const ok = await atendimento.descartar(req.conta.id, req.params.id);
  if (!ok) return res.status(404).json({ erro: 'proposta nao encontrada' });
  res.json({ ok: true });
});

app.post('/api/atendimento/versoes/:id/restaurar', exigirAtendimento, async (req, res) => {
  const linha = await atendimento.restaurar(req.conta.id, req.params.id, {
    autorEmail: req.conta.email,
    operadorId: req.operadorId,
  });
  // Versao de outra conta cai aqui, igual a qualquer outro recurso do painel:
  // saber o id nao significa ser dono.
  if (!linha) return res.status(404).json({ erro: 'versao nao encontrada' });
  res.json({ base: atendimento.conteudo(linha), atualizadoEm: linha.atualizado_em });
});

app.get('/api/conta', async (req, res) => {
  res.json(await repo.buscarConta(req.conta.id));
});

app.put('/api/conta', async (req, res) => {
  const { nome, documento, emailAviso, whatsapp, avisarLead, relatorioSemanal } = req.body || {};
  const campos = {};
  if (nome != null) {
    if (!String(nome).trim()) return res.status(400).json({ erro: 'nome obrigatorio' });
    campos.nome = String(nome).trim().slice(0, 120);
  }
  if (documento != null) campos.documento = String(documento).replace(/\D/g, '').slice(0, 14) || null;
  if (emailAviso != null) {
    const limpo = String(emailAviso).trim().toLowerCase();
    if (limpo && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(limpo)) return res.status(400).json({ erro: 'e-mail de aviso invalido' });
    campos.email_aviso = limpo || null;
  }
  if (whatsapp != null) campos.whatsapp = String(whatsapp).replace(/\D/g, '').slice(0, 15) || null;
  if (avisarLead != null) campos.avisar_lead = Boolean(avisarLead);
  if (relatorioSemanal != null) campos.relatorio_semanal = Boolean(relatorioSemanal);
  const conta = await repo.atualizarConta(req.conta.id, campos);
  log.info('conta.atualizada', { conta_id: req.conta.id, campos: Object.keys(campos) });
  res.json(conta);
});

app.post('/api/conta/senha', async (req, res) => {
  const { atual, nova } = req.body || {};
  if (!atual || !nova) return res.status(400).json({ erro: 'informe a senha atual e a nova' });
  if (String(nova).length < 8) return res.status(400).json({ erro: 'senha nova de no minimo 8 caracteres' });
  const ok = await repo.trocarSenha(req.conta.id, req.sessaoId, { atual: String(atual), nova: String(nova) });
  if (!ok) return res.status(400).json({ erro: 'senha atual nao confere' });
  log.info('senha.trocada', { conta_id: req.conta.id });
  res.json({ ok: true });
});

app.get('/api/conexoes', async (req, res) => {
  const conexoes = await repo.listarConexoes(req.conta.id);
  res.json(await Promise.all(conexoes.map(async (conexao) => ({
    ...conexao,
    lote: adaptador(conexao.plataforma).criaCupomPorApi === false
      ? await repo.saldoDoLote(req.conta.id, conexao.id)
      : null,
  }))));
});

/** O que o painel precisa saber para oferecer o botao de conectar por OAuth. */
app.get('/api/conexoes/oauth', (_req, res) => {
  const cfg = configuracaoOauth();
  res.json({
    tray: cfg.tray,
    nuvemshop: cfg.nuvemshop,
    nuvemshopUrl: cfg.nuvemshop ? adaptador('nuvemshop').urlDeAutorizacao({ appId: cfg.nuvemshopAppId }) : null,
  });
});

/**
 * O que ha para conectar, sem consumir o bilhete. Serve para o painel mostrar
 * qual loja esta pedindo para entrar antes de o lojista confirmar.
 */
app.get('/api/conexoes/oauth/pendente', async (req, res) => {
  const pendente = await repo.espiarConexaoPendente(req.query.bilhete);
  if (!pendente) return res.status(404).json({ erro: 'bilhete invalido, vencido ou ja usado' });
  res.json(pendente);
});

/** Fecha a conexao iniciada na callback de OAuth, agora com a conta dona. */
app.post('/api/conexoes/oauth', async (req, res) => {
  const { bilhete, nomeLoja } = req.body || {};
  if (!bilhete) return res.status(400).json({ erro: 'bilhete obrigatorio' });
  try {
    const resultado = await concluirOauth({ contaId: req.conta.id, bilheteTexto: bilhete, nomeLoja });
    res.status(201).json(resultado);
  } catch (erro) {
    if (/bilhete/.test(erro.message)) return res.status(400).json({ erro: erro.message });
    // O teto do plano vale tambem por aqui: autorizar o aplicativo na
    // plataforma nao compra uma vaga de loja.
    if (erro.codigo === 'teto_de_lojas') return res.status(409).json(respostaTetoDeLojas(erro));
    log.erro('oauth.conclusao_falhou', { conta_id: req.conta.id, motivo: erro.message });
    res.status(502).json({ erro: erro.message });
  }
});

app.post('/api/conexoes', async (req, res) => {
  const { plataforma, nomeLoja, dominio, credenciais } = req.body || {};
  if (!PLATAFORMAS.includes(plataforma)) return res.status(400).json({ erro: 'plataforma invalida' });
  if (!nomeLoja || !credenciais) return res.status(400).json({ erro: 'campos obrigatorios' });

  let conexao;
  try {
    conexao = await repo.criarConexao({
      contaId: req.conta.id, plataforma, nomeLoja, dominio, credenciais,
    });
  } catch (erro) {
    if (erro.codigo !== 'teto_de_lojas') throw erro;
    return res.status(409).json(respostaTetoDeLojas(erro));
  }
  log.info('conexao.criada', {
    conta_id: req.conta.id, conexao_id: conexao.id, plataforma,
  });
  res.status(201).json(conexao);
});

/**
 * Resolve o modo de instalacao. Devolve auto, manual ou bloqueado com o texto
 * pronto, para ninguem da equipe precisar entrar na loja do cliente.
 */
app.post('/api/conexoes/:id/instalacao', async (req, res) => {
  const conexao = await repo.buscarConexao(req.conta.id, req.params.id);
  if (!conexao) return res.status(404).json({ erro: 'nao encontrada' });

  const credenciais = await credenciaisProntas(conexao);
  const urlScript = `${URL_PUBLICA}/widget.js?k=${conexao.chave_publica}`;

  try {
    const resultado = await adaptador(conexao.plataforma).instalarScript(credenciais, urlScript);
    await repo.atualizarConexao(req.conta.id, conexao.id, {
      modo_instalacao: resultado.modo,
      detalhe_status: resultado.motivo || resultado.ressalva || null,
    });
    // O id do script e o que permite tirar o widget da loja no dia 45 da
    // regua. Fica junto da credencial, cifrado, porque e dado da plataforma.
    if (resultado.idScript) {
      await repo.salvarCredenciais(req.conta.id, conexao.id, {
        ...credenciais, id_script: resultado.idScript,
      });
    }
    log.info('instalacao.resolvida', {
      conta_id: req.conta.id, conexao_id: conexao.id,
      plataforma: conexao.plataforma, modo: resultado.modo,
    });
    res.json(resultado);
  } catch (erro) {
    if (erro.inadimplenteNaPlataforma) {
      await repo.atualizarConexao(req.conta.id, conexao.id, {
        status: 'inadimplente_plataforma', detalhe_status: erro.message,
      });
      return res.status(409).json({
        erro: erro.message,
        explicacao: 'A loja esta inadimplente com a propria Nuvemshop. Enquanto isso durar, script e webhook ficam fora do ar por decisao dela, nao nossa.',
      });
    }
    log.erro('instalacao.falhou', {
      conta_id: req.conta.id, conexao_id: conexao.id, motivo: erro.message,
    });
    res.status(502).json({ erro: erro.message });
  }
});

/** Pausar e reativar o chat numa loja, sem tocar na instalacao nem nos leads. */
app.put('/api/conexoes/:id', async (req, res) => {
  const conexao = await repo.buscarConexao(req.conta.id, req.params.id);
  if (!conexao) return res.status(404).json({ erro: 'nao encontrada' });
  const { status, nomeLoja } = req.body || {};
  const campos = {};
  if (status != null) {
    if (!['ativa', 'pausada'].includes(status)) return res.status(400).json({ erro: 'status invalido' });
    campos.status = status;
  }
  if (nomeLoja != null) {
    if (!String(nomeLoja).trim()) return res.status(400).json({ erro: 'nome obrigatorio' });
    campos.nome_loja = String(nomeLoja).trim().slice(0, 120);
  }
  await repo.atualizarConexao(req.conta.id, conexao.id, campos);
  log.info('conexao.atualizada', { conta_id: req.conta.id, conexao_id: conexao.id, campos: Object.keys(campos) });
  res.json(await repo.buscarConexao(req.conta.id, conexao.id));
});

app.post('/api/conexoes/:id/lote', async (req, res) => {
  const conexao = await repo.buscarConexao(req.conta.id, req.params.id);
  if (!conexao) return res.status(404).json({ erro: 'nao encontrada' });

  const codigos = (req.body?.codigos || [])
    .map((c) => String(c).trim().toUpperCase())
    .filter(Boolean)
    .slice(0, 5000);
  const inseridos = await repo.adicionarAoLote(req.conta.id, conexao.id, codigos);
  res.json({ inseridos, saldo: await repo.saldoDoLote(req.conta.id, conexao.id) });
});

app.get('/api/modelos', (_req, res) => {
  res.set('Cache-Control', 'private, max-age=3600');
  res.json(MODELOS);
});

app.get('/api/conexoes/:id/fluxo', async (req, res) => {
  const conexao = await repo.buscarConexao(req.conta.id, req.params.id);
  if (!conexao) return res.status(404).json({ erro: 'nao encontrada' });
  res.json(await repo.fluxoDaConexao(req.conta.id, conexao.id));
});

/**
 * Monta o fluxo a partir da descricao da loja.
 *
 * O lojista fala ou escreve o que vende, e o quadro volta preenchido para ele
 * corrigir. Nao publica nada: a sugestao fica no construtor ate ele mandar
 * publicar, igual a um modelo escolhido na lista.
 *
 * Teto de vinte por dia por conta. A chamada custa dinheiro nosso a cada
 * clique, e sem teto um botao em tela vira conta aberta.
 */
app.post('/api/conexoes/:id/fluxo/sugerir', async (req, res) => {
  const conexao = await repo.buscarConexao(req.conta.id, req.params.id);
  if (!conexao) return res.status(404).json({ erro: 'nao encontrada' });
  if (!temRedator()) {
    return res.status(503).json({
      erro: 'o assistente nao esta ligado nesta instalacao',
      explicacao: 'Falta a chave da API no servidor. Monte o chat a mao ou use um modelo.',
    });
  }

  const descricao = String((req.body || {}).descricao || '').trim().slice(0, 1500);
  if (descricao.length < 12) {
    return res.status(400).json({
      erro: 'conte um pouco mais sobre a loja',
      explicacao: 'Uma frase ja basta: o que voce vende, para quem, e qual a faixa de preco.',
    });
  }

  const cabe = await repo.consumirLimite(`redator:${req.conta.id}`, 86400, 20);
  if (!cabe) {
    return res.status(429).json({
      erro: 'voce ja montou o chat vinte vezes hoje',
      explicacao: 'O limite volta amanha. Ate la da para editar o quadro a mao.',
    });
  }

  try {
    const fluxo = await sugerirFluxo({
      loja: conexao.nome_loja, descricao, contaId: req.conta.id,
    });
    res.json(fluxo);
  } catch (erro) {
    log.aviso('redator.falhou', { conta_id: req.conta.id, motivo: erro.message });
    res.status(502).json({
      erro: 'nao consegui montar agora',
      explicacao: 'Tente de novo em um minuto, ou escolha um modelo pronto.',
    });
  }
});

app.put('/api/conexoes/:id/fluxo', async (req, res) => {
  const conexao = await repo.buscarConexao(req.conta.id, req.params.id);
  if (!conexao) return res.status(404).json({ erro: 'nao encontrada' });

  const {
    convite, consentimento, desconto, perguntas, recompensa = 'cupom', modo = 'chat', abrirApos = 0, cor = null,
    botaoFormato = 'retangular', botaoPosicao = 'direita-inferior',
  } = req.body || {};
  if (cor && !/^#[0-9a-f]{6}$/i.test(String(cor))) return res.status(400).json({ erro: 'cor invalida' });
  if (!consentimento) return res.status(400).json({ erro: 'a linha de consentimento e obrigatoria' });
  if (!RECOMPENSAS.has(recompensa)) return res.status(400).json({ erro: 'beneficio invalido' });
  if (!['painel', 'chat'].includes(modo)) return res.status(400).json({ erro: 'formato invalido' });
  if (!FORMATOS_BOTAO.has(botaoFormato)) return res.status(400).json({ erro: 'formato de botao invalido' });
  if (!POSICOES_BOTAO.has(botaoPosicao)) return res.status(400).json({ erro: 'posicao de botao invalida' });
  const segundos = Math.min(Math.max(Number(abrirApos) || 0, 0), 120);
  if ((perguntas || []).length > TETO_PERGUNTAS) {
    return res.status(400).json({
      erro: `maximo de ${TETO_PERGUNTAS} perguntas antes da de contato`,
      explicacao: 'A de contato vem sempre junto e nao conta neste teto.',
    });
  }
  const limpas = (perguntas || [])
    .map((p) => ({
      texto: String(p.texto || '').trim().slice(0, 160),
      opcoes: (Array.isArray(p.opcoes) ? p.opcoes : [])
        .map((o) => String(o).trim().slice(0, 60)).filter(Boolean).slice(0, 8),
    }))
    .filter((p) => p.texto);
  const pct = Math.min(Math.max(Number(desconto) || 10, 1), 90);
  const id = await repo.salvarFluxo(req.conta.id, conexao.id, {
    convite: String(convite || 'Ganhe cupom').trim().slice(0, 60),
    consentimento: String(consentimento).trim().slice(0, 300),
    desconto: pct,
    perguntas: limpas,
    recompensa,
    modo,
    abrirApos: segundos,
    cor: cor || null,
    botaoFormato,
    botaoPosicao,
  });
  res.json({ id, perguntas: limpas.length });
});

const SITUACOES = new Set(['a_contatar', 'contatados']);

/**
 * Quantas perguntas o lojista pode fazer antes da de contato.
 *
 * Eram tres. O numero existe porque cada pergunta a mais derruba quantos
 * chegam ao fim do chat, e o lojista que monta um formulario de dez campos
 * cancela culpando a ferramenta. Mas teto rigido tambem perde venda: loja de
 * ticket alto qualifica mais, e quem pediu mais pergunta tinha motivo. Entao
 * seis, com o painel avisando a partir da quarta.
 *
 * O repositorio repete o numero porque e a ultima barreira antes do banco.
 */
const { TETO_PERGUNTAS } = repo;
const RECOMPENSAS = new Set(['cupom', 'frete_gratis', 'diagnostico', 'especialista', 'consultoria']);

/**
 * Teto de lojas atingido. 409 e nao 400: o pedido esta correto, o que nao
 * cabe e mais uma loja no plano atual. A explicacao diz o caminho, porque
 * "limite atingido" sozinho manda o lojista abrir chamado.
 */
function respostaTetoDeLojas(erro) {
  const maior = Object.entries(PLANOS)
    .filter(([, p]) => p.lojas > erro.teto)
    .sort((a, b) => a[1].lojas - b[1].lojas)[0];
  return {
    erro: `Seu plano permite ${erro.teto} loja${erro.teto > 1 ? 's' : ''} e você já tem ${erro.conectadas}.`,
    explicacao: maior
      ? `O plano ${maior[1].nome} permite ${maior[1].lojas}. Troque em Financeiro, ou remova uma loja conectada.`
      : 'Para mais lojas que isso, fale com a gente: passa a ser contrato, não plano de prateleira.',
  };
}

// Os mesmos valores do check no banco. Validar aqui tambem faz a resposta
// ser 400 com explicacao, e nao 500 de violacao de restricao.
const FORMATOS_BOTAO = new Set(['retangular', 'redondo']);
const POSICOES_BOTAO = new Set([
  'direita-inferior', 'direita-central', 'direita-superior',
  'esquerda-inferior', 'esquerda-central', 'esquerda-superior',
]);

/**
 * Planilha dos leads. Ponto e virgula e BOM porque o Excel em portugues abre
 * CSV com virgula numa coluna so e mostra acento quebrado sem o BOM. Quem
 * exporta e o lojista, para o proprio CRM ou para o vendedor dele.
 */
function celulaCsv(valor) {
  const texto = valor == null ? '' : String(valor);
  // Celula que comeca com = + - @ vira formula no Excel e executa ao abrir.
  // O nome do lead e digitado por visitante anonimo, entao pode vir assim.
  const segura = /^[=+\-@\t\r]/.test(texto) ? `'${texto}` : texto;
  return `"${segura.replace(/"/g, '""')}"`;
}

app.get('/api/leads.csv', async (req, res) => {
  const leads = await repo.listarLeads(req.conta.id, {
    limite: 5000, situacao: SITUACOES.has(req.query.situacao) ? req.query.situacao : null,
  });
  const cabecalho = ['Nome', 'WhatsApp', 'E-mail', 'Loja', 'Cupom', 'Cupom criado',
    'Respostas', 'Contatado em', 'Faturado', 'Entrou em'];
  const linhas = leads.map((l) => [
    l.nome, l.telefone, l.email, l.nome_loja, l.cupom,
    l.cupom_status === 'criado' ? 'sim' : 'nao',
    (l.respostas || []).map((r) => `${r.pergunta} ${r.resposta}`).join(' | '),
    l.contatado_em ? new Date(l.contatado_em).toLocaleString('pt-BR') : '',
    Number(l.faturado || 0).toFixed(2).replace('.', ','),
    new Date(l.criado_em).toLocaleString('pt-BR'),
  ].map(celulaCsv).join(';'));

  log.info('leads.exportados', { conta_id: req.conta.id, quantidade: leads.length });
  res.set('Content-Type', 'text/csv; charset=utf-8');
  res.set('Content-Disposition', `attachment; filename="leads-${new Date().toISOString().slice(0, 10)}.csv"`);
  res.send('\ufeff' + [cabecalho.map(celulaCsv).join(';'), ...linhas].join('\r\n'));
});

app.get('/api/leads', async (req, res) => {
  const [leads, contagem] = await Promise.all([
    repo.listarLeads(req.conta.id, {
      limite: Math.min(Number(req.query.limite) || 100, 200),
      deslocamento: Number(req.query.deslocamento) || 0,
      conexaoId: req.query.conexao || null,
      situacao: SITUACOES.has(req.query.situacao) ? req.query.situacao : null,
    }),
    repo.contagemDeLeads(req.conta.id),
  ]);
  res.json({ leads, contagem });
});

/**
 * Marca o lead como contatado. E a unica escrita do painel que o lojista faz
 * varias vezes por dia, entao ela precisa ser um clique e nada mais: exigir
 * classificacao de venda aqui faz ele nao marcar, e a fila volta a mentir.
 */
app.post('/api/leads/:id/contato', async (req, res) => {
  const { contatado = true, resultado = null } = req.body || {};
  if (resultado && !['contatado', 'vendeu', 'perdeu'].includes(resultado)) {
    return res.status(400).json({ erro: 'resultado invalido' });
  }
  const lead = await repo.marcarContato(req.conta.id, req.params.id, {
    contatado: Boolean(contatado), resultado,
  });
  if (!lead) return res.status(404).json({ erro: 'nao encontrado' });
  log.info('lead.contato', {
    conta_id: req.conta.id, lead_id: lead.id, contatado: Boolean(contatado),
  });
  res.json(lead);
});

app.get('/api/leads/:id', async (req, res) => {
  const perfil = await perfilDoLead(req.conta.id, req.params.id);
  if (!perfil) return res.status(404).json({ erro: 'nao encontrado' });
  res.json(perfil);
});

app.delete('/api/leads/:id', async (req, res) => {
  const apagado = await esquecerLead(req.conta.id, req.params.id);
  if (!apagado) return res.status(404).json({ erro: 'nao encontrado' });
  res.json({ ok: true });
});

/**
 * O Financeiro e da ferramenta, nao da loja: plano, mensalidade, cota de
 * leads e as cobrancas do Captapp. Faturamento atribuido ao chat fica na fila
 * e no perfil do lead, nao aqui.
 */
app.get('/api/financeiro', async (req, res) => {
  const [assinatura, cobrancas, usados, implantacaoPaga, lojasConectadas] = await Promise.all([
    repo.assinaturaDaConta(req.conta.id),
    repo.cobrancasDaConta(req.conta.id),
    repo.leadsNoMes(req.conta.id),
    repo.jaPagouImplantacao(req.conta.id),
    repo.contarConexoes(req.conta.id),
  ]);
  const precos = {};
  for (const id of Object.keys(PLANOS)) {
    precos[id] = { mensal: precoDoPlano(id, 'mensal'), anual: precoDoPlano(id, 'anual') };
  }
  res.json({
    assinatura,
    planos: PLANOS,
    precos,
    descontoAnual: DESCONTO_ANUAL,
    implantacao: {
      valor: IMPLANTACAO,
      cobrada: implantacaoPaga,
      // As duas formas ja calculadas, para a tela nunca fazer conta de preco.
      avista: precoDaImplantacao('avista'),
      parcelado: precoDaImplantacao('parcelado'),
      parcelasMax: PARCELAS_IMPLANTACAO,
      // O servidor manda a conta pronta, inclusive a ultima parcela: preco que
      // a tela calcula e preco que pode divergir da fatura.
      parcelado: precoDaImplantacao('parcelado'),
      descontoAvista: DESCONTO_AVISTA,
    },
    uso: { leadsMes: usados, cota: req.acesso.cotaLeads, lojas: lojasConectadas, cotaLojas: req.acesso.cotaLojas },
    cobrancas,
    acesso: req.acesso,
    cobrancaAutomatica: asaas.configurado(),
  });
});

/**
 * Escolha ou troca de plano. Com o Asaas configurado, cria o cliente, a
 * assinatura e a cobranca de implantacao na primeira vez; o webhook faz o
 * resto. Sem o Asaas, a assinatura entra como manual e a cobranca acontece
 * fora, entao nao ha cobranca em aberto e a regua nao corta ninguem por
 * fatura que nunca existiu.
 */
app.post('/api/assinatura', async (req, res) => {
  const { plano, ciclo = 'mensal', documento, implantacao = 'avista' } = req.body || {};
  if (!PLANOS[plano]) return res.status(400).json({ erro: 'plano invalido' });
  if (!['mensal', 'anual'].includes(ciclo)) return res.status(400).json({ erro: 'ciclo invalido' });
  if (!FORMAS_IMPLANTACAO.includes(implantacao)) {
    return res.status(400).json({ erro: 'forma de pagamento da implantacao invalida' });
  }

  const atual = await repo.assinaturaDaConta(req.conta.id);
  if (atual && atual.plano === plano && atual.ciclo === ciclo) {
    return res.json({ assinatura: atual, mudou: false });
  }

  /*
   * Descer de plano com mais lojas do que o novo comporta fica barrado aqui.
   *
   * Deixar passar criaria uma conta acima do proprio teto em silencio: as
   * lojas continuariam no ar, cobrando um plano que nao as cobre, e a unica
   * pista apareceria muito depois, ao tentar conectar mais uma. Melhor dizer
   * agora quantas precisam sair.
   */
  const lojas = await repo.contarConexoes(req.conta.id);
  const tetoNovo = PLANOS[plano].lojas;
  if (lojas > tetoNovo) {
    return res.status(409).json({
      erro: `O plano ${PLANOS[plano].nome} permite ${tetoNovo} loja${tetoNovo > 1 ? 's' : ''} e você tem ${lojas} conectadas.`,
      explicacao: `Remova ${lojas - tetoNovo} loja(s) em Integrações antes de mudar para este plano. Nenhum lead é apagado ao remover uma loja.`,
    });
  }

  if (!asaas.configurado()) {
    const assinatura = await repo.trocarAssinatura({
      contaId: req.conta.id, plano, ciclo, origem: 'manual',
    });
    log.info('assinatura.manual', { conta_id: req.conta.id, plano, ciclo });
    return res.json({ assinatura, mudou: true, cobrancaAutomatica: false });
  }

  try {
    const conta = await repo.buscarConta(req.conta.id);
    let clienteExterno = conta.cliente_externo;
    if (!clienteExterno) {
      const doc = String(documento || conta.documento || '').replace(/\D/g, '');
      if (!doc) return res.status(400).json({ erro: 'informe o CPF ou CNPJ para a cobranca' });
      const cliente = await asaas.criarCliente({ nome: conta.nome, email: conta.email, cpfCnpj: doc });
      clienteExterno = cliente.id;
      await repo.salvarClienteExterno(req.conta.id, { clienteExterno, documento: doc });
    }

    if (atual?.id_externo && atual.origem === 'asaas') {
      await asaas.cancelarAssinatura(atual.id_externo);
    }
    const criada = await asaas.criarAssinatura({ clienteExterno, plano, ciclo });
    const assinatura = await repo.trocarAssinatura({
      contaId: req.conta.id, plano, ciclo, origem: 'asaas', idExterno: criada.id,
    });

    if (!(await repo.jaPagouImplantacao(req.conta.id))) {
      const venceEm = new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString().slice(0, 10);
      const preco = precoDaImplantacao(implantacao);
      const cobranca = await asaas.cobrarImplantacao({ clienteExterno, venceEm, forma: implantacao });
      // O valor gravado e o total da forma escolhida, nao os 990 de tabela: e
      // ele que a regua compara com o que entrou, e quem pagou a vista pagou
      // 891 e esta quite.
      await repo.registrarCobranca({
        contaId: req.conta.id, tipo: 'implantacao', valor: preco.total,
        origem: 'asaas', idExterno: cobranca.id, venceEm,
      });
    }

    log.info('assinatura.criada', { conta_id: req.conta.id, plano, ciclo, origem: 'asaas' });
    res.json({ assinatura, mudou: true, cobrancaAutomatica: true });
  } catch (erro) {
    log.erro('assinatura.falhou', { conta_id: req.conta.id, motivo: erro.message });
    await repo.alertar({
      contaId: req.conta.id, tipo: 'assinatura_falhou', gravidade: 'erro',
      mensagem: `Nao foi possivel criar a assinatura no Asaas: ${erro.message}`,
    });
    res.status(502).json({ erro: 'a cobranca nao respondeu, tente de novo em instantes' });
  }
});

/** Quantos leads entraram hoje, em quais lojas, e quantos cupons falharam. */
app.get('/api/hoje', async (req, res) => {
  const { consultar } = await import('./db.js');
  const { rows } = await consultar(
    `select cx.nome_loja, cx.plataforma,
            count(l.id) as leads,
            count(*) filter (where cp.status = 'criado') as cupons_ok,
            count(*) filter (where cp.status = 'falhou') as cupons_falhos
       from conexoes cx
       left join leads l on l.conexao_id = cx.id and l.criado_em >= current_date
       left join cupons cp on cp.lead_id = l.id
      where cx.conta_id = $1
      group by cx.id, cx.nome_loja, cx.plataforma
      order by leads desc`,
    [req.conta.id],
  );
  res.json({ dia: new Date().toISOString().slice(0, 10), lojas: rows });
});

app.get('/api/alertas', async (req, res) => {
  const { consultar } = await import('./db.js');
  const { rows } = await consultar(
    `select id, tipo, gravidade, mensagem, criado_em from alertas
      where conta_id = $1 and resolvido = false
      order by criado_em desc limit 50`,
    [req.conta.id],
  );
  res.json(rows);
});

// -------------------------------------------------------------- operador ---

/*
 * Ligar a cobranca do Atende Ai de uma conta.
 *
 * So o operador: o Atende Ai e vendido por nos, com ativacao feita por nos, e
 * o lojista nao escolhe faixa sozinho numa tela. O que esta rota faz e criar
 * o cliente no Asaas se ainda nao existir, abrir a assinatura da faixa e,
 * na primeira vez, lancar a cobranca da ativacao.
 *
 * Trocar de faixa cancela a assinatura anterior antes de abrir a nova, senao
 * a conta ficaria com duas correndo e pagaria as duas.
 */
app.post('/api/admin/contas/:id/cobranca', exigirOperador, async (req, res) => {
  const { faixa, ciclo = 'mensal', ativacao = 'simples', documento } = req.body || {};
  if (!atendeai.ehFaixa(faixa)) return res.status(400).json({ erro: 'faixa invalida' });
  if (!['mensal', 'anual'].includes(ciclo)) return res.status(400).json({ erro: 'ciclo invalido' });
  if (!['simples', 'acompanhada', 'nenhuma'].includes(ativacao)) {
    return res.status(400).json({ erro: 'ativacao invalida' });
  }
  if (!asaas.configurado()) {
    return res.status(503).json({
      erro: 'a cobranca automatica nao esta ligada',
      explicacao: 'Falta a ASAAS_API_KEY no servidor.',
    });
  }

  const conta = await repo.buscarConta(req.params.id);
  if (!conta) return res.status(404).json({ erro: 'nao encontrada' });
  if (!conta.modulo_atendimento) {
    return res.status(409).json({
      erro: 'esta conta esta sem o Atende Ai',
      explicacao: 'Ligue o módulo antes de abrir a cobrança.',
    });
  }

  try {
    let clienteExterno = conta.cliente_externo;
    if (!clienteExterno) {
      const doc = String(documento || conta.documento || '').replace(/\D/g, '');
      if (!doc) return res.status(400).json({ erro: 'informe o CPF ou CNPJ para a cobranca' });
      const cliente = await asaas.criarCliente({ nome: conta.nome, email: conta.email, cpfCnpj: doc });
      clienteExterno = cliente.id;
      await repo.salvarClienteExterno(conta.id, { clienteExterno, documento: doc });
    }

    if (conta.assinatura_atendimento) {
      await asaas.cancelarAssinatura(conta.assinatura_atendimento);
    }
    const criada = await asaas.criarAssinaturaAtendeAi({ clienteExterno, faixa, ciclo });
    const salva = await repo.definirCobrancaAtendimento(conta.id, {
      faixa, ciclo, assinaturaExterna: criada.id,
    });

    let cobrancaAtivacao = null;
    if (ativacao !== 'nenhuma' && !(await repo.jaCobrouAtivacao(conta.id))) {
      const venceEm = new Date(Date.now() + 3 * 24 * 3600 * 1000).toISOString().slice(0, 10);
      const preco = atendeai.precoDaAtivacao(ativacao);
      const cobranca = await asaas.cobrarAtivacao({ clienteExterno, venceEm, tipo: ativacao });
      await repo.registrarCobranca({
        contaId: conta.id, tipo: 'ativacao', valor: preco.valor,
        origem: 'asaas', idExterno: cobranca.id, venceEm,
      });
      cobrancaAtivacao = { valor: preco.valor, venceEm };
    }

    log.info('atendeai.cobranca_ligada', { conta_id: conta.id, faixa, ciclo });
    res.json({
      faixa: salva.faixa_atendimento,
      ciclo: salva.ciclo_atendimento,
      assinatura: salva.assinatura_atendimento,
      ativacao: cobrancaAtivacao,
    });
  } catch (erro) {
    log.erro('atendeai.cobranca_falhou', { conta_id: conta.id, motivo: erro.message });
    res.status(502).json({
      erro: 'o Asaas recusou a cobranca',
      explicacao: 'Confira os dados da conta no Asaas e tente de novo.',
    });
  }
});

/*
 * Liberar o Atende Ai como cortesia ate uma data.
 *
 * Nada e cortado quando vence: o agente continua respondendo. A data existe
 * para lembrar os dois lados de que a cobranca comeca, e para o operador ser
 * avisado, senao cortesia de sessenta dias vira cortesia para sempre por
 * esquecimento de quem vendeu.
 */
app.post('/api/admin/contas/:id/cortesia', exigirOperador, async (req, res) => {
  const dias = Math.trunc(Number((req.body || {}).dias));
  if (!Number.isFinite(dias) || dias < 0 || dias > 365) {
    return res.status(400).json({ erro: 'dias entre 0 e 365' });
  }
  const conta = await repo.buscarConta(req.params.id);
  if (!conta) return res.status(404).json({ erro: 'nao encontrada' });

  const agora = await repo.definirCortesiaAtendimento(conta.id, dias);
  log.info('atendeai.cortesia', { conta_id: conta.id, dias });
  res.json({ cortesiaAte: agora.atendimento_cortesia_ate });
});

/*
 * Ligar ou desligar o Capta de uma conta.
 *
 * Existe porque a deducao erra na venda mais comum: a loja conectou uma loja
 * no teste e meses depois comprou so o Atende Ai. O painel dela anunciava um
 * produto que ela nao comprou, com uma tabela de preco ao lado da que vale.
 *
 * "auto" devolve para a deducao, e nao e o mesmo que desligar: desligar e
 * decisao, auto e ausencia de decisao.
 */
app.post('/api/admin/contas/:id/capta', exigirOperador, async (req, res) => {
  const pedido = (req.body || {}).capta;
  if (!['sim', 'nao', 'auto'].includes(String(pedido))) {
    return res.status(400).json({ erro: 'use sim, nao ou auto' });
  }
  const conta = await repo.buscarConta(req.params.id);
  if (!conta) return res.status(404).json({ erro: 'nao encontrada' });

  const valor = pedido === 'auto' ? null : pedido === 'sim';
  const agora = await repo.definirModuloCapta(conta.id, valor);
  log.info('capta.modulo', { conta_id: conta.id, capta: pedido });
  res.json({ capta: agora.modulo_capta });
});

/*
 * Conectar o WhatsApp de uma conta.
 *
 * So o operador: o que entra aqui e o token que fala em nome da loja na Meta,
 * e isso nao e coisa que o lojista tenha nem deva colar. A ativacao e nossa.
 *
 * O token nunca volta no json, nem inteiro nem em pedaco. A resposta diz
 * apenas se existe um guardado.
 */
app.post('/api/admin/contas/:id/whatsapp', exigirOperador, async (req, res) => {
  const { phoneId, token, numero } = req.body || {};
  if (!String(phoneId || '').trim()) return res.status(400).json({ erro: 'informe o phone number id' });

  const conta = await repo.buscarConta(req.params.id);
  if (!conta) return res.status(404).json({ erro: 'nao encontrada' });

  try {
    const salvo = await repo.definirWhatsapp(conta.id, { phoneId, token });
    // O numero que roteia a conversa no painel e o mesmo que atende na Meta:
    // deixar os dois diferentes e a conta aparecer conectada numa tela e
    // desconectada na outra.
    if (numero) await repo.definirNumeroAtendimento(conta.id, numero);
    log.info('whatsapp.conectado', { conta_id: conta.id, tem_token: salvo.tem_token });
    res.json({ phoneId: salvo.whatsapp_phone_id, temToken: salvo.tem_token });
  } catch (erro) {
    if (erro.code === '23505') {
      return res.status(409).json({
        erro: 'esse numero ja esta em outra conta',
        explicacao: 'Cada número do WhatsApp atende uma conta só.',
      });
    }
    throw erro;
  }
});

/*
 * O diagnostico de um numero.
 *
 * Responde a pergunta que aparece toda vez que uma ativacao nao funciona:
 * "mandei mensagem de teste e nao aconteceu nada". Ela tem quatro respostas
 * possiveis e so dava para descobrir qual olhando o banco na mao. Aqui o
 * operador digita o numero e ve exatamente o que o agente veria.
 *
 * So operador, e sem segredo nenhum no corpo: diz se a chave de servico
 * existe, nunca qual e.
 */
app.get('/api/admin/diagnostico', exigirOperador, async (req, res) => {
  const numero = repo.numeroCanonico(req.query.numero || '');
  if (!numero) return res.status(400).json({ erro: 'informe o numero' });

  const conta = await repo.contaPorNumeroAtendimento(numero);
  if (!conta) {
    // O numero pode estar so informado pelo lojista, esperando confirmacao:
    // e de longe o motivo mais comum, e dizer "nao achei" esconderia isso.
    const pedido = await repo.contaComNumeroSolicitado(numero);
    return res.json({
      numero,
      achou: false,
      solicitado: pedido ? { id: pedido.id, nome: pedido.nome } : null,
      chaveServico: Boolean(process.env.CHAVE_SERVICO),
      diagnostico: pedido
        ? `O número está informado pela conta ${pedido.nome}, mas ainda não foi confirmado. Confirme na lista de contas: enquanto isso, o agente recebe 404 e não responde ninguém.`
        : 'Nenhuma conta tem este número. Confirme o número na lista de contas.',
    });
  }

  const linha = await atendimento.base(conta.id);
  const base = atendimento.conteudo(linha);
  const falta = atendimento.faltaNaBase(base);
  const camposCheios = Object.values(base)
    .filter((v) => (Array.isArray(v) ? v.length : v !== '' && v !== null)).length;
  const sinal = await repo.ultimoSinalDoAgente(conta.id);
  const pronta = baseDaParaAtender(linha);

  const problemas = [];
  if (!conta.modulo_atendimento) problemas.push('O módulo Atende Aí está desligado nesta conta.');
  if (!pronta) {
    const nomes = falta.obrigatorios.map((n) => atendimento.CAMPOS[n].rotulo).join(' e ');
    problemas.push(`A base está incompleta: ${nomes ? `falta ${nomes}` : 'faltam informações operacionais'}`
      + `${falta.operacionaisQueFaltam ? `, e ainda ${falta.operacionaisQueFaltam} de horário, entrega, troca, pagamento ou link` : ''}.`);
  }
  if (conta.atendimento_pausado) problemas.push('O atendimento está pausado pelo lojista.');
  const temWhats = Boolean(conta.whatsapp_phone_id && conta.whatsapp_token);
  if (!temWhats) {
    problemas.push('O WhatsApp desta conta não está conectado: falta o phone number id ou o token da Meta.');
  }
  if (temWhats && !sinal.ultima_fala && !sinal.ultimo_consumo) {
    problemas.push('Nenhuma mensagem chegou ainda. Confira se o webhook da Meta aponta para /webhook/whatsapp e se o número está inscrito no app.');
  }

  res.json({
    numero,
    achou: true,
    conta: { id: conta.id, nome: conta.nome },
    modulo: Boolean(conta.modulo_atendimento),
    pausado: Boolean(conta.atendimento_pausado),
    camposCheios,
    basePronta: pronta,
    falta,
    whatsapp: temWhats,
    webhook: Boolean(process.env.META_APP_SECRET),
    conversas: sinal.conversas,
    ultimaFala: sinal.ultima_fala,
    ultimoConsumo: sinal.ultimo_consumo,
    chaveServico: Boolean(process.env.CHAVE_SERVICO),
    diagnostico: problemas.length ? problemas.join(' ') : 'Tudo certo deste lado: o agente recebe a base e pode responder.',
  });
});

app.get('/api/admin/resumo', exigirOperador, async (_req, res) => {
  const resumo = await repo.resumoGeral();
  // Receita mensal recorrente: mensal conta o preco, anual conta um doze avos.
  const mrr = resumo.assinantes.reduce((soma, a) => {
    const preco = precoDoPlano(a.plano, a.ciclo);
    return soma + (a.ciclo === 'anual' ? preco / 12 : preco) * a.n;
  }, 0);
  /*
   * A recorrencia do Atende Ai vai separada, e nao somada no MRR.
   *
   * Nenhuma conta do Atende Ai e cobrada pelo Asaas ainda: somar as duas
   * daria um numero que parece faturado e nao esta. Separado, da para ver o
   * que ja entra e o que ainda falta ligar na cobranca.
   */
  const mrrAtendimento = resumo.atendimento.reduce(
    (soma, f) => soma + ((atendeai.precoDaFaixa(f.faixa) || {}).mensal || 0) * f.n, 0,
  );
  res.json({
    ...resumo,
    mrr: Math.round(mrr * 100) / 100,
    mrrAtendimento: Math.round(mrrAtendimento * 100) / 100,
    planos: PLANOS,
    faixas: atendeai.FAIXAS,
    ativacoes: atendeai.ATIVACOES,
  });
});

/**
 * Confere, no ar, de onde o servidor acha que veio a requisicao.
 *
 * PROXY_SALTOS errado ou CONFIAR_CLOUDFLARE ligado sem o Cloudflare na
 * frente nao quebram nada visivel: o servidor sobe, o painel abre, e o
 * unico efeito e que todo limite por IP passa a contar baldes separados,
 * inclusive o de forca bruta de senha. E um defeito que so aparece quando
 * alguem ja esta abusando. Por isso da para olhar o valor de proposito.
 *
 * So operador: a cadeia de encaminhamento descreve a topologia de quem esta
 * na frente do app, e isso nao e assunto de cliente.
 */
app.get('/api/admin/rede', exigirOperador, (req, res) => {
  res.json({
    ipVisto: ipDoCliente(req),
    ipDoExpress: req.ip,
    saltosConfiaveis: SALTOS_CONFIAVEIS,
    confiaCloudflare: process.env.CONFIAR_CLOUDFLARE === '1',
    cabecalhoCloudflare: req.headers['cf-connecting-ip'] || null,
    cadeiaEncaminhada: req.headers['x-forwarded-for'] || null,
    protocoloVisto: req.protocol,
  });
});

app.get('/api/admin/contas', exigirOperador, async (_req, res) => {
  const contas = await repo.listarContas();
  const hoje = Date.now();
  res.json(contas.map((c) => ({
    ...c,
    diasAtraso: c.vencida_desde
      ? Math.floor((hoje - new Date(c.vencida_desde).getTime()) / 86400000) : 0,
  })));
});

/**
 * Entrar na conta de um cliente para fazer a implantacao. E o que a equipe
 * precisa para conectar loja e montar o fluxo sem mexer no banco. Fica em
 * log com quem entrou e onde.
 */
/**
 * Cria conta de cliente com o teste rodando, a pedido do operador.
 *
 * Existe para a venda assistida: voce fecha no WhatsApp e entrega o acesso na
 * hora, sem mandar a pessoa se cadastrar. A senha e sorteada aqui e aparece
 * uma vez na resposta, porque gravar senha escolhida por terceiro, ou mandar
 * por e-mail sem provedor configurado, seria pior.
 */
app.post('/api/admin/contas', exigirOperador, async (req, res) => {
  const { nome, email, dias } = req.body || {};
  if (!nome || !email) return res.status(400).json({ erro: 'nome e e-mail obrigatorios' });
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) {
    return res.status(400).json({ erro: 'e-mail invalido' });
  }
  if (ehOperador(String(email).trim())) {
    return res.status(409).json({ erro: 'esse e-mail e de operador, nao de cliente' });
  }
  const diasDeTeste = Math.min(Math.max(Number(dias) || repo.DIAS_DE_TESTE, 1), 90);

  const senha = crypto.randomBytes(9).toString('base64url');
  try {
    const conta = await repo.criarConta({
      nome: String(nome).trim().slice(0, 120),
      email: String(email).trim(),
      senha,
      // Aceite dos termos e ato do cliente, nao do operador: a conta nasce sem
      // versao aceita, e o painel pede o aceite no primeiro acesso dele.
      diasDeTeste,
    });
    log.aviso('conta.criada_pelo_operador', {
      operador_id: req.conta.id, conta_id: conta.id, dias: diasDeTeste,
    });
    res.status(201).json({
      conta: { id: conta.id, nome: conta.nome, email: conta.email, teste_ate: conta.teste_ate },
      // Uma vez so. Nao fica guardada em lugar nenhum em texto.
      senhaInicial: senha,
      dias: diasDeTeste,
    });
  } catch (erro) {
    if (erro.code === '23505') return res.status(409).json({ erro: 'ja existe conta com esse e-mail' });
    throw erro;
  }
});

/**
 * Sorteia uma senha nova para a conta de um cliente.
 *
 * O "Esqueci minha senha" resolve quase sempre, e e o caminho preferido. Esta
 * rota e para quando ele nao resolve: cliente que nao tem mais acesso a caixa
 * de e-mail do cadastro, ou que cadastrou um e-mail errado. Sem ela a conta
 * fica inalcancavel e a implantacao para.
 *
 * Nao enfraquece a troca de senha de ninguem: a de dentro do painel continua
 * exigindo a senha atual, porque ali a sessao e a unica prova de identidade.
 * Aqui a prova e o login de operador, e fica no log quem fez em qual conta.
 */
/*
 * A conta de demonstracao.
 *
 * So o operador, e sempre a mesma conta, refeita do zero. Serve para abrir um
 * painel vivo na frente de um cliente: base preenchida, conversas em estados
 * diferentes e o medidor do plano andando. Nenhuma mensagem sai, e a Meta nao
 * e tocada.
 */
app.post('/api/admin/demonstracao', exigirOperador, async (req, res) => {
  const pronta = await demonstracao.montar();
  log.aviso('demonstracao.pedida', { operador_id: req.conta.id });
  // A senha aparece uma vez so, igual a criacao de conta.
  res.json(pronta);
});

app.post('/api/admin/contas/:id/senha', exigirOperador, async (req, res) => {
  const alvo = await repo.buscarConta(req.params.id);
  if (!alvo) return res.status(404).json({ erro: 'conta nao encontrada' });
  const senha = crypto.randomBytes(9).toString('base64url');
  await repo.redefinirSenha(alvo.id, senha);
  log.aviso('senha.redefinida_pelo_operador', { operador_id: req.conta.id, conta_id: alvo.id });
  // Uma vez so, igual a criacao de conta: nao fica guardada em texto.
  res.json({ conta: { id: alvo.id, nome: alvo.nome, email: alvo.email }, senhaNova: senha });
});

/**
 * O Atende Ai e vendido separado, entao ele precisa de um lugar para ser
 * ligado. Sem isto a venda de um cliente novo termina num update escrito na
 * mao dentro do banco de producao.
 */
app.post('/api/admin/contas/:id/modulo', exigirOperador, async (req, res) => {
  const corpo = req.body || {};
  const ligado = Boolean(corpo.ligado);
  // Faixa invalida nao vira faixa de entrada no automatico: cair no plano
  // barato por erro de digitacao e dinheiro que ninguem percebe faltando.
  const pedida = corpo.faixa == null ? null : String(corpo.faixa);
  if (pedida !== null && !atendeai.ehFaixa(pedida)) {
    return res.status(400).json({ erro: 'faixa que nao existe' });
  }
  const agora = await repo.definirModuloAtendimento(
    req.params.id, ligado, pedida, atendeai.FAIXA_DE_ENTRADA,
  );
  if (agora === null) return res.status(404).json({ erro: 'conta nao encontrada' });
  log.info('admin.atendimento', {
    conta_id: req.params.id, ligado: agora.modulo_atendimento, faixa: agora.faixa_atendimento,
  });
  res.json({ atendimento: agora.modulo_atendimento, faixa: agora.faixa_atendimento });
});

/**
 * O numero da conta e definido na ativacao, que e servico que passa por nos.
 * Por isso fica no Admin e nao na tela do lojista: quem escolhe qual numero e
 * de quem decide para onde vai a conversa do cliente final.
 */
app.post('/api/admin/contas/:id/numero', exigirOperador, async (req, res) => {
  const numero = repo.soDigitos((req.body || {}).numero);
  if (numero && numero.length < 10) {
    return res.status(400).json({ erro: 'numero curto demais para ser um WhatsApp' });
  }
  try {
    const agora = await repo.definirNumeroAtendimento(req.params.id, numero);
    if (agora === null) return res.status(404).json({ erro: 'conta nao encontrada' });
    log.info('admin.numero_atendimento', { conta_id: req.params.id, tem: Boolean(numero) });
    res.json({ numero: agora.numero_atendimento });
  } catch (erro) {
    if (erro.code === '23505') {
      return res.status(409).json({
        erro: 'esse numero ja esta em outra conta',
        explicacao: 'Dois donos para o mesmo número faria o agente responder com a base errada. Tire da outra conta primeiro.',
      });
    }
    throw erro;
  }
});

app.post('/api/admin/contas/:id/entrar', exigirOperador, async (req, res) => {
  const alvo = await repo.buscarConta(req.params.id);
  if (!alvo) return res.status(404).json({ erro: 'conta nao encontrada' });
  const sessaoId = await repo.criarSessao(alvo.id, 1, req.conta.id);
  log.aviso('operador.entrou', { operador_id: req.conta.id, conta_id: alvo.id });
  res.set('Set-Cookie', montarCookie(sessaoId)).json({ conta: { id: alvo.id, nome: alvo.nome } });
});

// -------------------------------------------------------------- estaticos ---

// Uma hora de cache e stale-while-revalidate: o Cloudflare segura o
// widget.js por todo visitante de toda loja, e uma versao nova chega em ate
// uma hora sem ninguem precisar limpar cache. Se precisar antes, purga no
// Cloudflare.
/**
 * /demo e a mesma pagina de public/demo.html, com endereco curto para caber
 * num botao da landing e numa conversa de WhatsApp.
 *
 * Fora do express.static porque a pagina nao leva o Access-Control-Allow-Origin
 * nem o cache de uma hora dos arquivos do widget: ela e uma pagina de venda,
 * nao um recurso que a loja de terceiro baixa.
 */
app.get('/demo', (_req, res) => {
  res.sendFile(path.join(aqui, '..', 'public', 'demo.html'));
});

app.use(express.static(path.join(aqui, '..', 'public'), {
  maxAge: '1h',
  setHeaders: (res) => {
    res.set('Access-Control-Allow-Origin', '*');
    res.set('Cache-Control', 'public, max-age=3600, stale-while-revalidate=86400');
  },
}));
app.use(express.static(PASTA_PAINEL));

app.use((erro, req, res, _proximo) => {
  log.erro('rota.falhou', {
    rota: req.path, metodo: req.method, conta_id: req.conta?.id, motivo: erro.message,
  });
  res.status(500).json({ erro: 'erro interno' });
});

const porta = Number(process.env.PORTA) || 3000;
if (process.env.NODE_ENV !== 'test') {
  // Antes de aceitar a primeira requisicao: chave que falta tem que derrubar
  // o deploy, e nao aparecer no primeiro login de cliente.
  exigirAmbiente();
  app.listen(porta, () => log.info('servidor.subiu', { porta }));
  agendar();
}

export { app };
