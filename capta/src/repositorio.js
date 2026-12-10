import crypto from 'node:crypto';
import { consultar, emTransacao } from './db.js';
import { cifrar, decifrar, gerarChavePublica, hashSenha, conferirSenha } from './cripto.js';
import { cotaDeLojas } from './billing/planos.js';
import { log } from './log.js';

/**
 * Regra unica desta camada: id vindo da URL nunca e autorizacao. Toda funcao
 * que le ou escreve lead, evento, conexao ou cobranca recebe contaId e filtra
 * por ele na propria consulta. Nao existe buscarLead(id).
 */

// ---------------------------------------------------------------- contas ---

export const DIAS_DE_TESTE = 7;

export async function criarConta({
  nome, email, senha, whatsapp = null,
  termosVersao = null, termosRede = null, diasDeTeste = DIAS_DE_TESTE,
  // O produto e o Atende Ai: conta nova ja nasce com ele. Nascer sem era
  // cair no painel de captacao, procurando uma tela que nao existe ali.
  moduloAtendimento = true,
}) {
  return emTransacao(async (cliente) => {
    // O teste comeca na criacao da conta, nao no primeiro acesso: a data tem
    // que ser a mesma que o cliente vai ver no painel e no e-mail.
    const { rows } = await cliente.query(
      `insert into contas (nome, email, senha_hash, whatsapp, termos_versao, termos_aceitos_em,
                           termos_rede, teste_ate, modulo_atendimento, faixa_atendimento)
       values ($1, lower($2), $3, nullif($7, ''),
               $4::text, case when $4::text is null then null else now() end, $5,
               case when $6::int is null then null else now() + ($6 || ' days')::interval end,
               $8, case when $8 then 'essencial' else null end)
       returning id, nome, email, whatsapp, modulo_atendimento, termos_versao, termos_aceitos_em,
                 teste_ate, criado_em`,
      [nome, email, hashSenha(senha), termosVersao, termosRede, diasDeTeste, soDigitos(whatsapp),
       Boolean(moduloAtendimento)],
    );
    const conta = rows[0];
    await cliente.query(
      `insert into modulos_conta (conta_id, modulo) values ($1, 'captacao')`,
      [conta.id],
    );
    return conta;
  });
}

export async function buscarContaPorEmail(email) {
  const { rows } = await consultar(
    `select id, nome, email, senha_hash from contas where email = lower($1)`,
    [email],
  );
  return rows[0] || null;
}

export async function atualizarSenha(contaId, senha) {
  await consultar(
    `update contas set senha_hash = $2, atualizado_em = now() where id = $1`,
    [contaId, hashSenha(senha)],
  );
}

/** Troca pelo painel: exige a senha atual e derruba as outras sessoes. */
export async function trocarSenha(contaId, sessaoAtual, { atual, nova }) {
  const { rows } = await consultar(`select senha_hash from contas where id = $1`, [contaId]);
  if (!rows[0] || !conferirSenha(atual, rows[0].senha_hash)) return false;
  await atualizarSenha(contaId, nova);
  await consultar(`delete from sessoes where conta_id = $1 and id <> $2`, [contaId, sessaoAtual]);
  return true;
}

/**
 * Senha nova sorteada pelo operador, sem a senha atual.
 *
 * E a saida para o cliente que perdeu o acesso e nao consegue usar o e-mail
 * do cadastro. Nao existe caminho de cliente para ca: so o operador chama, e
 * a troca derruba todas as sessoes da conta, inclusive a de quem estivesse
 * logado naquele momento, que e o ponto de redefinir senha.
 */
export async function redefinirSenha(contaId, senha) {
  return emTransacao(async (cliente) => {
    const { rowCount } = await cliente.query(
      `update contas set senha_hash = $2, atualizado_em = now() where id = $1`,
      [contaId, hashSenha(senha)],
    );
    if (!rowCount) return false;
    await cliente.query(`delete from sessoes where conta_id = $1`, [contaId]);
    return true;
  });
}

export async function buscarConta(contaId) {
  const { rows } = await consultar(
    `select id, nome, email, documento, cliente_externo, email_aviso, whatsapp, avisar_lead,
            teste_ate, modulo_atendimento, faixa_atendimento, numero_atendimento,
            atendimento_pausado, atendimento_recado, criado_em,
            ciclo_atendimento, assinatura_atendimento,
            -- O token cifrado nao sai desta funcao: quem precisa dele usa
            -- contaPorPhoneId, que e chamada so no caminho de enviar.
            whatsapp_phone_id, (whatsapp_token is not null) as whatsapp_token,
            relatorio_semanal
       from contas where id = $1`,
    [contaId],
  );
  return rows[0] || null;
}

/** Dados que o lojista edita na tela de configuracoes. Nada de senha ou e-mail de login aqui. */
export async function atualizarConta(contaId, campos) {
  const permitidos = [
    'nome', 'documento', 'email_aviso', 'whatsapp', 'avisar_lead', 'relatorio_semanal',
  ];
  const partes = [];
  const valores = [contaId];
  for (const [chave, valor] of Object.entries(campos)) {
    if (!permitidos.includes(chave)) continue;
    valores.push(valor);
    partes.push(`${chave} = $${valores.length}`);
  }
  if (!partes.length) return buscarConta(contaId);
  await consultar(
    `update contas set ${partes.join(', ')}, atualizado_em = now() where id = $1`,
    valores,
  );
  return buscarConta(contaId);
}

// ------------------------------------------- conexao pendente por oauth ---

/**
 * Guarda a credencial recem-trocada e devolve so o id. Quem chama poe o id
 * na URL do painel; a credencial fica no banco, cifrada, e nunca viaja.
 */
export async function guardarConexaoPendente({ plataforma, credenciais, extras = {}, validadeMinutos = 15 }) {
  const { rows } = await consultar(
    `insert into conexoes_pendentes (plataforma, credenciais, extras, expira_em)
     values ($1, $2, $3, now() + ($4 || ' minutes')::interval)
     returning id`,
    [plataforma, cifrar(credenciais), JSON.stringify(extras), String(validadeMinutos)],
  );
  return rows[0].id;
}

/**
 * Resgata e queima na mesma consulta. O update condicional e o que impede
 * duas contas resgatarem o mesmo id numa corrida: a segunda nao acha linha.
 */
export async function resgatarConexaoPendente(id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) return null;
  const { rows } = await consultar(
    `update conexoes_pendentes set usado_em = now()
      where id = $1 and usado_em is null and expira_em > now()
      returning plataforma, credenciais, extras`,
    [id],
  );
  if (!rows[0]) return null;
  return {
    plataforma: rows[0].plataforma,
    credenciais: decifrar(rows[0].credenciais),
    extras: rows[0].extras || {},
  };
}

/**
 * Espia sem queimar, so para o painel poder perguntar "conectar a loja X a
 * esta conta?" antes de conectar. Devolve o minimo: plataforma e endereco da
 * loja, nunca credencial.
 */
export async function espiarConexaoPendente(id) {
  if (!/^[0-9a-f-]{36}$/i.test(String(id || ''))) return null;
  const { rows } = await consultar(
    `select plataforma, extras from conexoes_pendentes
      where id = $1 and usado_em is null and expira_em > now()`,
    [id],
  );
  if (!rows[0]) return null;
  return { plataforma: rows[0].plataforma, loja: rows[0].extras?.storeHost || null };
}

/** Limpeza: pendencia vencida nao serve para nada e guarda token cifrado. */
export async function limparConexoesPendentes() {
  await consultar(
    `delete from conexoes_pendentes where expira_em < now() - interval '1 day'`,
  );
}

