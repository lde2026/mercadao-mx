import test from 'node:test';
import assert from 'node:assert/strict';
import { prepararBanco, contaDeTeste } from './ajuda.js';

process.env.NODE_ENV = 'test';
process.env.OPERADOR_EMAILS = 'contato@lojadoecommerce.com.br';

/*
 * A cortesia do Atende Ai.
 *
 * Ela e um combinado comercial, nao uma regra de acesso: quando vence, nada e
 * cortado, porque quem ficaria no vacuo e o cliente final da loja, que nao
 * tem nada a ver com a negociacao. O que ela precisa garantir e que ninguem
 * esqueca de comecar a cobrar.
 *
 * E ela e separada de teste_ate de proposito: aquele e o teste do Capta, e e
 * ele que a regua le para tirar o widget da loja.
 */

const { pool, consultar } = await import('../src/db.js');
await prepararBanco();
const repo = await import('../src/repositorio.js');
const tarefas = await import('../src/tarefas.js');
const { app } = await import('../src/server.js');

const servidor = app.listen(0);
const base = `http://127.0.0.1:${servidor.address().port}`;

const operador = await contaDeTeste('Loja do E-commerce', 'contato@lojadoecommerce.com.br');
const loja = await contaDeTeste('Lincoln Joias', 'lincoln@teste.local');
await consultar('update contas set modulo_atendimento = true where id = $1', [loja.id]);

const r = await fetch(`${base}/api/login`, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ email: 'contato@lojadoecommerce.com.br', senha: 'senha-de-teste-123' }),
});
const cookie = r.headers.get('set-cookie').split(';')[0];

async function liberar(dias) {
  const resp = await fetch(`${base}/api/admin/contas/${loja.id}/cortesia`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({ dias }),
  });
  return { status: resp.status, json: await resp.json().catch(() => null) };
}

test('sessenta dias de cortesia gravam a data, e zero tira', async () => {
  const deu = await liberar(60);
  assert.equal(deu.status, 200);

  const guardado = await consultar(
    `select atendimento_cortesia_ate, teste_ate from contas where id = $1`, [loja.id],
  );
  const ate = new Date(guardado.rows[0].atendimento_cortesia_ate);
  const dias = Math.round((ate - new Date()) / 86400000);
  assert.ok(dias >= 59 && dias <= 60, `esperava uns 60 dias, deu ${dias}`);

  const tirou = await liberar(0);
  assert.equal(tirou.json.cortesiaAte, null, 'zero e sem cortesia, nao data no passado');
});

test('a cortesia nao encosta no teste do Capta', async () => {
  const antes = await consultar(`select teste_ate from contas where id = $1`, [loja.id]);
  await liberar(60);
  const depois = await consultar(`select teste_ate from contas where id = $1`, [loja.id]);
  assert.deepEqual(depois.rows[0].teste_ate, antes.rows[0].teste_ate,
    'mexer na cortesia nao pode mexer no que tira o widget da loja');
});

test('cortesia vencida vira aviso, uma vez por mes', async () => {
  await consultar(
    `update contas set atendimento_cortesia_ate = current_date - 1 where id = $1`, [loja.id],
  );

  const vencidas = await repo.cortesiasVencidas();
  assert.equal(vencidas.length, 1);
  assert.equal(vencidas[0].id, loja.id);

  const primeira = await tarefas.avisarCortesiasVencidas();
  assert.equal(primeira.avisadas, 1);

  // A tarefa roda de seis em seis horas e a data fica vencida para sempre:
  // repetir o aviso viraria ruido que ninguem le.
  const segunda = await tarefas.avisarCortesiasVencidas();
  assert.equal(segunda.avisadas, 0);

  const alertas = await consultar(
    `select tipo from alertas where conta_id = $1`, [loja.id],
  );
  assert.equal(alertas.rows.filter((a) => a.tipo === 'cortesia_vencida').length, 1);
});

test('cortesia em dia nao vira aviso nenhum', async () => {
  await liberar(30);
  const vencidas = await repo.cortesiasVencidas();
  assert.equal(vencidas.length, 0);
});

test('dias fora da faixa sao recusados, e lojista nao libera cortesia', async () => {
  assert.equal((await liberar(-5)).status, 400);
  assert.equal((await liberar(400)).status, 400);

  const dele = await fetch(`${base}/api/admin/contas/${loja.id}/cortesia`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ dias: 60 }),
  });
  assert.equal(dele.status, 401, 'sem sessao nao se libera nada');
});

test.after(async () => {
  servidor.close();
  await pool.end();
});
