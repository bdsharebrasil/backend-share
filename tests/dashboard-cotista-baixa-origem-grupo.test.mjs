import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

const source = await readFile(new URL('../src/financeiro/dashboardCotistaRoutes.ts', import.meta.url), 'utf8');

test('dashboard cotista projeta grupo categoria e tipo caixa reais para rateio_despesas', () => {
  assert.match(source, /const grupoLancamentoExpr = schema\.get\('lancamentos'\)\?\.has\('grupo_categoria'\) \? 'l\.grupo_categoria' : "''"/);
  assert.match(source, /const grupoEnvioExpr = schema\.get\('envio_despesas'\)\?\.has\('grupo_categoria'\) \? 'e\.grupo_categoria' : "''"/);
  assert.match(source, /COALESCE\(NULLIF\(\$\{grupoLancamentoExpr\}, ''\), NULLIF\(\$\{grupoEnvioExpr\}, ''\), ''\) AS grupo_categoria/);
  assert.match(source, /COALESCE\(l\.tipo_caixa, e\.tipo_caixa, 'CLIENTE'\) AS tipo_caixa/);
  assert.match(source, /UPPER\(COALESCE\(\$\{grupoLancamentoExpr\}, \$\{grupoEnvioExpr\}, ''\)\) = 'CAIXA CLIENTE'/);
  assert.match(source, /UPPER\(COALESCE\(\$\{grupoEnvioExpr\}, ''\)\) = 'CAIXA CLIENTE'/);
});

test('dashboard cotista exclui registros de Caixa Share e não confunde autorização Share com reembolso', () => {
  assert.match(source, /filtrosLancamentos\.push\("UPPER\(COALESCE\(l\.tipo_caixa, ''\)\) <> 'SHARE'"\)/);
  assert.match(source, /filtrosCliente\.push\("UPPER\(COALESCE\(l\.tipo_caixa, e\.tipo_caixa, 'CLIENTE'\)\) <> 'SHARE'"\)/);
  assert.match(source, /const gruposCaixaShareOnly = "'DESPESAS REEMBOLSÁVEIS', 'DESPESAS REEMBOLSAVEIS', 'REEMBOLSOS ENTRADAS', 'DESPESAS EMPRESA', 'DESPESAS PARTICULARES'"/);
  assert.match(source, /filtrosLancamentos\.push\(`UPPER\(COALESCE\(\$\{grupoLancamentoExpr\}, ''\)\) NOT IN \(\$\{gruposCaixaShareOnly\}\)`\)/);
  assert.match(source, /filtrosCliente\.push\(`UPPER\(COALESCE\(\$\{grupoLancamentoExpr\}, \$\{grupoEnvioExpr\}, ''\)\) NOT IN \(\$\{gruposCaixaShareOnly\}\)`\)/);
  assert.doesNotMatch(source, /baixaShare:\s*Boolean\(/);
  assert.doesNotMatch(source, /podeDarBaixaShare/);
});