// ------------------------------------------------- recuperacao de senha ---

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

/**
 * Cria o token de recuperacao para o e-mail, se ele existir. Devolve null
 * quando nao existe, e quem chama responde igual nos dois casos, para a rota
 * nao servir de lista de e-mails cadastrados.
 */
export async function criarRecuperacaoSenha(email, validadeMinutos = 60) {
  const conta = await buscarContaPorEmail(email);
  if (!conta) return null;
  const token = crypto.randomBytes(32).toString('hex');
  await consultar(
    `insert into recuperacoes_senha (conta_id, token_hash, expira_em)
     values ($1, $2, now() + ($3 || ' minutes')::interval)`,
    [conta.id, hashToken(token), String(validadeMinutos)],
  );
  return { token, conta: { id: conta.id, nome: conta.nome, email: conta.email } };
}

/** Usa o token uma vez: troca a senha e derruba todas as sessoes da conta. */
export async function usarRecuperacaoSenha(token, novaSenha) {
  return emTransacao(async (cliente) => {
    const { rows } = await cliente.query(
      `update recuperacoes_senha set usado_em = now()
        where token_hash = $1 and usado_em is null and expira_em > now()
        returning conta_id`,
      [hashToken(token)],
    );
    if (!rows[0]) return null;
    const contaId = rows[0].conta_id;
    await cliente.query(
      `update contas set senha_hash = $2, atualizado_em = now() where id = $1`,
      [contaId, hashSenha(novaSenha)],
    );
    await cliente.query(`delete from sessoes where conta_id = $1`, [contaId]);
    return contaId;
  });
}

// --------------------------------------------------------------- sessoes ---

export async function criarSessao(contaId, duracaoDias = 14, operadorId = null) {
  const id = crypto.randomBytes(32).toString('base64url');
  await consultar(
    `insert into sessoes (id, conta_id, expira_em, operador_id)
     values ($1, $2, now() + ($3 || ' days')::interval, $4)`,
    [id, contaId, String(duracaoDias), operadorId],
  );
  return id;
}

/**
 * Liga e desliga o Atende Ai numa conta.
 *
 * Nao e campo de assinatura, e a chave do modulo: o Atende Ai e vendido a
 * parte e so existe para quem assinou. Antes disso, vender para um cliente
 * novo era abrir o banco e rodar um update na mao, que e exatamente o passo
 * que ninguem lembra de desfazer quando o cliente cancela.
 *
 * Nao derruba sessao nenhuma de proposito: buscarSessao le este campo do
 * banco a cada requisicao, entao ligar e desligar valem na hora.
 */
export async function definirModuloAtendimento(contaId, ligado, faixa = null, padrao = null) {
  // A ordem do coalesce e a regra: vale a faixa pedida; sem pedido, a que a
  // conta ja tem; e so quem nunca teve nenhuma cai na padrao. Religar uma
  // conta sem dizer a faixa nao pode rebaixar quem ja estava num plano maior,
  // que e receita sumindo sem ninguem ver.
  const { rows } = await consultar(
    `update contas
        set modulo_atendimento = $2,
            faixa_atendimento = case
              when $2 then coalesce($3, faixa_atendimento, $4)
              else faixa_atendimento end,
            atualizado_em = now()
      where id = $1
      returning modulo_atendimento, faixa_atendimento`,
    [contaId, Boolean(ligado), faixa, padrao],
  );
  return rows.length ? rows[0] : null;
}

/** So digitos: o numero vem digitado por gente, com parenteses, traco e espaco. */
export function soDigitos(numero) {
  return String(numero == null ? '' : numero).replace(/\D/g, '').slice(0, 15);
}

/**
 * O numero que o agente atende por esta conta.
 *
 * Quem define e o operador, na ativacao, e nao o lojista. O numero e o que
 * decide de quem e a conversa que chega: deixar o proprio lojista declarar
 * qual numero e dele seria deixar ele apontar para o numero do vizinho e
 * receber a base alheia. A ativacao e servico pago e passa por nos de
 * qualquer jeito.
 */
/**
 * O numero guardado numa forma so: 55 mais DDD mais o numero.
 *
 * O operador digita "(41) 98888-7777" e o WhatsApp entrega "5541988887777".
 * Sem forma canonica os dois viram chaves diferentes, e a conversa que chega
 * nao acha a loja: o cliente escreve e ninguem responde, sem erro em lugar
 * nenhum. O pais entra fixo porque o produto e vendido no Brasil; no dia de
 * vender fora isto vira campo, e nao condicional espalhada pelo codigo.
 */
/*
 * O numero tem cara de WhatsApp brasileiro?
 *
 * Depois de canonizado sao 55 mais DDD mais 8 ou 9 digitos: 12 ou 13 ao
 * todo. Sem esta conferencia, um digito a mais passava inteiro e so aparecia
 * na tela como "+4 19 92577-2913", um pais de um digito que nao existe. O
 * agente nunca receberia conversa nesse numero, e nada diria por que.
 */
export function ehNumeroBrasileiro(numero) {
  const d = numeroCanonico(numero);
  return (d.length === 12 || d.length === 13) && d.startsWith('55');
}

export function numeroCanonico(numero) {
  const d = soDigitos(numero);
  if (!d) return '';
  if (d.length >= 12 && d.startsWith('55')) return d;
  if (d.length === 10 || d.length === 11) return `55${d}`;
  return d;
}

/**
 * Liga, desliga, ou devolve o Capta para a deducao automatica.
 *
 * null nao e "desligado": e "decide sozinho", que e o estado de toda conta
 * que ninguem tocou. Tratar os dois como a mesma coisa apagaria o Capta de
 * todo mundo de uma vez.
 */
export async function definirModuloCapta(contaId, ligado) {
  const valor = ligado === null || ligado === undefined ? null : Boolean(ligado);
  const { rows } = await consultar(
    `update contas set modulo_capta = $2, atualizado_em = now()
      where id = $1 returning id, modulo_capta`,
    [contaId, valor],
  );
  return rows[0] || null;
}

export async function definirNumeroAtendimento(contaId, numero) {
  const limpo = numeroCanonico(numero);
  const { rows } = await consultar(
    `update contas set numero_atendimento = $2, atualizado_em = now()
      where id = $1
      returning numero_atendimento`,
    [contaId, limpo || null],
  );
  return rows.length ? rows[0] : null;
}

export async function contaPorNumeroAtendimento(numero) {
  const limpo = numeroCanonico(numero);
  if (!limpo) return null;
  const { rows } = await consultar(
    `select id, nome, email, modulo_atendimento, faixa_atendimento, numero_atendimento,
            atendimento_pausado, atendimento_recado
       from contas where numero_atendimento = $1`,
    [limpo],
  );
  return rows[0] || null;
}

/**
 * Pausa e despausa o atendimento.
 *
 * E o freio de mao do lojista: estoque errado no ar, promocao que saiu torta,
 * ou simplesmente um dia em que ele quer atender a mao. Quem decide isso e
 * ele, sem passar por nos e sem esperar deploy.
 *
 * O recado e opcional e e o que o agente responde enquanto estiver parado.
 * Vazio, quem decide o que dizer e o agente.
 */
/**
 * O numero que o lojista diz ser dele, guardado como pedido.
 *
 * Nao roteia nada: e so o que ele informou, para confirmarmos na ativacao.
 * Se ele escrevesse direto no numero que roteia, bastaria digitar o do
 * vizinho para receber a base e as conversas da outra loja.
 */
