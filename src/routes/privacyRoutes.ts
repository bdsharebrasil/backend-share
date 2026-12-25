import { Hono } from 'hono'

export const privacyRoutes = new Hono()

const privacyPolicyHtml = `<!doctype html>
<html lang="pt-BR">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <meta name="robots" content="index,follow" />
  <title>Política de Privacidade — Share Brasil</title>
  <style>
    :root { color-scheme: light; font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #172033; background: #f7f8fb; }
    body { max-width: 820px; margin: 0 auto; padding: 32px 20px 56px; line-height: 1.65; }
    main { background: #fff; border: 1px solid #e5e9f0; border-radius: 14px; padding: clamp(22px, 5vw, 48px); box-shadow: 0 8px 28px rgb(25 42 70 / 5%); }
    h1, h2 { color: #102a43; line-height: 1.25; }
    h1 { margin-top: 0; font-size: clamp(1.8rem, 4vw, 2.3rem); }
    h2 { margin-top: 2rem; font-size: 1.25rem; }
    p, li { color: #334155; }
    li + li { margin-top: .55rem; }
    a { color: #0759a5; }
    .updated { color: #64748b; font-size: .95rem; }
    footer { margin-top: 2rem; padding-top: 1rem; border-top: 1px solid #e5e9f0; color: #64748b; font-size: .9rem; }
    @media (max-width: 480px) { body { padding: 14px 10px 32px; } main { border-radius: 10px; } }
  </style>
</head>
<body>
  <main>
    <h1>Política de Privacidade — Ecossistema Share Brasil</h1>
    <p class="updated"><strong>Última atualização:</strong> 25 de dezembro de 2026</p>
    <p>Esta Política aplica-se aos aplicativos e plataformas digitais operados pela Share Brasil no domínio <strong>sharebrasil.app</strong>, incluindo <strong>Trip Share</strong>, <strong>Gestão</strong>, <strong>Portal do Cliente / Cotistas</strong> e os demais módulos Share Brasil disponíveis nesse domínio.</p>
    <p>O tratamento de dados pessoais segue a Lei Geral de Proteção de Dados Pessoais (LGPD — Lei nº 13.709/2018). Os dados efetivamente tratados dependem do aplicativo usado, das funcionalidades acessadas e das informações fornecidas por você ou pela organização à qual sua conta está vinculada.</p>

    <h2>1. Dados que podem ser tratados</h2>
    <ul>
      <li><strong>Cadastro, login e acesso:</strong> nome, e-mail, telefone, identificador de login, dados necessários à autenticação, perfil, permissões, registros de sessão e histórico de acesso. Os dados de autenticação são usados para validar o acesso e proteger a conta.</li>
      <li><strong>Voos e escalas:</strong> registros e planos de voo, escalas e jornadas, horários, trechos, origem e destino, aeronave e matrícula, diário de bordo e informações operacionais associadas. Conforme a atividade, esses registros podem incluir dados de tripulantes, clientes ou passageiros fornecidos à plataforma.</li>
      <li><strong>Abastecimento, despesas e comprovantes:</strong> dados de abastecimentos, valores, datas, aeronaves e fornecedores, além de recibos, notas fiscais, comprovantes e relatórios de despesas. Documentos enviados podem ser processados por leitura automatizada (OCR) para extrair informações relevantes.</li>
      <li><strong>Informações financeiras de clientes e cotistas:</strong> participação e cotas, rateios, lançamentos, cobranças, pagamentos, reembolsos, saldos, movimentações e documentos financeiros relacionados à gestão da aeronave ou da conta.</li>
      <li><strong>Dados técnicos e de segurança:</strong> endereço IP, tipo de dispositivo e navegador, data e hora das solicitações e registros técnicos de operação, falhas e segurança.</li>
    </ul>
    <p>Ao inserir dados de outra pessoa, você deve ter autorização para fornecê-los e compartilhar esta Política com ela quando necessário.</p>

    <h2>2. Para que usamos os dados</h2>
    <ul>
      <li>Criar e proteger contas, autenticar usuários e aplicar permissões de acesso.</li>
      <li>Disponibilizar funções de planejamento, registro e gestão operacional de voos e aeronaves.</li>
      <li>Organizar comprovantes, despesas, cobranças, pagamentos, rateios e informações financeiras de cotistas.</li>
      <li>Manter a segurança, prevenir uso indevido, solucionar falhas e melhorar os aplicativos.</li>
      <li>Cumprir obrigações legais e regulatórias e atender solicitações de titulares e autoridades competentes.</li>
    </ul>
    <p>Conforme a situação, o tratamento pode se apoiar na execução de contrato ou de procedimentos relacionados, no cumprimento de obrigação legal ou regulatória, no exercício regular de direitos, no legítimo interesse ou no consentimento, quando aplicável.</p>

    <h2>3. Compartilhamento e armazenamento</h2>
    <p>Não vendemos dados pessoais. Podemos compartilhá-los, no limite necessário, com prestadores que apoiam hospedagem, autenticação, armazenamento, processamento de documentos, comunicação e segurança; com usuários autorizados da organização vinculada à conta; ou para cumprir obrigações legais e proteger direitos. Esses prestadores devem tratar os dados para os fins contratados e adotar medidas de proteção adequadas.</p>
    <p>Os dados são mantidos em sistemas digitais com controles de acesso e medidas técnicas e administrativas de segurança. O período de retenção depende da finalidade, de obrigações legais e da necessidade de manter registros para exercício de direitos. Depois disso, os dados são eliminados ou anonimizados quando permitido e tecnicamente viável.</p>

    <h2>4. Seus direitos</h2>
    <p>Nos termos da LGPD, você pode solicitar confirmação do tratamento, acesso, correção, anonimização, bloqueio ou eliminação de dados desnecessários ou tratados em desconformidade, informações sobre compartilhamentos, portabilidade quando aplicável e revogação do consentimento. Alguns dados podem precisar ser mantidos para cumprir obrigações legais ou resguardar direitos.</p>
    <p>Para exercer seus direitos ou fazer uma pergunta sobre esta Política, escreva para <a href="mailto:contato@share-brasil.com">contato@share-brasil.com</a>. Para proteger sua conta, poderemos solicitar informações para confirmar sua identidade.</p>

    <footer>Share Brasil · Política de Privacidade · <a href="https://sharebrasil.app">sharebrasil.app</a></footer>
  </main>
</body>
</html>`

privacyRoutes.get('/privacidade', (c) => {
  c.header('Cache-Control', 'public, max-age=3600')
  return c.html(privacyPolicyHtml)
})

privacyRoutes.get('/politica-de-privacidade', (c) => {
  c.header('Cache-Control', 'public, max-age=3600')
  return c.html(privacyPolicyHtml)
})
