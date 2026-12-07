# Referências oficiais do Resend — Central de E-mail

- `email.received` envia metadados; corpo, cabeçalhos e anexos devem ser buscados pela API Receiving: https://resend.com/docs/webhooks/emails/received
- A assinatura deve ser validada com o corpo bruto e os cabeçalhos `svix-id`, `svix-timestamp` e `svix-signature`: https://resend.com/docs/webhooks/verify-webhooks-requests
- Receiving em domínio próprio exige habilitar Receiving e publicar o MX exibido no painel do Resend; a documentação recomenda subdomínio quando já existem MX ativos: https://resend.com/docs/dashboard/receiving/custom-domains
- Respostas em threads usam `In-Reply-To` e `References`: https://resend.com/docs/dashboard/receiving/reply-to-emails
- O envio suporta `reply_to`, `cc`, `bcc`, `headers` e `Idempotency-Key`; anexos podem ser Base64: https://resend.com/docs/api-reference/emails/send-email
- O conteúdo completo de e-mails recebidos inclui HTML, texto e headers e deve ser recuperado após o webhook: https://resend.com/docs/dashboard/receiving/get-email-content

## Decisões de segurança

O endpoint Inbound persiste primeiro o evento idempotente, valida a assinatura no corpo bruto e rejeita timestamps fora da janela configurada. O processamento de conteúdo é feito somente quando `RESEND_API_KEY` e `RESEND_WEBHOOK_SECRET` estão configurados. Nenhum registro DNS ou webhook de produção é criado pelo código.