export async function pedirNumeroAtendimento(contaId, numero) {
  const limpo = numeroCanonico(numero);
  const { rows } = await consultar(
    `update contas set numero_solicitado = nullif($2, ''), atualizado_em = now()
      where id = $1
      returning numero_solicitado`,
    [contaId, limpo],
  );
  return rows.length ? rows[0] : null;
}

export async function pausarAtendimento(contaId, { pausado, recado = null }) {
  const { rows } = await consultar(
    `update contas
        set atendimento_pausado = $2,
            atendimento_recado = case when $3::text is null then atendimento_recado else nullif($3, '') end,
            atualizado_em = now()
      where id = $1
      returning atendimento_pausado, atendimento_recado`,
    [contaId, Boolean(pausado), recado === null ? null : String(recado).trim().slice(0, 300)],
  );
  return rows.length ? rows[0] : null;
}

export async function buscarSessao(id) {
  if (!id) return null;
  const { rows } = await consultar(
    `select s.conta_id, s.operador_id, c.nome, c.email, c.teste_ate,
            c.modulo_atendimento, c.faixa_atendimento, c.numero_atendimento,
            c.numero_solicitado, c.atendimento_pausado, c.atendimento_recado,
            c.whatsapp, c.faixa_solicitada, c.modulo_capta, c.atendimento_cortesia_ate
       from sessoes s join contas c on c.id = s.conta_id
      where s.id = $1 and s.expira_em > now()`,
    [id],
  );
  return rows[0] || null;
}

export async function apagarSessao(id) {
  await consultar(`delete from sessoes where id = $1`, [id]);
}

// -------------------------------------------------------------- conexoes ---

/**
 * Cria a conexao com a loja do lojista. As credenciais chegam em claro e sao
 * cifradas aqui, no unico ponto de escrita, para que nao exista caminho que
 * grave token em claro por esquecimento.
 *
 * O modo de instalacao nao e escolha nossa: e o que a plataforma permite.
 * Nuvemshop injeta por API (auto), Tray e Loja Integrada com tema antigo
 * pedem colar a mao (manual), Loja Integrada com tema padrao novo nao tem
 * onde colar (bloqueado), e WooCommerce depende do plugin.
 */
export async function criarConexao({
  contaId,
  plataforma,
  nomeLoja,
  dominio = null,
  credenciais,
  modoInstalacao = 'pendente',
}) {
  if (!contaId) throw new Error('criarConexao exige contaId');
  if (!plataforma) throw new Error('criarConexao exige plataforma');
  if (!credenciais || typeof credenciais !== 'object') {
    throw new Error('criarConexao exige credenciais');
  }

  /*
   * Teto de lojas do plano, conferido aqui e nao na rota.
   *
   * Loja nasce por dois caminhos: o formulario do painel e a volta do OAuth
   * da plataforma. Conferir em cada rota deixaria a porta do OAuth aberta no
   * dia em que alguem esquecesse de repetir a verificacao. Aqui passa tudo.
   *
   * Conta que ja esta acima do teto, por ter baixado de plano ou por ser
   * anterior a esta regra, nao perde loja nenhuma: o que ela nao consegue e
   * conectar mais uma. Tirar do ar a loja de quem esta pagando seria punir o
   * cliente por uma mudanca nossa.
   */
  const { rows: uso } = await consultar(
    // A assinatura tem que ser a ativa e uma so: a conta guarda as canceladas
    // ao lado, e uma subconsulta sem filtro devolveria mais de uma linha e
    // derrubaria a criacao de loja com erro de banco.
    `select (select count(*) from conexoes where conta_id = $1) as lojas,
            (select plano from assinaturas
              where conta_id = $1 and status = 'ativa'
              order by criado_em desc limit 1) as plano`,
    [contaId],
  );
  const teto = cotaDeLojas(uso[0]?.plano);
  const conectadas = Number(uso[0]?.lojas || 0);
  if (conectadas >= teto) {
    const erro = new Error(`o plano permite ${teto} loja(s) e a conta ja tem ${conectadas}`);
    erro.codigo = 'teto_de_lojas';
    erro.teto = teto;
    erro.conectadas = conectadas;
    throw erro;
  }

  const { rows } = await consultar(
    `insert into conexoes
       (conta_id, plataforma, nome_loja, dominio, credenciais, chave_publica, modo_instalacao)
     values ($1, $2, $3, $4, $5, $6, $7)
     returning id, conta_id, plataforma, nome_loja, dominio, chave_publica,
               modo_instalacao, status, criado_em`,
    [contaId, plataforma, nomeLoja, dominio, cifrar(credenciais), gerarChavePublica(), modoInstalacao],
  );
  return rows[0];
}

const CAMPOS_CONEXAO = `id, conta_id, plataforma, nome_loja, dominio, chave_publica,
                        modo_instalacao, status, detalhe_status, varrido_em, criado_em`;

export async function contarConexoes(contaId) {
  const { rows } = await consultar(
    `select count(*)::int as total from conexoes where conta_id = $1`,
    [contaId],
  );
  return rows[0].total;
}

export async function listarConexoes(contaId) {
  const { rows } = await consultar(
    `select ${CAMPOS_CONEXAO} from conexoes where conta_id = $1 order by criado_em`,
    [contaId],
  );
  return rows;
}

export async function buscarConexao(contaId, conexaoId) {
  const { rows } = await consultar(
    `select ${CAMPOS_CONEXAO} from conexoes where id = $1 and conta_id = $2`,
    [conexaoId, contaId],
  );
  return rows[0] || null;
}

/** Usada pelos endpoints publicos, onde a chave e a unica identificacao. */
export async function buscarConexaoPorChave(chave) {
  const { rows } = await consultar(
    `select ${CAMPOS_CONEXAO} from conexoes where chave_publica = $1`,
    [chave],
  );
  return rows[0] || null;
}

/**
 * Decifra sob demanda e fora do objeto de conexao, para que o retorno das
 * funcoes de listagem nunca carregue token que possa vazar num JSON de rota
 * ou num log.
 */
export async function credenciaisDaConexao(contaId, conexaoId) {
  const { rows } = await consultar(
    `select credenciais from conexoes where id = $1 and conta_id = $2`,
    [conexaoId, contaId],
  );
  if (!rows[0]) return null;
  return decifrar(rows[0].credenciais);
}

export async function salvarCredenciais(contaId, conexaoId, credenciais) {
  await consultar(
    `update conexoes set credenciais = $1, atualizado_em = now()
      where id = $2 and conta_id = $3`,
    [cifrar(credenciais), conexaoId, contaId],
  );
}

export async function atualizarConexao(contaId, conexaoId, campos) {
  const permitidos = ['modo_instalacao', 'status', 'detalhe_status', 'varrido_em', 'dominio', 'nome_loja'];
  const partes = [];
  const valores = [conexaoId, contaId];
  for (const [chave, valor] of Object.entries(campos)) {
    if (!permitidos.includes(chave)) continue;
    valores.push(valor);
    partes.push(`${chave} = $${valores.length}`);
  }
  if (!partes.length) return;
  await consultar(
    `update conexoes set ${partes.join(', ')}, atualizado_em = now()
      where id = $1 and conta_id = $2`,
    valores,
  );
}

export async function conexoesParaVarrer(minutos = 30) {
  const { rows } = await consultar(
    `select ${CAMPOS_CONEXAO} from conexoes
      where plataforma in ('loja_integrada', 'tray') and status = 'ativa'
        and (varrido_em is null or varrido_em < now() - ($1 || ' minutes')::interval)`,
    [String(minutos)],
  );
  return rows;
}

