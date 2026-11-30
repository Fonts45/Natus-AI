# Integração do Natus com o WhatsApp

O app **Natus** já aparece no painel da Meta com o caso de uso de WhatsApp e um número de teste. O servidor local já inclui a rota `/webhook` e valida o número oficial **+55 24 99261-2870** antes de iniciar em produção. A configuração local `dados-locais/meta.local.env` guarda o token de verificação. Ainda faltam o endereço HTTPS definitivo e as credenciais do número oficial.

## Primeiro teste na Meta

- [ ] No app **Natus**, abra **Conectar no WhatsApp → Configuração básica → Etapa 1. Experimente**.
- [ ] Clique em **Gerar token**, selecione o número de teste como remetente e cadastre um WhatsApp que a equipe controla como destinatário. Valide esse destinatário se a Meta solicitar.
- [ ] Envie a mensagem de teste e responda pelo WhatsApp que a recebeu. Registre o resultado, o ID da conta do WhatsApp Business (WABA ID) e o ID do telefone de teste. O token temporário serve para o teste no painel da Meta.

O servidor atual do Natus aceita apenas o número oficial. O teste com o remetente fornecido pela Meta valida a configuração de teste da Cloud API. Uma resposta de texto livre pode ser enviada dentro da janela de atendimento de 24 horas aberta por uma mensagem do cliente. [Guia inicial da Meta](https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started).

## Ativar o número oficial

1. Na **Etapa 2. Configuração da produção**, confirme no Gerenciador do WhatsApp se **+55 24 99261-2870** aparece na conta da NVC. Registre o **Phone Number ID do número oficial**, distinto do WABA ID. Se a verificação seguir sem código, registre a tela e o canal de envio indicado pela Meta para diagnosticar a vinculação. Confirme a elegibilidade para coexistência se a equipe continuar atendendo pelo aplicativo WhatsApp Business. [Plataforma do WhatsApp Business](https://developers.facebook.com/documentation/business-messaging/whatsapp/overview/).
2. Em **Configurações do negócio → Usuários do sistema**, atribua ao usuário de integração o app Natus e a conta do WhatsApp Business. Gere o token de usuário do sistema para produção de acordo com o guia da Meta. O guia lista `business_management`, `whatsapp_business_messaging` e `whatsapp_business_management`. [Usuário do sistema e token de acesso](https://developers.facebook.com/documentation/business-messaging/whatsapp/get-started#step-5-create-a-system-user-and-generate-a-permanent-access-token).
3. Use [meta.example.env](meta.example.env) como modelo para `dados-locais/meta.local.env`. Preencha `META_PHONE_ID` com o ID oficial, `META_API_VERSION` com a versão usada pelo app, `META_TOKEN` com o token de produção e `META_APP_SECRET` com o segredo do app. Defina `META_VERIFY_TOKEN` como um valor próprio e use esse mesmo valor no campo de verificação do webhook na Meta. Guarde as credenciais no ambiente privado do servidor.
4. Rode o servidor Node.js do Natus atrás de HTTPS público e cadastre a URL do endpoint `/webhook` na Meta. A hospedagem estática do GitHub Pages serve a demonstração. O endpoint Node.js responde à verificação da Meta e valida a assinatura dos eventos. Assine o campo `messages` e vincule o app à WABA para receber os eventos dessa conta. Confira os requisitos de publicação mostrados pelo app. [Configurar webhooks](https://developers.facebook.com/docs/graph-api/webhooks/getting-started/) · [Aplicativos assinantes da WABA](https://developers.facebook.com/docs/graph-api/reference/whats-app-business-account/subscribed_apps/).
5. Use outro telefone da equipe para mandar uma mensagem ao número oficial. Confirme a chegada da conversa no painel, o envio da resposta automática e a resposta do atendente após assumir a conversa. Se houver coexistência habilitada, valide também uma resposta feita diretamente no WhatsApp Business.

## Verificar o endereço antes de ativar as mensagens

Com o Node.js 24, este comando roda somente a verificação de `/webhook` na porta configurada. Ele usa o mesmo token e o mesmo código de verificação do servidor de produção. A raiz e o painel ficam indisponíveis. Eventos recebidos por POST retornam 503 até que o servidor de produção assuma a rota.

```powershell
node --env-file=dados-locais/meta.local.env scripts/verificar-webhook.mjs
```

Para cadastrar o endereço definitivo na Meta, encaminhe a rota HTTPS pública `/webhook` para esse processo por meio de um proxy. No campo **Verificar token**, use o `META_VERIFY_TOKEN` do servidor. Depois de preencher as credenciais do telefone oficial, execute `server.mjs` no lugar do verificador, na mesma porta e com o mesmo token. O cadastro do callback permanece válido se o endereço público e o token forem mantidos.

## Rastreamento pela Nota Fiscal

Instale as dependências com `pnpm install --frozen-lockfile`. O Natus aceita o número da NF diretamente ou após a opção **4 · Acompanhar pedido**. No painel com login em modo de demonstração, simule a NF **6000** em **Rastreamento de teste** para obter uma resposta fictícia.

Em produção, configure `NATUS_TRACKING_WORKBOOK` para a planilha de envios da NVC e `NATUS_INVOICES_1`, `NATUS_INVOICES_2` e `NATUS_INVOICES_3` para as pastas fiscais dos três emissores. O Natus lê a aba **Envios**, confere a NF nos nomes dos PDFs e usa o CNPJ correspondente no rastreio. Se a mesma NF aparecer em mais de uma linha ou pasta de emissor, encaminha a consulta para a equipe. O serviço precisa de acesso somente leitura a essas fontes. Quando hospedar na nuvem, disponibilize os arquivos em armazenamento privado atualizado, acessível pelo serviço.

A consulta em tempo real da Jamef usa `NATUS_JAMEF_USER` e `NATUS_JAMEF_PASSWORD`. Configure os valores privados de uma conta autorizada no Portal Developers da Jamef. Para homologação, defina `NATUS_JAMEF_SANDBOX=1`. Em produção, a conta precisa estar habilitada pela Jamef para o CNPJ do emissor consultado. [Portal de integração da Jamef](https://developers.jamef.com.br/documentacao/4db4f35c-47b5-4dd0-8a7f-2273709a1043/rastreio-de-carga).

Se a transportadora estiver indisponível ou ainda precisar de integração, o Natus usa a **data de entrega já registrada no Excel** quando ela existe. Nos demais casos, a consulta vai para um atendente. A resposta automática usa apenas os dados necessários ao rastreio. Os nomes, endereços, CNPJs e comprovantes ficam fora da mensagem.
