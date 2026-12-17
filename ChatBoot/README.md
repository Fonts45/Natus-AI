# Natus · Atendimento Natu Vale

## Abrir no computador

Dê dois cliques em [`index.html`](index.html) na pasta `ChatBoot`. Ele abre a demonstração diretamente no navegador. Dá para testar a fila, os filtros, o histórico e o envio de mensagens fictícias. Ao recarregar, as conversas voltam aos dados de exemplo.

Para usar o painel com login, execute **Iniciar Natus.cmd** e abra o [painel de atendimento](http://127.0.0.1:8790/). O iniciador usa o Node.js 24 ou superior. Após reiniciar o computador, execute o iniciador novamente para ativar o painel. O log de inicialização fica em `dados-locais/natus-launcher.log`.

Para iniciar pelo PowerShell dentro de `ChatBoot`, use estes comandos com Node.js disponível no PATH.

```powershell
$env:NATUS_PORT = '8790'
node .\server.mjs --demo
```

Informe a senha da equipe para abrir o painel. A credencial fica em `dados-locais/natus-admin.local.json` como hash. Escolha uma conversa para simular mensagens do cliente, respostas pelo WhatsApp Business e o lembrete de 20 minutos.

## Organização da pasta

| Pasta | Conteúdo |
|---|---|
| `publicar/` | Demonstração estática com `index.html`, `css/`, `js/` e `assets/`. |
| `interface/` | Entrada de compatibilidade para quem abriu o `index.html` pelo caminho antigo. |
| `painel/` | Interface do painel com login, servida pelo Node.js. |
| `scripts/` | Script de inicialização usado pelo atalho do Windows. |
| `config/` | Modelo de configuração da Meta sem credenciais. |
| `dados-locais/` | Contas administrativas, bancos de dados, configuração local e log. A pasta é ignorada pelo Git. |

## Hospedar a demonstração

Envie o conteúdo de `publicar/` para a raiz da hospedagem estática. O `index.html` dessa pasta é a página inicial. Mantenha `css/`, `js/` e `assets/` ao lado dele.

O repositório `Fonts45/Natus-AI` usa um fluxo do GitHub Actions que publica a demonstração de `ChatBoot/publicar/` a cada mudança nessa pasta na branch `main`. [Fluxo de publicação](https://github.com/Fonts45/Natus-AI/actions/workflows/pages.yml) · [Demonstração hospedada](https://fonts45.github.io/Natus-AI/).

O painel com login e o webhook da Meta precisam do servidor Node.js. As credenciais e os dados de atendimento ficam em `dados-locais/`, fora de `publicar/`.

## Configuração com WhatsApp

### Respostas automáticas

Em **Configurar respostas → Mensagens automáticas**, edite as mensagens usadas nos fluxos do WhatsApp e o mínimo de peças personalizadas. Salve para aplicar à próxima mensagem do cliente. A aba **Perguntas abertas** permite acrescentar um fato público por linha para o modelo consultar.

O Natus responde perguntas cobertas pela base do site oficial. Para ampliar a cobertura, defina `NATUS_AI_MODEL` com o nome do modelo. Com Ollama local, o ChatBoot usa `http://127.0.0.1:11434/api/chat`. No Render, configure `NATUS_AI_URL` com o endereço HTTPS de um servidor que implemente a API do Ollama e `NATUS_AI_TOKEN` se o serviço exigir autenticação. O modelo seleciona fatos aprovados com confiança estimada de pelo menos 90%. Quando faltam dados para responder, o Natus mostra o menu clicável. As configurações são salvas em `natus.sqlite` ou `natus-demo-settings.sqlite`, conforme o ambiente.

No portfólio empresarial da NVC, confirme quem administra a conta que contém o número. Se o número estiver sob gestão do ChatPro, confirme a titularidade e se será preciso migrá-lo antes da troca. Confirme também a elegibilidade para usar o mesmo número no aplicativo WhatsApp Business e na API.

Para iniciar no Windows, copie `config/meta.example.env` para `dados-locais/meta.local.env` e preencha os dados no próprio computador. Antes de iniciar **Iniciar Natus WhatsApp.cmd**, encerre o processo local de demonstração ou configure outra porta nesse arquivo. Use um proxy HTTPS para o painel e o webhook.

O único número aceito pela integração é **+55 24 99261-2870**. Use o ID desse número no Gerenciador do WhatsApp. Ao iniciar, o ChatBoot verifica se o número retornado pela Meta corresponde ao número oficial.

Inicie o serviço sem `--demo` e configure estas variáveis no ambiente do serviço:

| Variável | Uso |
|---|---|
| `NATUS_ADMIN_CONFIG` | Objeto JSON privado com o identificador interno da equipe, o salt e o hash da senha do painel. |
| `NATUS_PORT` | Porta local. O padrão é 8787. |
| `META_API_VERSION` | Versão da Graph API usada pelo aplicativo da Meta. |
| `META_PHONE_ID` | ID do número +55 24 99261-2870 no WhatsApp Business. |
| `META_TOKEN` | Token com permissões para consultar o número e enviar mensagens. |
| `META_APP_SECRET` | Segredo do aplicativo para validar assinaturas do webhook. |
| `META_VERIFY_TOKEN` | Token definido pela NVC para verificar o webhook. |

Coloque o serviço atrás de um proxy HTTPS. Cadastre `/webhook` no aplicativo da Meta e assine `messages` e, para atendimento pelo aplicativo com o mesmo número, `smb_message_echoes`. Quando a coexistência e a sincronização da agenda forem autorizadas, assine também `smb_app_state_sync` para receber nomes salvos. O painel usa o nome salvo quando disponível, seguido pelo nome de perfil recebido com a mensagem e pelo número. Os eventos documentados da Meta não fornecem a foto de perfil do cliente. Confirme a configuração de coexistência e as mensagens de teste antes de usar o número em produção. Fora do Render, o servidor escuta em loopback. O painel usa cookies Secure fora da demonstração.

### Render

Configure um **Web Service** com diretório raiz `ChatBoot`, Node.js 24, build `npm install` e start `npm start`. No Render, o servidor usa a porta `PORT` e escuta em `0.0.0.0`. Fora do Render, o endereço padrão continua local.

Cadastre as cinco variáveis `META_*` da tabela no ambiente do serviço. Em `NATUS_ADMIN_CONFIG`, salve o conteúdo JSON de `dados-locais/natus-admin.local.json` como variável privada. Para preservar o SQLite entre deploys, monte um disco persistente e aponte `NATUS_DATA_DIR` para o caminho de montagem. Cadastre na Meta a URL HTTPS do serviço com `/webhook` ao final.

### Identificação de instituições da Rede Adventista

Em **Configurações → Instituições autorizadas**, cadastre o CNPJ completo, o nome, a mantenedora quando aplicável, o município e a UF. Marque **Aprovado** após conferir o vínculo da unidade ou mantenedora. O painel registra a data e a conta administrativa que salvou a decisão.

Em **Uniformes Escolares → Instituição da Rede** e **Uniforme da Equipe**, o Natus pede o nome e o CNPJ na própria conversa do WhatsApp. O contato do setor é enviado quando os dados correspondem a uma instituição aprovada no cadastro ou verificada em fonte oficial. O IPAE é reconhecido pelo CNPJ da filial informado no Diário Oficial do RJ. Nas duas primeiras tentativas com CNPJ inválido ou sem vínculo confirmado, o Natus pede uma correção. A terceira tentativa sem confirmação encaminha a conversa para a equipe. Se o cliente corrigir os dados antes da intervenção da equipe, o Natus pode retomar o fluxo. A equipe comercial verifica a representação institucional antes de fornecer informações restritas.

O CAIT (Colégio Adventista de Itaboraí) é reconhecido pelo CNPJ da filial conferido na Econodata e pelo cadastro da escola na Educação Adventista. Para outras filiais de mantenedoras documentadas pela Rede, o Natus consulta o CNPJ completo e confere a situação ativa, o nome da unidade e a atividade educacional. Se a consulta estiver indisponível, a tentativa fica disponível para reenvio sem contar como erro do cliente.

Por padrão, a consulta usa o serviço público Minha Receita. Para priorizar a API oficial da Econodata, configure `NATUS_ECONODATA_TOKEN` com uma chave de consulta da conta autorizada. A Econodata pode cobrar as consultas, e o serviço público fica disponível como alternativa. O cadastro aprovado fica no SQLite do Natus. Configure `NATUS_DATA_DIR` em armazenamento persistente para manter a base entre reinícios.

### Painel de expedição

Informe a senha do painel e clique em **Expedição**. O painel mostra os envios da aba `Envios`, com busca por NF, filtros por transportadora e situação e consulta à transportadora quando o emissor foi confirmado.

No Render, monte o disco persistente em `/var/data` e configure `NATUS_EXPEDITION_DIR=/var/data`. O Natus grava `expedicao.sqlite` nessa pasta e só recebe importações quando o armazenamento estiver disponível. No Windows, o padrão é `dados-locais`.

Em um computador com acesso à planilha e às três pastas fiscais, configure `NATUS_TRACKING_WORKBOOK` e `NATUS_INVOICES_1` a `NATUS_INVOICES_3` em `dados-locais/meta.local.env`. Execute os comandos a seguir a partir de `ChatBoot`.

```powershell
# Salva no banco local e prepara o arquivo que pode ser importado pelo painel.
node --env-file=dados-locais/meta.local.env scripts/sincronizar-rastreamento.mjs --salvar-local --export-expedicao
```

Use **Importar atualização** para enviar `dados-locais/natus-expedicao.json` ao painel. Uma atualização válida substitui a visão anterior em uma transação. A base guarda NF, transportadora, CNPJ emissor quando confirmado, data de envio, previsão e data de entrega. A planilha original e os PDFs ficam na rede da empresa.

Para sincronizar pelo computador da empresa, configure `NATUS_EXPEDITION_SYNC_URL` com a URL HTTPS do serviço e o mesmo `NATUS_EXPEDITION_SYNC_TOKEN` privado tanto no computador quanto no serviço hospedado. Agende o comando abaixo para rodar depois da atualização da planilha, em uma conta com acesso às pastas. O painel mostra a última atualização bem-sucedida e sinaliza quando a base tem mais de 24 horas. A versão atual do sincronizador também registra falhas de leitura ou envio enquanto consegue alcançar o Render.

```powershell
node --env-file=dados-locais/meta.local.env scripts/sincronizar-rastreamento.mjs --sincronizar
```

O histórico de produção fica em `dados-locais/natus.sqlite`. Mantenha o serviço em um processo contínuo para verificar os lembretes e inclua o banco no backup privado. Os anexos aparecem no histórico pelo tipo. Na opção 4, a equipe recebe os dados do cliente no painel para consultar o rastreamento.

