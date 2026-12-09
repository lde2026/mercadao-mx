import crypto from 'node:crypto';
import { consultar } from './db.js';
import { log } from './log.js';
import * as repo from './repositorio.js';
import * as atendimento from './atendimento.js';

/*
 * A conta de demonstracao do Atende Ai.
 *
 * Ela existe para a reuniao de venda: o operador precisa abrir um painel vivo
 * na frente de um cliente, com conversa de verdade, medidor andando e alguem
 * esperando resposta. Painel zerado nao vende, e inventar numero na hora da
 * reuniao e pior ainda.
 *
 * Nada aqui toca a Meta. Nenhuma mensagem sai, nenhum numero e conectado de
 * verdade: o numero fica gravado para a tela mostrar "conectado", e e so.
 *
 * E sempre a MESMA conta, recriada do zero a cada clique. Duas razoes: o
 * operador nao acumula conta de demonstracao no Admin, e a demonstracao
 * comeca igual toda vez, sem a conversa que ele respondeu na reuniao passada.
 */

export const EMAIL_DEMO = 'demonstracao@atendeai.exemplo';
// O nome da conta e o nome da loja ficticia, e nao "Demonstracao": e ele que
// aparece no topo do painel durante a reuniao, e "Demonstracao Atende Ai" ali
// conta para o cliente que ele esta vendo uma maquete. O e-mail da conta
// continua obvio no Admin, que e onde VOCE precisa reconhecer qual e.
export const NOME_DEMO = 'Lumi Casa';
const NUMERO_DEMO = '5541900000000';
const FAIXA_DEMO = 'crescimento';
const ENVIADAS_DEMO = 1840;

const BASE = {
  nomeLoja: 'Lumi Casa',
  segmento: 'Utilidades e decoração para casa',
  linkSite: 'https://lumicasa.com.br',
  horarioAtendimento: 'Segunda a sexta, das 9h às 18h. Sábado até as 13h.',
  prazosEntrega: [
    { regiao: 'Curitiba e região', prazo: '2 a 4 dias úteis' },
    { regiao: 'Sul e Sudeste', prazo: '4 a 8 dias úteis' },
    { regiao: 'Nordeste e Norte', prazo: '8 a 14 dias úteis' },
  ],
  formasPagamento: ['Pix', 'Cartão em até 12x', 'Boleto'],
  politicaTroca: 'Troca ou devolução em até 7 dias corridos após o recebimento, '
    + 'com o produto sem uso e na embalagem original. A coleta é por nossa conta.',
  freteGratisAcima: 299,
  tomDeVoz: 'Direto e gentil. Trata por você, sem formalidade exagerada e sem emoji.',
  perguntasFrequentes: 'Rastreio: o código vai por e-mail em até 24h depois da postagem.\n'
    + 'Nota fiscal: segue junto com o pedido e também por e-mail.\n'
    + 'Produto com defeito: trocamos sem custo, basta mandar uma foto.',
};

/*
 * As conversas. Cada uma existe para mostrar um estado da tela:
 * a que a IA resolveu sozinha, a que esta esperando o lojista, a fechada, e a
 * que acabou de chegar. Conversa inventada toda igual esconde justamente o
 * que o painel faz de diferente em cada caso.
 */
const CONVERSAS = [
  {
    cliente: '41988112233', nome: 'Juliana Prado', estado: 'ia', minutos: 12,
    falas: [
      ['cliente', 'Oi, boa tarde! O jogo de potes de vidro ainda tem?'],
      ['agente', 'Oi Juliana! Tem sim. Quer que eu mande o link direto do produto?'],
      ['cliente', 'Quero. E chega quando em Curitiba?'],
      ['agente', 'Para Curitiba e região o prazo é de 2 a 4 dias úteis depois da postagem. '
        + 'E acima de R$ 299 o frete é por nossa conta.'],
      ['cliente', 'Perfeito, vou fechar'],
    ],
  },
  {
    cliente: '41977445566', nome: 'Marcos Antunes', estado: 'humano', minutos: 38,
    falas: [
      ['cliente', 'Comprei na semana passada e veio um item trincado'],
      ['agente', 'Sinto muito, Marcos. A gente troca sem custo. Pode me mandar uma foto do item?'],
      ['cliente', 'Mandei a foto agora. Mas eu queria o reembolso, não a troca'],
      ['humano', 'Oi Marcos, aqui é a Lumi. Deixa eu ver o seu pedido e já te respondo.'],
      ['cliente', 'Tudo bem, fico no aguardo'],
    ],
  },
  {
    cliente: '41966778899', nome: 'Renata Lima', estado: 'ia', minutos: 95,
    falas: [
      ['cliente', 'vcs entregam em Fortaleza?'],
      ['agente', 'Entregamos sim, para o Brasil todo. Para o Nordeste o prazo é de 8 a 14 dias úteis.'],
      ['cliente', 'e parcela?'],
      ['agente', 'Parcelamos em até 12x no cartão, e também aceitamos Pix e boleto.'],
    ],
  },
  {
    cliente: '41955334477', nome: 'Paulo Henrique', estado: 'fechado', minutos: 300,
    falas: [
      ['cliente', 'Qual o prazo de troca?'],
      ['agente', 'São 7 dias corridos depois de receber, com o produto sem uso e na caixa original. '
        + 'A coleta fica por nossa conta.'],
      ['cliente', 'Show, obrigado'],
      ['agente', 'Por nada! Qualquer coisa é só chamar.'],
    ],
  },
  {
    cliente: '41944221100', nome: 'Camila Rocha', estado: 'ia', minutos: 3,
    falas: [
      ['cliente', 'oi, o cupom de primeira compra ainda vale?'],
    ],
  },
];

