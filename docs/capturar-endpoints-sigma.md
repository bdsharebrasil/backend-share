# Captura dos contratos SIGMA/PLN no DevTools

A integração está fail-closed. `src/routes/pln/sigma-client.ts` mantém todos os endereços como `null`; nenhuma URL, formato de login ou campo de resposta foi presumido. A integração não deve ser ativada até o contrato ser capturado e revisado. Não compartilhe senha, token, cookie de sessão ou HAR com credenciais.

## Preparação

1. Abra o SIGMA/PLN oficial no navegador e autentique manualmente com a conta autorizada.
2. Abra DevTools → **Network** antes de executar a ação que deseja capturar; habilite **Preserve log**.
3. Use filtros Fetch/XHR. Registre método, host/path, query string necessária, nomes de headers não sensíveis, estrutura do body com valores pessoais removidos e estrutura da resposta com valores pessoais removidos.
4. Não copie `Authorization`, cookies, `Set-Cookie`, tokens, senhas, identificadores pessoais ou dados de voo real para issue/chat. Para compartilhar, substitua todos os valores por placeholders e preserve apenas nomes/tipos.
5. Se aparecer gov.br, CAPTCHA, 2FA ou confirmação humana, pare; não automatize nem contorne essa etapa. O cliente deve reportar `SIGMA_EXIGE_2FA_OU_CAPTCHA`.

## Login

- Capture o request de login manual: método, URL, `Content-Type`, nomes dos campos do body (sem valores), e se a sessão é emitida em JSON, header `Set-Cookie` ou cookie de navegador.
- Identifique o nome e a localização do token/cookie na resposta, seu prazo de validade e como o SIGMA espera que seja enviado nas próximas chamadas.
- Capture também respostas sem autenticação, senha incorreta, sessão expirada e desafios interativos. Não grave valores de credencial/token.

## `getUserDetails` e `getAftnAddress`

- Na mesma sessão, encontre as chamadas que carregam o usuário e o endereço AFTN.
- Para cada uma, registre método/URL, headers necessários, body (se houver), resposta sanitizada e os campos que representam nome/assinatura, CANAC, telefone e endereço AFTN.
- Confirme se os dados são separados por perfil/conta, se expiram e se devem ser consultados a cada voo.

## Validar

- Edite/preencha um FPL de teste que não seja enviado. Capture a chamada `validateMessage`: método/URL, body sanitizado e resposta completa sanitizada.
- Identifique exatamente onde aparecem status `SUCCESS`/`WARNING`, warnings, mensagens de notificação, compliance modal, item 18 normalizado, `draftId` e habilitação do botão enviar.
- Registre se validação cria/atualiza draft e se repetir a mesma validação é segura.

## Enviar

- Só capture se a conta e o ambiente permitirem um teste explicitamente autorizado; o envio pode transmitir plano real à AFTN. Prefira ambiente oficial de homologação, se disponível, e confirme que não roteia para AFTN real.
- Se não houver homologação, não clique em enviar para descobrir o contrato. Solicite instruções oficiais ao administrador DECEA/SIGMA.
- Registre método/URL, body sanitizado e como a resposta indica protocolo/messageId, rejeição, timeout e processamento pendente. Confirme se há consulta de protocolo para reconciliar resultado incerto.

## Implementação após captura

Com os exemplos sanitizados, preencha somente `SIGMA_ENDPOINTS` e os parsers marcados TODO em `sigma-client.ts`/`routes.ts`; adicione fixtures sem dados pessoais, testes do contrato, e revisão de segurança. Nenhuma chamada é repetida automaticamente por padrão; só considere retry após comprovar idempotência, e envio nunca deve ser repetido automaticamente. Tokens/cookies não podem aparecer em logs/auditoria, e `PLN_ENVIO_HABILITADO` permanece `false` até autorização explícita para o teste real. A API do Worker fala diretamente com SIGMA/PLN; não adicione proxy de terceiros.

## Preparar o Worker sem habilitar envio

Na raiz de `backend-share`, aplique a migration ao D1 remoto do Worker:

```sh
pnpm exec wrangler d1 execute bd_sharebrasil --remote --file=migrations/20261215_pln_sigma.sql
```

Cadastre as credenciais globais interativamente como secrets do Worker (não as inclua em comandos, arquivos, `wrangler.toml`, frontend ou logs):

```sh
pnpm exec wrangler secret put SIGMA_USUARIO_KEY
pnpm exec wrangler secret put SIGMA_SENHA_KEY
```

Os comandos acima alteram recursos Cloudflare quando executados; este guia apenas os documenta. `PLN_ENVIO_HABILITADO` fica em `false` por padrão em `wrangler.toml`. Não o altere para `true` nem implante a integração até completar a captura dos contratos, revisão do usuário e autorização explícita para teste. As credenciais secretas, por si só, não ativam chamadas: URLs, métodos, construtores de request, parser de sessão e parsers de resposta permanecem TODO e o cliente falha fechado.