// ----------------------------------------------------------------- fluxo ---

/** Mesmo teto da rota que publica. Ver o porque em src/server.js. */
export const TETO_PERGUNTAS = 6;

export async function salvarFluxo(contaId, conexaoId, {
  convite, consentimento, desconto, perguntas, recompensa = 'cupom', modo = 'chat', abrirApos = 0, cor = null,
  botaoFormato = 'retangular', botaoPosicao = 'direita-inferior',
}) {
  if (perguntas.length > TETO_PERGUNTAS) {
    // A de contato nao conta: ela vem sempre junto e nao se remove. O teto
    // aqui e a ultima barreira, para nenhum caminho gravar fluxo maior que o
    // que a rota aceita.
    throw new Error(`maximo de ${TETO_PERGUNTAS} perguntas antes da de contato`);
  }
  return emTransacao(async (cliente) => {
    const { rows } = await cliente.query(
      `insert into fluxos (conta_id, conexao_id, convite, consentimento, desconto, recompensa, modo, abrir_apos, cor,
                            botao_formato, botao_posicao)
       select $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
        where exists (select 1 from conexoes where id = $2 and conta_id = $1)
       on conflict (conexao_id) do update
          set convite = excluded.convite,
              consentimento = excluded.consentimento,
              desconto = excluded.desconto,
              recompensa = excluded.recompensa,
              modo = excluded.modo,
              abrir_apos = excluded.abrir_apos,
              cor = excluded.cor,
              botao_formato = excluded.botao_formato,
              botao_posicao = excluded.botao_posicao,
              atualizado_em = now()
       returning id`,
      [contaId, conexaoId, convite, consentimento, desconto, recompensa, modo, abrirApos, cor,
        botaoFormato, botaoPosicao],
    );
    if (!rows[0]) return null;
    const fluxoId = rows[0].id;
    await cliente.query(`delete from perguntas where fluxo_id = $1`, [fluxoId]);
    for (const [indice, pergunta] of perguntas.entries()) {
      await cliente.query(
        `insert into perguntas (fluxo_id, ordem, texto, opcoes) values ($1, $2, $3, $4)`,
        [fluxoId, indice + 1, pergunta.texto, JSON.stringify(pergunta.opcoes || [])],
      );
    }
    return fluxoId;
  });
}

export async function fluxoPorChave(chave) {
  const { rows } = await consultar(
    `select f.id, f.conta_id, f.conexao_id, f.convite, f.consentimento,
            f.desconto, f.recompensa, f.modo, f.abrir_apos, f.cor, f.botao_formato, f.botao_posicao,
            f.ativo, c.plataforma, c.nome_loja, c.status as status_conexao,
            ct.whatsapp,
            coalesce(
              (select json_agg(json_build_object('texto', p.texto, 'opcoes', p.opcoes)
                               order by p.ordem)
                 from perguntas p where p.fluxo_id = f.id),
              '[]'::json
            ) as perguntas
       from fluxos f
       join conexoes c on c.id = f.conexao_id
       join contas ct on ct.id = f.conta_id
      where c.chave_publica = $1 and f.ativo = true`,
    [chave],
  );
  return rows[0] || null;
}

export async function fluxoDaConexao(contaId, conexaoId) {
  const { rows } = await consultar(
    `select f.id, f.convite, f.consentimento, f.desconto, f.recompensa, f.modo, f.abrir_apos, f.cor,
            f.botao_formato, f.botao_posicao, f.ativo,
            coalesce(
              (select json_agg(json_build_object('texto', p.texto, 'opcoes', p.opcoes)
                               order by p.ordem)
                 from perguntas p where p.fluxo_id = f.id),
              '[]'::json
            ) as perguntas
       from fluxos f
      where f.conexao_id = $1 and f.conta_id = $2`,
    [conexaoId, contaId],
  );
  return rows[0] || null;
}

// ----------------------------------------------------------------- leads ---

export async function criarLead({
  contaId, conexaoId, nome, email, telefone, respostas, anonimoId, redeMascarada,
}) {
  const { rows } = await consultar(
    `insert into leads (conta_id, conexao_id, nome, email, telefone, respostas,
                        anonimo_id, consentido_em, rede_mascarada)
     values ($1, $2, $3, $4, $5, $6, $7, now(), $8)
     returning id, conta_id, conexao_id, criado_em`,
    [contaId, conexaoId, nome, email, telefone, JSON.stringify(respostas || []),
     anonimoId, redeMascarada],
  );
  return rows[0];
}

export async function listarLeads(contaId, {
  limite = 50, deslocamento = 0, conexaoId = null, situacao = null,
} = {}) {
  const { rows } = await consultar(
    `select l.id, l.nome, l.email, l.telefone, l.respostas, l.criado_em,
            l.contatado_em, l.resultado,
            l.conexao_id, cx.nome_loja,
            cp.codigo as cupom, cp.status as cupom_status,
            (select coalesce(sum(p.valor), 0) from pedidos p where p.lead_id = l.id) as faturado,
            (select count(distinct e.url) from eventos e
              where e.lead_id = l.id and e.tipo = 'produto') as produtos_vistos,
            (select count(distinct e.url) from eventos e
              where e.lead_id = l.id and e.tipo in ('pagina', 'produto')) as paginas_vistas,
            exists (select 1 from eventos e
              where e.lead_id = l.id and e.tipo = 'carrinho') as foi_ao_carrinho
       from leads l
       join conexoes cx on cx.id = l.conexao_id
       left join cupons cp on cp.lead_id = l.id
      where l.conta_id = $1
        and ($2::uuid is null or l.conexao_id = $2)
        and ($5::text is null
             or ($5 = 'a_contatar' and l.contatado_em is null)
             or ($5 = 'contatados' and l.contatado_em is not null))
      order by l.criado_em desc
      limit $3 offset $4`,
    [contaId, conexaoId, limite, deslocamento, situacao],
  );
  return rows;
}

/** Quantos esperam contato, para o painel dizer o tamanho da fila sem carregar tudo. */
export async function contagemDeLeads(contaId) {
  const { rows } = await consultar(
    `select count(*) filter (where contatado_em is null) as a_contatar,
            count(*) filter (where contatado_em is not null) as contatados,
            count(*) filter (where criado_em >= now() - interval '24 hours') as novos,
            count(*) as total
       from leads where conta_id = $1`,
    [contaId],
  );
  return rows[0];
}

/**
 * O resultado e opcional de proposito: exigir que o lojista classifique a
 * venda na hora do contato faz ele nao marcar nada, e a fila volta a mentir.
 */
export async function marcarContato(contaId, leadId, { contatado, resultado = null }) {
  const { rows } = await consultar(
    `update leads
        set contatado_em = case when $3 then coalesce(contatado_em, now()) else null end,
            resultado = case when $3 then $4 else null end
      where id = $1 and conta_id = $2
      returning id, contatado_em, resultado`,
    [leadId, contaId, contatado, resultado],
  );
  return rows[0] || null;
}

export async function buscarLead(contaId, leadId) {
  const { rows } = await consultar(
    `select l.*, cx.nome_loja, cx.plataforma,
            cp.codigo as cupom, cp.status as cupom_status, cp.erro as cupom_erro
       from leads l
       join conexoes cx on cx.id = l.conexao_id
       left join cupons cp on cp.lead_id = l.id
      where l.id = $1 and l.conta_id = $2`,
    [leadId, contaId],
  );
  return rows[0] || null;
}