/**
 * Apaga e refaz a conta de demonstracao, e devolve a senha nova.
 *
 * O apagamento e por conta_id, nunca por e-mail parecido: e a unica conta que
 * este modulo conhece, e ela e recriada logo em seguida.
 */
export async function montar() {
  let conta = await repo.buscarContaPorEmail(EMAIL_DEMO);
  if (!conta) {
    conta = await repo.criarConta({
      nome: NOME_DEMO, email: EMAIL_DEMO, senha: crypto.randomBytes(12).toString('base64url'),
    });
  }

  // Limpa o que a demonstracao anterior deixou. So desta conta.
  await consultar(`delete from atendimentos where conta_id = $1`, [conta.id]);
  await consultar(`delete from atendimento_saida where conta_id = $1`, [conta.id]);
  await consultar(`delete from consumo_atendimento where conta_id = $1`, [conta.id]);
  await consultar(`delete from base_mensagens where conta_id = $1`, [conta.id]);

  const senha = crypto.randomBytes(9).toString('base64url');
  await repo.redefinirSenha(conta.id, senha);

  // Sem a faixa de teste gratuito: o painel de um cliente que paga nao tem
  // contagem regressiva no topo, e e esse painel que a reuniao mostra.
  await consultar(`update contas set teste_ate = null where id = $1`, [conta.id]);

  await repo.definirModuloAtendimento(conta.id, true, FAIXA_DEMO, FAIXA_DEMO);
  await repo.definirNumeroAtendimento(conta.id, NUMERO_DEMO);
  await atendimento.salvar(conta.id, BASE, {
    autorEmail: EMAIL_DEMO, origem: 'formulario',
  });

  for (const conversa of CONVERSAS) {
    let atend = null;
    for (const [direcao, texto] of conversa.falas) {
      atend = await repo.registrarFala(conta.id, {
        cliente: conversa.cliente, nome: conversa.nome, direcao, texto,
      });
    }
    if (conversa.estado !== 'ia') {
      await repo.definirEstadoAtendimento(conta.id, atend.id, conversa.estado);
    }
    // As conversas sao envelhecidas para a lista nao ficar com cinco "agora":
    // a tela fica mais parecida com um dia de verdade.
    await consultar(
      `update atendimentos set ultima_em = now() - make_interval(mins => $2),
              aberto_em = now() - make_interval(mins => $3)
        where conta_id = $1 and id = $4`,
      [conta.id, conversa.minutos, conversa.minutos + 20, atend.id],
    );
  }

  /*
   * O medidor do plano precisa estar andando: 1.840 de 3.000 mostra a barra
   * cheia o bastante para a conversa sobre faixa acontecer na reuniao.
   *
   * Escrito direto, e nao por somarConsumo, que tem teto de 500 por chamada
   * de proposito: aquele teto protege a rota que o agente chama, e repetir
   * ela quatro vezes aqui so para enganar o teto seria pior que escrever o
   * numero que a demonstracao quer.
   */
  await consultar(
    `insert into consumo_atendimento (conta_id, competencia, enviadas)
          values ($1, date_trunc('month', now())::date, $2)
     on conflict (conta_id, competencia) do update
        set enviadas = excluded.enviadas, atualizado_em = now()`,
    [conta.id, ENVIADAS_DEMO],
  );

  log.aviso('demonstracao.montada', { conta_id: conta.id });
  return { id: conta.id, nome: NOME_DEMO, email: EMAIL_DEMO, senha };
}
