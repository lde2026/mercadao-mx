import test from 'node:test';
import assert from 'node:assert/strict';
import { prepararBanco, contaDeTeste } from './ajuda.js';

process.env.NODE_ENV = 'test';
process.env.OPERADOR_EMAILS = 'contato@lojadoecommerce.com.br';

/*
 * A conta de demonstracao.
 *
 * Ela e aberta na frente de um cliente, entao tem que estar completa: base
 * pronta, conversa em cada estado que a tela sabe mostrar e medidor andando.
 * E ela e refeita do zero toda vez, o que significa apagar: o que se prova
 * aqui e que o apagamento nao passa dos limites dela.
 */

const { pool, consultar } = await import('../src/db.js');
await prepararBanco();
const repo = await import('../src/repositorio.js');
const atendimento = await import('../src/atendimento.js');
const demonstracao = await import('../src/demonstracao.js');
const { app } = await import('../src/server.js');

const servidor = app.listen(0);
const base = `http://127.0.0.1:${servidor.address().port}`;

async function logar(email) {
  const r = await fetch(`${base}/api/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, senha: 'senha-de-teste-123' }),
  });
  assert.equal(r.status, 200, `login de ${email} falhou`);
  return r.headers.get('set-cookie').split(';')[0];
}

const operador = await contaDeTeste('Loja do E-commerce', 'contato@lojadoecommerce.com.br');
const lojista = await contaDeTeste('Cliente de Verdade', 'cliente@teste.local');
const cookieOperador = await logar('contato@lojadoecommerce.com.br');
const cookieLojista = await logar('cliente@teste.local');

// Uma conta de verdade com conversa, para provar que a demonstracao nao a toca.
await consultar('update contas set modulo_atendimento = true where id = $1', [lojista.id]);
await repo.registrarFala(lojista.id, {
  cliente: '41988887777', direcao: 'cliente', texto: 'Conversa de um cliente de verdade',
});

test('a demonstracao nasce completa: base pronta, conversas e medidor', async () => {
  const pronta = await demonstracao.montar();
  assert.equal(pronta.email, demonstracao.EMAIL_DEMO);
  assert.ok(pronta.senha && pronta.senha.length >= 10, 'a senha sai uma vez e e sorteada');

  const linha = await atendimento.base(pronta.id);
  const conteudo = atendimento.conteudo(linha);
  assert.equal(atendimento.faltaNaBase(conteudo).pronta, true,
    'painel aberto numa reuniao nao pode dizer que falta base');
  assert.equal(conteudo.nomeLoja, 'Lumi Casa');

  const conversas = await repo.listarAtendimentos(pronta.id);
  assert.equal(conversas.length, 5);
  const estados = conversas.map((c) => c.estado);
  assert.ok(estados.includes('ia'));
  assert.ok(estados.includes('humano'), 'precisa de uma esperando o lojista');
  assert.ok(estados.includes('fechado'));

  const consumo = await atendimento.consumoDoMes(pronta.id);
  assert.equal(consumo.enviadas, 1840, 'o medidor precisa estar andando');

  const conta = await repo.buscarConta(pronta.id);
  assert.equal(conta.modulo_atendimento, true);
  assert.ok(conta.numero_atendimento, 'a tela tem que mostrar numero conectado');
});

test('montar de novo recomeca do zero, sem acumular', async () => {
  const antes = await demonstracao.montar();
  const conversasAntes = await repo.listarAtendimentos(antes.id);

  const depois = await demonstracao.montar();
  assert.equal(depois.id, antes.id, 'e sempre a mesma conta, nao uma por reuniao');
  assert.notEqual(depois.senha, antes.senha, 'senha nova a cada montagem');

  const conversasDepois = await repo.listarAtendimentos(depois.id);
  assert.equal(conversasDepois.length, conversasAntes.length,
    'a conversa da reuniao passada nao pode sobrar somada com a nova');

  const consumo = await atendimento.consumoDoMes(depois.id);
  assert.equal(consumo.enviadas, 1840, 'o medidor recomeca, nao dobra');
});

test('montar a demonstracao nao encosta na conta de um cliente de verdade', async () => {
  await demonstracao.montar();
  const dele = await repo.listarAtendimentos(lojista.id);
  assert.equal(dele.length, 1, 'a conversa de um cliente de verdade continua la');
  assert.equal(dele[0].ultima_fala, 'Conversa de um cliente de verdade');
});

test('so o operador monta a demonstracao', async () => {
  const dele = await fetch(`${base}/api/admin/demonstracao`, {
    method: 'POST', headers: { Cookie: cookieLojista },
  });
  assert.equal(dele.status, 403);

  const meu = await fetch(`${base}/api/admin/demonstracao`, {
    method: 'POST', headers: { Cookie: cookieOperador },
  });
  assert.equal(meu.status, 200);
  const corpo = await meu.json();
  assert.equal(corpo.email, demonstracao.EMAIL_DEMO);
  assert.ok(corpo.senha);
});

test.after(async () => {
  servidor.close();
  await pool.end();
});