/** Exclusao por titular (LGPD). Eventos e cupons caem por cascade. */
export async function apagarLead(contaId, leadId) {
  const { rowCount } = await consultar(
    `delete from leads where id = $1 and conta_id = $2`,
    [leadId, contaId],
  );
  return rowCount > 0;
}

// ---------------------------------------------------------------- cupons ---

export async function registrarCupomPendente({
  contaId, conexaoId, leadId, codigo, desconto, tipo = 'percentual',
}) {
  const { rows } = await consultar(
    `insert into cupons (conta_id, conexao_id, lead_id, codigo, desconto, tipo)
     values ($1, $2, $3, $4, $5, $6) returning id`,
    [contaId, conexaoId, leadId, codigo, desconto, tipo],
  );
  return rows[0];
}

export async function marcarCupom(contaId, cupomId, status, erro = null) {
  await consultar(
    `update cupons set status = $1, erro = $2 where id = $3 and conta_id = $4`,
    [status, erro, cupomId, contaId],
  );
}

export async function adicionarAoLote(contaId, conexaoId, codigos) {
  let inseridos = 0;
  for (const codigo of codigos) {
    const { rowCount } = await consultar(
      `insert into lote_cupons (conta_id, conexao_id, codigo)
       select $1, $2, $3
        where exists (select 1 from conexoes where id = $2 and conta_id = $1)
       on conflict (conexao_id, codigo) do nothing`,
      [contaId, conexaoId, codigo],
    );
    inseridos += rowCount;
  }
  return inseridos;
}

/**
 * Tira um codigo do lote de forma atomica. O update com subselect e for update
 * skip locked evita que dois leads simultaneos levem o mesmo codigo.
 */
export async function tirarDoLote(contaId, conexaoId, leadId) {
  const { rows } = await consultar(
    `update lote_cupons set lead_id = $3, usado_em = now()
      where id = (
        select id from lote_cupons
         where conexao_id = $2 and conta_id = $1 and lead_id is null
         order by criado_em
         limit 1 for update skip locked
      )
      returning codigo`,
    [contaId, conexaoId, leadId],
  );
  return rows[0]?.codigo || null;
}

export async function saldoDoLote(contaId, conexaoId) {
  const { rows } = await consultar(
    `select count(*) filter (where lead_id is null) as disponiveis,
            count(*) as total
       from lote_cupons where conexao_id = $1 and conta_id = $2`,
    [conexaoId, contaId],
  );
  return rows[0];
}

// --------------------------------------------------------------- pedidos ---

export async function registrarPedido({ contaId, conexaoId, idExterno, valor, cupomCodigo, feitoEm }) {
  const { rows } = await consultar(
    `insert into pedidos (conta_id, conexao_id, id_externo, valor, cupom_codigo, lead_id, feito_em)
     values ($1, $2, $3, $4, $5,
             (select lead_id from cupons where conexao_id = $2 and codigo = $5),
             $6)
     on conflict (conexao_id, id_externo) do nothing
     returning id, lead_id`,
    [contaId, conexaoId, idExterno, valor, cupomCodigo, feitoEm],
  );
  return rows[0] || null;
}

// -------------------------------------------------------------- cobranca ---

export async function assinaturaDaConta(contaId) {
  const { rows } = await consultar(
    `select * from assinaturas
      where conta_id = $1 and status = 'ativa'
      order by criado_em desc limit 1`,
    [contaId],
  );
  return rows[0] || null;
}

export async function leadsNoMes(contaId) {
  const { rows } = await consultar(
    `select count(*)::int as total from leads
      where conta_id = $1 and criado_em >= date_trunc('month', now())`,
    [contaId],
  );
  return rows[0].total;
}

export async function cobrancasDaConta(contaId, limite = 12) {
  const { rows } = await consultar(
    `select id, tipo, valor, status, origem, vence_em, pago_em
       from cobrancas where conta_id = $1
      order by vence_em desc limit $2`,
    [contaId, limite],
  );
  return rows;
}

export async function salvarClienteExterno(contaId, { clienteExterno, documento }) {
  await consultar(
    `update contas set cliente_externo = coalesce($2, cliente_externo),
                       documento = coalesce($3, documento),
                       atualizado_em = now()
      where id = $1`,
    [contaId, clienteExterno || null, documento || null],
  );
}

export async function contaPorClienteExterno(clienteExterno) {
  const { rows } = await consultar(
    `select id, nome from contas where cliente_externo = $1`, [clienteExterno],
  );
  return rows[0] || null;
}

/** Troca de plano encerra a assinatura anterior; nunca ha duas ativas. */
export async function trocarAssinatura({ contaId, plano, ciclo, origem, idExterno = null }) {
  return emTransacao(async (cliente) => {
    await cliente.query(
      `update assinaturas set status = 'cancelada', fim_em = now(), atualizado_em = now()
        where conta_id = $1 and status = 'ativa'`,
      [contaId],
    );
    const { rows } = await cliente.query(
      `insert into assinaturas (conta_id, plano, ciclo, status, origem, id_externo)
       values ($1, $2, $3, 'ativa', $4, $5)
       returning *`,
      [contaId, plano, ciclo, origem, idExterno],
    );
    return rows[0];
  });
}

export async function jaPagouImplantacao(contaId) {
  const { rows } = await consultar(
    `select 1 from cobrancas where conta_id = $1 and tipo = 'implantacao' limit 1`,
    [contaId],
  );
  return rows.length > 0;
}

/** Contas com fatura vencida, para a tarefa de aviso de cobranca. */
export async function contasComAtraso() {
  const { rows } = await consultar(
    `select distinct c.id, c.nome, c.email, c.email_aviso
       from contas c
       join cobrancas cb on cb.conta_id = c.id
      where cb.status = 'aberta' and cb.vence_em < current_date`,
  );
  return rows;
}

export async function cobrancasEmAberto(contaId) {
  const { rows } = await consultar(
    `select id, tipo, valor, vence_em, origem, id_externo
       from cobrancas
      where conta_id = $1 and status = 'aberta'
      order by vence_em`,
    [contaId],
  );
  return rows;
}

export async function registrarCobranca({
  contaId, assinaturaId = null, tipo = 'assinatura', valor, origem, idExterno, venceEm, status = 'aberta',
}) {
  const { rows } = await consultar(
    `insert into cobrancas (conta_id, assinatura_id, tipo, valor, origem, id_externo, vence_em, status)
     values ($1, $2, $3, $4, $5, $6, $7, $8)
     on conflict (origem, id_externo) do update
        set valor = excluded.valor, vence_em = excluded.vence_em,
            atualizado_em = now()
     returning id`,
    [contaId, assinaturaId, tipo, valor, origem, idExterno, venceEm, status],
  );
  return rows[0];
}

/**
 * Quita a cobranca. O contaId vem de quem ja resolveu o dono pelo webhook, e
 * entra no where: se o provedor repetir um id_externo de outra conta, a
 * consulta nao acha linha em vez de quitar a fatura de outro cliente.
 */
export async function quitarCobranca(origem, idExterno, contaId = null) {
  const { rows } = await consultar(
    `update cobrancas set status = 'paga', pago_em = now(), atualizado_em = now()
      where origem = $1 and id_externo = $2 and ($3::uuid is null or conta_id = $3)
      returning conta_id`,
    [origem, idExterno, contaId],
  );
  return rows[0] || null;
}

// -------------------------------------------------------------- operacao ---

export async function alertar({ contaId = null, tipo, gravidade = 'aviso', mensagem, dados = {} }) {
  await consultar(
    `insert into alertas (conta_id, tipo, gravidade, mensagem, dados)
     values ($1, $2, $3, $4, $5)`,
    [contaId, tipo, gravidade, mensagem, JSON.stringify(dados)],
  );
}

export async function alertarUmaVezNoMes(alerta) {
  const { rows } = await consultar(
    `select 1 from alertas
      where conta_id = $1 and tipo = $2 and criado_em >= date_trunc('month', now()) limit 1`,
    [alerta.contaId, alerta.tipo],
  );
  if (rows.length) return false;
  await alertar(alerta);
  return true;
}

/**
 * Lote de cupons acabando. Nao repete no mesmo dia para a mesma loja: o lote
 * cai a cada lead, e um alerta por lead viraria ruido no sino e no e-mail.
 * A deduplicacao olha a conexao porque uma conta pode ter mais de uma loja
 * na plataforma que trabalha com lote.
 */
export async function alertarLoteBaixo({ contaId, conexaoId, mensagem, dados = {} }) {
  const { rows } = await consultar(
    `select 1 from alertas
      where conta_id = $1 and tipo = 'lote_baixo'
        and dados->>'conexao_id' = $2
        and criado_em >= now() - interval '1 day'
      limit 1`,
    [contaId, String(conexaoId)],
  );
  if (rows.length) return false;
  await alertar({
    contaId, tipo: 'lote_baixo', gravidade: 'aviso', mensagem,
    dados: { ...dados, conexao_id: conexaoId },
  });
  return true;
}

/**
 * Contador por janela em banco, e nao em memoria, porque o limite precisa
 * valer com mais de um processo e sobreviver a restart. A janela vira parte
 * da chave primaria, entao contar e um unico insert.
 */
export async function consumirLimite(chaveBruta, janelaSegundos, teto) {
  // A chave entra na chave primaria da tabela. Sem teto de tamanho, quem
  // manda chave de loja gigante enche o indice de lixo e, passado o limite do
  // btree, a rota passa a devolver 500 em vez de 429.
  const chave = String(chaveBruta).slice(0, 120);
  const janela = Math.floor(Date.now() / 1000 / janelaSegundos);
  const { rows } = await consultar(
    `insert into limites (chave, janela, contagem) values ($1, $2, 1)
     on conflict (chave, janela) do update set contagem = limites.contagem + 1
     returning contagem`,
    [chave, janela],
  );
  return rows[0].contagem <= teto;
}

export async function limparLimites() {
  const janela = Math.floor(Date.now() / 1000 / 60) - 120;
  await consultar(`delete from limites where janela < $1`, [janela]);
}

export async function cancelarCobranca(origem, idExterno) {
  await consultar(
    `update cobrancas set status = 'cancelada', atualizado_em = now()
      where origem = $1 and id_externo = $2`,
    [origem, idExterno],
  );
}

/**
 * Estorno e chargeback devolvem a cobranca para aberta com o vencimento
 * original, para a regua recomecar de onde estava e nao do zero.
 */
export async function reabrirCobranca(origem, idExterno) {
  await consultar(
    `update cobrancas set status = 'aberta', pago_em = null, atualizado_em = now()
      where origem = $1 and id_externo = $2`,
    [origem, idExterno],
  );
}

// --------------------------------------------------------------- operador ---

/** Visao geral do Captapp inteiro. So o operador chama. */
export async function resumoGeral() {
  const [contas, assinantes, atendimento, inadimplentes, leadsHoje, leadsMes, conexoes,
    cuponsFalhos, alertas] =
    await Promise.all([
      consultar(`select count(*)::int as n from contas`),
      consultar(`select plano, ciclo, count(*)::int as n from assinaturas where status = 'ativa' group by 1, 2`),
      // O Atende Ai nao tem linha em assinaturas: quem paga e quem esta com o
      // modulo ligado, e a faixa na conta e que diz quanto. Contar por aqui e
      // o unico jeito de a receita dele aparecer no Admin.
      consultar(`select coalesce(faixa_atendimento, 'essencial') as faixa, count(*)::int as n
                   from contas where modulo_atendimento = true group by 1 order by 1`),
      consultar(`select count(distinct conta_id)::int as n from cobrancas where status = 'aberta' and vence_em < current_date`),
      consultar(`select count(*)::int as n from leads where criado_em >= current_date`),
      consultar(`select count(*)::int as n from leads where criado_em >= date_trunc('month', now())`),
      consultar(`select plataforma, modo_instalacao, count(*)::int as n from conexoes group by 1, 2 order by 1, 2`),
      consultar(`select count(*)::int as n from cupons where status = 'falhou' and criado_em >= current_date`),
      consultar(`select count(*)::int as n from alertas where resolvido = false`),
    ]);
  return {
    contas: contas.rows[0].n,
    assinantes: assinantes.rows,
    atendimento: atendimento.rows,
    inadimplentes: inadimplentes.rows[0].n,
    leadsHoje: leadsHoje.rows[0].n,
    leadsMes: leadsMes.rows[0].n,
    conexoes: conexoes.rows,
    cuponsFalhosHoje: cuponsFalhos.rows[0].n,
    alertasAbertos: alertas.rows[0].n,
  };
}

export async function listarContas() {
  const { rows } = await consultar(
    `select c.id, c.nome, c.email, c.criado_em,
            c.modulo_atendimento, c.faixa_atendimento, c.numero_atendimento, c.numero_solicitado,
            c.whatsapp_phone_id, c.modulo_capta, c.atendimento_cortesia_ate,
            a.plano, a.ciclo, a.origem,
            (select count(*)::int from leads l where l.conta_id = c.id
               and l.criado_em >= date_trunc('month', now())) as leads_mes,
            (select count(*)::int from leads l where l.conta_id = c.id) as leads_total,
            (select max(criado_em) from leads l where l.conta_id = c.id) as ultimo_lead,
            (select count(*)::int from conexoes x where x.conta_id = c.id) as conexoes,
            (select min(vence_em) from cobrancas b where b.conta_id = c.id
               and b.status = 'aberta' and b.vence_em < current_date) as vencida_desde
       from contas c
       left join assinaturas a on a.conta_id = c.id and a.status = 'ativa'
      order by c.criado_em desc`,
  );
  return rows;
}

// ---------------------------------------------------- atendimentos do zap ---

const ESTADOS_ATENDIMENTO = ['ia', 'humano', 'fechado'];

export function ehEstadoAtendimento(estado) {
  return ESTADOS_ATENDIMENTO.includes(String(estado));
}

/**
 * Guarda uma fala e devolve o atendimento como ele ficou.
 *
 * Quem chama e o agente, por rota interna, a cada mensagem que entra ou sai.
 * O upsert pela chave (conta, cliente) e o que mantem uma conversa por
 * cliente em vez de um card novo por mensagem.
 *
 * Assumido pelo lojista, o estado nao muda: mensagem nova nao pode arrancar
 * a conversa da mao de quem esta atendendo.
 *
 * Fechado e diferente. Fechado quer dizer "este assunto acabou", e nao "nunca
 * mais fale com esta pessoa": quando o mesmo cliente escreve de novo, uma
 * semana depois, e um assunto novo. Sem reabrir, a loja ficaria muda para ele
 * para sempre, e ninguem perceberia, porque a conversa nem apareceria como
 * esperando resposta.
 */
export async function registrarFala(contaId, { cliente, nome = null, direcao, texto }) {
  const numero = numeroCanonico(cliente);
  if (!numero) return null;
  const fala = String(texto ?? '').trim().slice(0, 4000);
  if (!fala) return null;
  const lado = ['cliente', 'agente', 'humano'].includes(direcao) ? direcao : 'cliente';

  const { rows } = await consultar(
    `insert into atendimentos (conta_id, cliente, nome, ultima_fala, ultima_em, falas)
          values ($1, $2, nullif($3, ''), $4, now(), 1)
     on conflict (conta_id, cliente) do update
        set ultima_fala = excluded.ultima_fala,
            ultima_em = now(),
            falas = atendimentos.falas + 1,
            nome = coalesce(nullif($3, ''), atendimentos.nome),
            estado = case
              when atendimentos.estado = 'fechado' and $5 = 'cliente' then 'ia'
              else atendimentos.estado
            end
      returning *`,
    [contaId, numero, String(nome ?? '').trim().slice(0, 120), fala, lado],
  );
  const atend = rows[0];
  await consultar(
    `insert into atendimento_falas (atendimento_id, conta_id, direcao, texto)
          values ($1, $2, $3, $4)`,
    [atend.id, contaId, lado, fala],
  );
  return atend;
}

export async function listarAtendimentos(contaId, { limite = 60 } = {}) {
  const { rows } = await consultar(
    `select id, cliente, nome, estado, ultima_fala, ultima_em, falas, aberto_em, assumido_em
       from atendimentos
      where conta_id = $1
      order by ultima_em desc
      limit $2`,
    [contaId, Math.min(Math.max(Number(limite) || 60, 1), 200)],
  );
  return rows;
}

/**
 * Um atendimento com as falas dele.
 *
 * O conta_id entra no where, e nao numa conferencia depois: id de URL nunca
 * e autorizacao, e aqui o id vem da tela de uma conta que pode nao ser a
 * dona da conversa.
 */
export async function atendimentoComFalas(contaId, id) {
  const { rows } = await consultar(
    `select id, cliente, nome, estado, ultima_fala, ultima_em, falas, aberto_em, assumido_em
       from atendimentos where conta_id = $1 and id = $2`,
    [contaId, id],
  );
  if (!rows[0]) return null;
  const falas = await consultar(
    `select id, direcao, texto, criado_em
       from atendimento_falas
      where conta_id = $1 and atendimento_id = $2
      order by criado_em asc
      limit 400`,
    [contaId, id],
  );
  return { ...rows[0], falas: falas.rows };
}

export async function definirEstadoAtendimento(contaId, id, estado) {
  if (!ehEstadoAtendimento(estado)) return null;
  const { rows } = await consultar(
    `update atendimentos
        set estado = $3,
            assumido_em = case when $3 = 'humano' then now() else null end
      where conta_id = $1 and id = $2
      returning id, estado, assumido_em`,
    [contaId, id, estado],
  );
  return rows[0] || null;
}

/** Quantos atendimentos esperam o lojista. Vai no Resumo. */
export async function contarAtendimentos(contaId) {
  const { rows } = await consultar(
    `select count(*)::int as total,
            count(*) filter (where estado = 'humano')::int as comigo,
            count(*) filter (where ultima_em >= current_date)::int as hoje
       from atendimentos where conta_id = $1`,
    [contaId],
  );
  return rows[0];
}

/**
 * Guarda a assinatura do Atende Ai da conta.
 *
 * A faixa vem junto porque e ela que define o preco: gravar as duas na mesma
 * transacao evita a conta ficar com faixa Escala na tela e assinatura de
 * Essencial no Asaas.
 */
export async function definirCobrancaAtendimento(contaId, { faixa, ciclo, assinaturaExterna }) {
  const { rows } = await consultar(
    `update contas
        set faixa_atendimento = $2,
            ciclo_atendimento = $3,
            assinatura_atendimento = $4,
            atualizado_em = now()
      where id = $1
      returning id, faixa_atendimento, ciclo_atendimento, assinatura_atendimento`,
    [contaId, faixa, ciclo, assinaturaExterna],
  );
  return rows[0] || null;
}

export async function jaCobrouAtivacao(contaId) {
  const { rows } = await consultar(
    `select 1 from cobrancas where conta_id = $1 and tipo = 'ativacao' limit 1`,
    [contaId],
  );
  return rows.length > 0;
}

/** As contas com o Atende Ai ligado e cliente no Asaas. Usada pelo fecho do mes. */
export async function contasComAtendimentoCobravel() {
  const { rows } = await consultar(
    `select id, nome, faixa_atendimento, cliente_externo
       from contas
      where modulo_atendimento = true and cliente_externo is not null`,
  );
  return rows;
}

export async function consumoDoMesDaConta(contaId, competencia) {
  const { rows } = await consultar(
    `select conta_id, competencia, enviadas, excedente_cobrado
       from consumo_atendimento where conta_id = $1 and competencia = $2`,
    [contaId, competencia],
  );
  return rows[0] || null;
}

export async function marcarExcedenteCobrado(contaId, competencia) {
  await consultar(
    `update consumo_atendimento set excedente_cobrado = true, atualizado_em = now()
      where conta_id = $1 and competencia = $2`,
    [contaId, competencia],
  );
}

/** Enfileira uma resposta escrita no painel. Quem envia e o agente. */
export async function enfileirarSaida(contaId, atendimentoId, texto) {
  const fala = String(texto ?? '').trim().slice(0, 4000);
  if (!fala) return null;
  const dono = await consultar(
    `select id from atendimentos where conta_id = $1 and id = $2`,
    [contaId, atendimentoId],
  );
  if (!dono.rows[0]) return null;
  const { rows } = await consultar(
    `insert into atendimento_saida (conta_id, atendimento_id, texto)
          values ($1, $2, $3) returning id, texto, criado_em`,
    [contaId, atendimentoId, fala],
  );
  return rows[0];
}

export async function filaDaConversa(contaId, atendimentoId) {
  const { rows } = await consultar(
    `select id, texto, criado_em from atendimento_saida
      where conta_id = $1 and atendimento_id = $2 and entregue_em is null
      order by criado_em asc`,
    [contaId, atendimentoId],
  );
  return rows;
}

/** O que o agente tem para enviar. Mais antigo primeiro. */
export async function saidaPendente(contaId, limite = 20) {
  const { rows } = await consultar(
    `select s.id, s.texto, s.criado_em, s.atendimento_id, a.cliente
       from atendimento_saida s join atendimentos a on a.id = s.atendimento_id
      where s.conta_id = $1 and s.entregue_em is null
      order by s.criado_em asc
      limit $2`,
    [contaId, Math.min(Math.max(Number(limite) || 20, 1), 100)],
  );
  return rows;
}

export async function marcarSaidaEntregue(contaId, id) {
  const { rows } = await consultar(
    `update atendimento_saida set entregue_em = now()
      where conta_id = $1 and id = $2 and entregue_em is null
      returning id, atendimento_id, texto`,
    [contaId, id],
  );
  return rows[0] || null;
}

/**
 * O que o agente ja reportou desta conta, e quando.
 *
 * Serve para responder "mandei mensagem e nao aconteceu nada": se nunca
 * chegou fala nem consumo, o agente nao esta chamando a gente, e o problema
 * nao esta no painel.
 */
export async function ultimoSinalDoAgente(contaId) {
  const { rows } = await consultar(
    `select
       (select max(criado_em) from atendimento_falas where conta_id = $1) as ultima_fala,
       (select max(atualizado_em) from consumo_atendimento where conta_id = $1) as ultimo_consumo,
       (select count(*)::int from atendimentos where conta_id = $1) as conversas`,
    [contaId],
  );
  return rows[0];
}

/** A conta que informou este numero e ainda espera confirmacao. */
export async function contaComNumeroSolicitado(numero) {
  const alvo = numeroCanonico(numero);
  if (!alvo) return null;
  const { rows } = await consultar(
    `select id, nome from contas where numero_solicitado = $1 limit 1`,
    [alvo],
  );
  return rows[0] || null;
}

// ------------------------------------------------- credenciais do whatsapp ---

/**
 * Guarda o numero da loja dentro da Meta e o token que fala por ela.
 *
 * O token vai cifrado. Ele manda mensagem em nome da loja: vazado, alguem
 * conversa com os clientes dela. O phone_id nao e segredo, e por ele que a
 * mensagem que chega vira conta.
 *
 * Token vazio nao apaga o que ja esta la: a tela manda o campo em branco
 * quando o operador so quis trocar o phone_id, e apagar ali tiraria a loja
 * do ar sem ninguem pedir.
 */
export async function definirWhatsapp(contaId, { phoneId, token }) {
  const id = String(phoneId ?? '').trim().slice(0, 64) || null;
  const cifrado = token ? cifrar(String(token)) : null;
  const { rows } = await consultar(
    `update contas
        set whatsapp_phone_id = $2,
            whatsapp_token = coalesce($3, whatsapp_token),
            atualizado_em = now()
      where id = $1
      returning id, whatsapp_phone_id, (whatsapp_token is not null) as tem_token`,
    [contaId, id, cifrado],
  );
  return rows[0] || null;
}

export async function contaPorPhoneId(phoneId) {
  const id = String(phoneId ?? '').trim();
  if (!id) return null;
  const { rows } = await consultar(
    `select id, nome, modulo_atendimento, faixa_atendimento, atendimento_pausado,
            atendimento_recado, whatsapp_phone_id, whatsapp_token
       from contas where whatsapp_phone_id = $1`,
    [id],
  );
  return rows[0] || null;
}

/** O token em claro, so no momento de mandar a mensagem. Nunca sai em json. */
export function tokenDoWhatsapp(conta) {
  if (!conta?.whatsapp_token) return null;
  try {
    return decifrar(conta.whatsapp_token);
  } catch {
    log.erro('whatsapp.token_ilegivel', { conta_id: conta.id });
    return null;
  }
}

/**
 * Primeira vez que esta mensagem aparece? A Meta reenvia o mesmo evento
 * quando acha que a entrega falhou, e sem isto o cliente receberia a mesma
 * resposta duas vezes, com a loja pagando as duas.
 */
export async function primeiraVezQueVejo(contaId, mensagemId) {
  if (!mensagemId) return true;
  const { rows } = await consultar(
    `insert into whatsapp_vistas (conta_id, mensagem_id) values ($1, $2)
     on conflict do nothing returning mensagem_id`,
    [contaId, String(mensagemId).slice(0, 200)],
  );
  return rows.length > 0;
}

export async function limparVistas() {
  await consultar(`delete from whatsapp_vistas where visto_em < now() - interval '7 days'`);
}

/** As ultimas falas de uma conversa, para o agente ter contexto. */
export async function falasDaConversa(contaId, atendimentoId, limite = 12) {
  const { rows } = await consultar(
    `select direcao, texto, criado_em from atendimento_falas
      where conta_id = $1 and atendimento_id = $2
      order by criado_em desc limit $3`,
    [contaId, atendimentoId, Math.min(Math.max(Number(limite) || 12, 1), 40)],
  );
  return rows.reverse();
}

/**
 * Marca a conta como ativada, e diz se foi agora.
 *
 * Devolve linha so na primeira vez. E isso que torna o aviso de ativacao um
 * aviso, e nao um lembrete que chega toda vez que o lojista mexe na base.
 */
export async function marcarAtivada(contaId) {
  const { rows } = await consultar(
    `update contas set ativada_em = now()
      where id = $1 and ativada_em is null
      returning id, nome, email, numero_atendimento, numero_solicitado`,
    [contaId],
  );
  return rows[0] || null;
}

/**
 * As conversas em que o cliente falou por ultimo e o lojista nao voltou.
 *
 * So as que ele mesmo assumiu: nas outras quem responde e o agente, e nao ha
 * ninguem esperando. A ultima fala precisa ser do cliente, senao avisariamos
 * logo depois de o lojista ter respondido.
 */
export async function conversasEsperandoLojista(minutos = 15) {
  const { rows } = await consultar(
    `select a.id, a.conta_id, a.cliente, a.nome, a.ultima_fala, a.ultima_em,
            c.nome as conta_nome, c.email, c.email_aviso
       from atendimentos a
       join contas c on c.id = a.conta_id
      where a.estado = 'humano'
        and c.modulo_atendimento = true
        and a.ultima_em < now() - make_interval(mins => $1)
        and a.ultima_em > now() - interval '2 days'
        and (a.avisado_em is null or a.avisado_em < a.ultima_em)
        and (select f.direcao from atendimento_falas f
              where f.atendimento_id = a.id
              order by f.criado_em desc limit 1) = 'cliente'
      limit 100`,
    [Math.max(1, Number(minutos) || 15)],
  );
  return rows;
}

export async function marcarConversaAvisada(contaId, id) {
  await consultar(
    `update atendimentos set avisado_em = now() where conta_id = $1 and id = $2`,
    [contaId, id],
  );
}

/**
 * As contas que ainda nao receberam o resumo desta semana.
 *
 * O corte de seis dias, e nao de sete, e para o reinicio do processo nao
 * atrasar o envio para a semana seguinte: a tarefa so roda com o servidor de
 * pe, e deploy no dia do envio aconteceria.
 */
export async function contasParaRelatorio() {
  const { rows } = await consultar(
    `select id, nome, email, email_aviso, modulo_atendimento,
            (select count(*)::int from conexoes x where x.conta_id = c.id) as conexoes
       from contas c
      where relatorio_semanal = true
        and (relatorio_em is null or relatorio_em < now() - interval '6 days')
      limit 200`,
  );
  return rows;
}

export async function marcarRelatorioEnviado(contaId) {
  await consultar(`update contas set relatorio_em = now() where id = $1`, [contaId]);
}

/** O lojista pede uma faixa. Quem troca de verdade e o operador, ao cobrar. */
export async function pedirFaixa(contaId, faixa) {
  const { rows } = await consultar(
    `update contas set faixa_solicitada = $2, atualizado_em = now()
      where id = $1 returning faixa_atendimento, faixa_solicitada`,
    [contaId, faixa],
  );
  return rows[0] || null;
}

/**
 * Libera o Atende Ai como cortesia ate uma data.
 *
 * Dias zero ou negativo tira a cortesia, em vez de gravar uma data no
 * passado: "sem cortesia" e um estado, nao uma data vencida.
 */
export async function definirCortesiaAtendimento(contaId, dias) {
  const n = Math.trunc(Number(dias) || 0);
  const { rows } = await consultar(
    n > 0
      ? `update contas set atendimento_cortesia_ate = (current_date + $2::int),
                atualizado_em = now()
          where id = $1 returning id, nome, atendimento_cortesia_ate`
      : `update contas set atendimento_cortesia_ate = null, atualizado_em = now()
          where id = $1 returning id, nome, atendimento_cortesia_ate`,
    n > 0 ? [contaId, n] : [contaId],
  );
  return rows[0] || null;
}

/** As cortesias que venceram e ainda nao foram avisadas. Vai para a tarefa. */
export async function cortesiasVencidas() {
  const { rows } = await consultar(
    `select id, nome, faixa_atendimento, atendimento_cortesia_ate
       from contas
      where modulo_atendimento = true
        and atendimento_cortesia_ate is not null
        and atendimento_cortesia_ate < current_date
      limit 100`,
  );
  return rows;
}
