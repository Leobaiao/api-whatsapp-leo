# Gateway de WhatsApp (não oficial) — definições

> Nome provisório. Documento para o Leo construir. Autor: Tony Guarizo, 30/11/2026.
> Substitui o WuzAPI ("wazapp"), desligado no AltDesk em nov/2026, **e o GTI (uazapi)**, que é pago. Objetivo do Tony: não pagar mais por esse tipo de serviço.

---

## 1. Em uma frase

Um servidor próprio, no estilo Z-API, que conecta **vários números de WhatsApp ao mesmo tempo** (instâncias), lidos por QR code. Por API, ele **envia** texto, mídia, **botões** e listas, e **avisa por webhook** tudo o que chega.

## 2. Decisões já tomadas (não rediscutir)

**D0. Servidor próprio, não serviço pago.** O Tony não quer mais pagar GTI, Z-API ou similares. Quando o gateway estiver estável, os clientes do GTI migram para ele (seção 10.1) e o GTI é cancelado.


| # | Decisão | Por quê |
|---|---|---|
| D1 | **Produto separado**: repositório, banco e deploy próprios. O AltDesk fala com ele só pela API. | Regra da casa: produtos não compartilham código. Outros produtos (envios, Zernio) poderão usar o mesmo gateway. |
| D2 | **Node.js 20+ com TypeScript e Baileys** (WhiskeySockets, v7). | Mesma linguagem do AltDesk; é a biblioteca usada pela maioria das APIs brasileiras desse tipo. |
| D3 | **API parecida com a da Z-API** (mesmos nomes de rota e de campos sempre que possível). | Quem já integrou Z-API integra com o gateway sem esforço; a documentação deles serve de guia. |
| D4 | **Todo botão tem plano B em texto.** Se o botão falhar ou estiver desligado, sai a mesma mensagem com opções numeradas ("Responda 1, 2 ou 3"). A resposta "2" chega no webhook igual a um clique no botão 2. | Botões no WhatsApp não oficial **quebram a cada atualização do WhatsApp**. Até a Z-API avisa que funcionam "com instabilidade". O cliente final nunca pode ficar sem resposta. |
| D5 | **Limites de envio embutidos** (fila por número, intervalo aleatório, teto por hora e por dia, aquecimento de número novo). Ninguém desliga isso pela API. | Número não oficial que dispara rápido é banido. O banimento perde o número do cliente. |
| D6 | Sessões (chaves do WhatsApp) **no Postgres, criptografadas**, nunca em arquivo solto. | Sobrevivem a reinício e a troca de servidor; ninguém copia uma pasta e leva o WhatsApp do cliente. |
| D7 | **Não é ferramenta de disparo em massa para lista fria.** Uso: atendimento, avisos para quem é cliente, respostas a quem chamou. | Termos do WhatsApp + LGPD. A plataforma de envios em massa nova deve usar a API oficial (Zernio/Meta) para campanhas. |

## 3. Riscos que o Tony aceita ao usar não oficial

- **Banimento do número** a qualquer momento, mesmo com cuidado. Mitigação: limites (D5), aquecimento e um alerta ao primeiro sinal.
- **Quebra por atualização do WhatsApp:** já aconteceu em fev/2026, quando o WhatsApp passou a recusar a conexão "web" do Baileys e todo mundo teve de corrigir. Mitigação: versão do Baileys fixada, uma pessoa responsável por acompanhar as atualizações e testes automáticos diários (seção 12).
- **Botões instáveis:** mitigação D4.
- **Sem garantia da Meta:** para cliente que precisa de garantia existe o WhatsApp oficial (Zernio), que já está no AltDesk.

---

## 4. Arquitetura

```
             ┌────────────────── Gateway ──────────────────┐
AltDesk ──►  │  API HTTP (Express)                          │
outros   ──► │   ├─ Gerente de instâncias  ── N sockets Baileys ──► WhatsApp
             │   ├─ Fila de envio por instância (limites D5)│
             │   ├─ Despachante de webhooks (com repetição) │ ──► URL do cliente (AltDesk)
             │   └─ Postgres: instâncias, sessões, mensagens, fila, webhooks
             └──────────────────────────────────────────────┘
```

- **Um processo Node aguenta muitas instâncias.** Meta: 50 instâncias conectadas num servidor de 4 GB. Acima disso, rodar mais processos (*workers*). Cada instância pertence a um só worker por vez, com uma trava no banco que expira se o worker morrer: outro worker assume.
- **Banco:** Postgres 16, em container próprio (não usar o banco do AltDesk).
- **Mídia recebida:** pasta local com prazo de 30 dias (configurável) e link assinado no webhook. Fase 2: armazenamento S3.
- **Deploy:** Docker Compose no servidor da Locaweb atrás do Caddy, domínio sugerido `wa.altdesk.com.br` (teste: `wa-teste.altdesk.com.br`). Mesmo fluxo do AltDesk: branch `teste` → ambiente de teste; `main` → produção; segredos só em GitHub Secrets.
- **Baileys:** versão **fixada** no `package.json` (sem `^`). Tudo o que é "remendo" para botões fica em **um único arquivo** (`src/wa/interactive.ts`), para ser trocado sem mexer no resto.

## 5. Instâncias

### 5.1 Estados

| Estado | Significa | Vai para |
|---|---|---|
| `CREATED` | Criada, nunca conectou | `QR_PENDING` |
| `QR_PENDING` | Mostrando QR / código de pareamento | `CONNECTED`, `CREATED` (QR expirou 5×) |
| `CONNECTED` | Pronta para enviar e receber | `RECONNECTING`, `LOGGED_OUT`, `BANNED` |
| `RECONNECTING` | Caiu; tentando voltar (espera crescente: 2 s, 4 s, 8 s… até 5 min) | `CONNECTED`, `LOGGED_OUT` |
| `LOGGED_OUT` | O celular desconectou o aparelho, ou a sessão foi invalidada. Precisa de QR novo. | `QR_PENDING` |
| `BANNED` | O WhatsApp recusou o número (erro 401/403 de banimento) | — (avisar o dono) |
| `PAUSED` | Pausada por nós (manual ou por excesso de erros) | `CONNECTED` |

Toda mudança de estado gera o webhook `instance.status`.

### 5.2 Regras
- Cada instância tem `id` (uuid), `token` próprio (aleatório, 32 bytes), `name`, `webhookUrl`, `webhookSecret`, limites (seção 8) e o número conectado (preenchido ao conectar).
- **QR code** em texto e em imagem PNG base64; expira em 20 s e se renova sozinho até 5 vezes.
- **Código de pareamento** (8 letras) como alternativa ao QR, para quem só tem o celular.
- **Reinício do servidor:** todas as instâncias `CONNECTED` voltam sozinhas, sem QR.
- **Apagar instância:** desconecta, apaga a sessão e a fila. As mensagens guardadas ficam pelo prazo de retenção e depois são apagadas.

## 6. Autenticação

| Quem | Como | Pode |
|---|---|---|
| Administrador do gateway | Header `Admin-Token` (do GitHub Secrets) | Criar, listar e apagar instâncias; ver métricas |
| Cliente da instância | Rota `/instances/{id}/token/{token}/...` (igual Z-API) **e** header `Client-Token` da conta | Tudo da própria instância |

- Comparação de tokens em tempo constante; token girável (`POST .../rotate-token`).
- **Limite de chamadas na API:** 20 por segundo por instância e 100 por segundo por IP.
- Tokens nunca aparecem em log.

## 7. API

Base: `https://wa.altdesk.com.br`. Tudo em JSON; datas em ISO-8601 UTC; telefone sempre `DDI DDD NÚMERO`, só dígitos (`5511999999999`). Grupo: o id do grupo (`...@g.us`).

### 7.1 Administração (Admin-Token)

| Método e rota | Faz |
|---|---|
| `POST /admin/instances` | Cria instância. Corpo: `name`, `webhookUrl?`, `limits?` → devolve `id`, `token` |
| `GET /admin/instances` | Lista instâncias com estado, número, envios do dia e último erro |
| `DELETE /admin/instances/{id}` | Apaga (seção 5.2) |
| `POST /admin/instances/{id}/pause` / `resume` | Pausa ou retoma |
| `GET /admin/metrics` | Totais por instância: enviadas, entregues, falhas, fila |

### 7.2 Instância (prefixo `/instances/{id}/token/{token}`)

| Rota | Faz |
|---|---|
| `GET /status` | `{ status, connected, phone, since, queue }` |
| `GET /qr-code` | QR em texto; `GET /qr-code/image` → PNG base64 |
| `GET /phone-code/{telefone}` | Código de pareamento |
| `POST /restart` | Reconecta sem perder a sessão |
| `POST /disconnect` | Desconecta e apaga a sessão (exige QR depois) |
| `PUT /webhook` | `{ url, secret?, events? }` |
| `GET /queue` / `DELETE /queue` | Ver ou limpar a fila |

### 7.3 Envio de mensagens (mesmo prefixo)

Todas aceitam: `phone` (obrigatório), `delayMessage` (1–15 s, opcional), `messageId` para responder citando, e `clientRef` (seu id, que volta no webhook). Todas **entram na fila** e respondem na hora com `{ zaapId, messageId?, queued: true }`. O `messageId` do WhatsApp chega depois, pelo webhook `message.sent`.

| Rota | Corpo principal |
|---|---|
| `POST /send-text` | `message` |
| `POST /send-image` | `image` (URL ou base64), `caption?` |
| `POST /send-document` | `document` (URL/base64), `fileName`, `caption?` |
| `POST /send-audio` | `audio` (URL/base64), `ptt?` (true = áudio gravado; converter para OGG/Opus com ffmpeg) |
| `POST /send-video` | `video`, `caption?` |
| `POST /send-location` | `lat`, `lng`, `title?`, `address?` |
| `POST /send-contact` | `name`, `contactPhone` |
| `POST /send-reaction` | `messageId`, `reaction` (emoji; vazio remove) |
| `POST /send-button-list` | Botões de resposta (seção 7.4) |
| `POST /send-button-actions` | Botões de ação: link, ligar, copiar (seção 7.4) |
| `POST /send-option-list` | Lista de opções (seção 7.4) |
| `POST /read-message` | Marca como lida (`messageId`) |
| `GET /contacts/{telefone}/exists` | O número tem WhatsApp? |

### 7.4 Botões e listas (com o plano B da D4)

**Botões de resposta** — até 3:
```json
{ "phone": "5511999999999",
  "message": "Seu chamado #123 foi resolvido. Ficou tudo certo?",
  "footer": "AltDesk",
  "buttonList": { "buttons": [ {"id":"sim","label":"Sim, resolvido"}, {"id":"nao","label":"Não, reabrir"} ] },
  "fallback": "auto" }
```

**Botões de ação** — até 3, tipos `URL`, `CALL`, `COPY`:
```json
{ "phone": "5511999999999", "message": "Seu boleto está pronto.",
  "buttonActions": [ {"type":"URL","label":"Abrir boleto","url":"https://..."},
                     {"type":"COPY","label":"Copiar código","code":"34191.79001..."},
                     {"type":"CALL","label":"Falar conosco","phone":"5511973798041"} ],
  "fallback": "auto" }
```

**Lista de opções** — até 10 linhas em seções:
```json
{ "phone": "5511999999999", "message": "Escolha o assunto:", "buttonLabel": "Ver opções",
  "optionList": { "title": "Assuntos", "sections": [ { "title": "Suporte",
     "rows": [ {"id":"impressora","title":"Impressora","description":"Não imprime"},
               {"id":"rede","title":"Internet / rede"} ] } ] },
  "fallback": "auto" }
```

**Campo `fallback`:**

| Valor | Comportamento |
|---|---|
| `"auto"` (padrão) | Tenta o botão. Se o envio falhar, ou se os botões estiverem desligados para a instância (`buttonsEnabled=false`), manda o plano B. |
| `"always"` | Manda sempre o plano B (texto numerado) |
| `"never"` | Só botão; se falhar, devolve erro |

**Como é o plano B:**
```
Seu chamado #123 foi resolvido. Ficou tudo certo?

1 - Sim, resolvido
2 - Não, reabrir

Responda com o número.
```
- Para botões de ação: `Abrir boleto: https://...` · `Copiar código: 34191.79001...` · `Falar conosco: (11) 97379-8041`.
- **Mapa de resposta:** o gateway guarda, por 24 h, que nesta conversa "1" quer dizer `sim` e "2" quer dizer `nao`. Se o contato responder "1", "1 -", "um" ou o próprio texto da opção, o webhook chega como `button.reply` com `buttonId:"sim"`, igual a um clique.
- **Interruptor por instância:** `buttonsEnabled` (padrão `true`). Se o WhatsApp quebrar os botões de novo, desligamos num lugar só e tudo passa ao plano B, sem mudar o AltDesk.

## 8. Fila e limites contra banimento (D5)

Cada instância tem **uma fila própria**, que respeita a ordem: uma mensagem de cada vez por número.

| Limite | Padrão | Pode mudar? |
|---|---|---|
| Intervalo entre envios | aleatório entre **3 e 8 s** | Sim, entre 1 e 30 s |
| Máximo por minuto | 15 | Sim, até 30 |
| Máximo por hora | 200 | Sim, até 400 |
| Máximo por dia | 1.000 | Sim, até 2.000 |
| Para **conversa nova** (quem nunca falou com o número) | no máximo 50 por dia | Sim, até 150 |
| **Aquecimento** de número novo | 1º dia 20% do teto, subindo 20% ao dia até o 5º | Não |
| "Digitando…" antes de enviar | sim, de 1 a 3 s conforme o tamanho | Sim |

- Ao bater o teto, a mensagem **espera** na fila (não é descartada). O webhook `queue.throttled` avisa.
- **Parada de segurança:** com mais de 10% de erro nos últimos 50 envios, ou se o WhatsApp devolver sinais de restrição, a instância vai para `PAUSED` e o webhook avisa o dono.
- **Descadastro:** se o contato escrever SAIR, PARAR ou STOP, o número entra na lista de bloqueio da instância. Envio para ele devolve erro `OPTED_OUT`, exceto quando é resposta a uma mensagem que ele mandou nas últimas 24 h.

## 9. Webhooks

- `POST` na `webhookUrl` da instância, com JSON e os headers `X-Gateway-Event`, `X-Gateway-Signature: sha256=<HMAC do corpo com o webhookSecret>` e `X-Gateway-Delivery` (id único, para não processar duas vezes).
- **Repetição:** se não vier 2xx em 10 s, tenta de novo em 10 s, 1 min, 5 min, 30 min e 2 h. Depois vai para "falhos", que dá para reenviar pela API.
- Ordem garantida por conversa.

| Evento | Quando | Campos principais |
|---|---|---|
| `message.received` | Chegou mensagem | `messageId, phone, chatId, isGroup, senderName, type, text, media{url,mime,fileName}, quoted, timestamp` |
| `button.reply` | Clique em botão/lista **ou** resposta numerada do plano B | `messageId, phone, buttonId, label, viaFallback` |
| `message.sent` | Saiu da fila e foi aceita pelo WhatsApp | `zaapId, messageId, clientRef` |
| `message.status` | Entregue / lida / falhou | `messageId, status: DELIVERED, READ, FAILED, error?` |
| `instance.status` | Mudou de estado (5.1) | `status, phone, reason?` |
| `queue.throttled` | Bateu um limite | `limit, resumeAt` |
| `contact.opted_out` | Pediu SAIR | `phone` |

Tipos (`type`) de mensagem recebida: `text, image, audio, video, document, sticker, location, contact, reaction, button_reply, list_reply, unsupported`.

## 10. Integração com o AltDesk

- **Adapter novo** em `backend/src/adapters/gateway.ts`, no mesmo molde do GTI: `message.received` e `button.reply` viram `NormalizedInbound` e seguem para `saveInboundMessage`. O resto do AltDesk não muda.
- **No superadmin:** o tipo de canal "Gateway" entra junto de GTI e Zernio. Fluxo: "Solicitar WhatsApp" → o superadmin cria a instância (chamando `POST /admin/instances`) → o cliente lê o QR na tela de Integrações.
- **Usos de botão já previstos no AltDesk:** pesquisa "resolvido? Sim/Não" ao fechar o chamado, menu inicial de assuntos (lista) e link do Portal do Solicitante (botão de ação).

### 10.1 Migração do GTI para o gateway (sem derrubar cliente)

1. **Piloto:** o gateway entra no AltDesk como mais um canal, ao lado do GTI. Clientes novos já usam o gateway; os do GTI continuam como estão.
2. **Um cliente por vez:** o cliente lê o QR do gateway no **mesmo número**. Desconectar o aparelho do GTI no celular e ler o QR novo leva 2 minutos e não perde conversas no AltDesk, porque o histórico fica no AltDesk, não no provedor.
3. **Uma semana de observação** por cliente migrado: entregas, quedas e botões. Se algo der errado, o cliente volta a ler o QR do GTI.
4. **Cancelar o GTI** quando o último cliente tiver migrado e passado 30 dias sem problema.

**Custo que continua existindo:** o servidor (RAM: cerca de 50 a 80 MB por número conectado) e as horas do Leo para manter o gateway atualizado quando o WhatsApp mudar. É o preço de não pagar por instância.

## 11. Dados, segurança e LGPD

- Sessões: criptografia AES-256-GCM, com a chave em GitHub Secrets.
- Mensagens guardadas por **30 dias** (configurável); depois apagadas, inclusive a mídia.
- Logs: telefone mascarado (`55119****1234`), sem conteúdo de mensagem e sem token.
- Endpoint `DELETE /instances/{id}/token/{token}/contacts/{telefone}` apaga tudo de um contato, para pedidos da LGPD.

## 12. Testes

- **Automáticos (CI):** fila e limites, plano B (montagem do texto e mapa de resposta), assinatura dos webhooks e repetição, estados da instância. O socket do WhatsApp é simulado.
- **Teste real diário (ambiente de teste):** um robô com 2 números de teste manda texto, mídia, os 3 tipos de botão e uma lista de um para o outro. Se algum tipo falhar 2 dias seguidos, avisa o Tony e o Leo; é o sinal para desligar `buttonsEnabled`.
- **Roteiro do Leo** (antes de produção): conectar por QR e por código; derrubar o servidor e ver as instâncias voltarem sozinhas; enviar cada tipo; responder botão e responder "2"; SAIR; 3 instâncias enviando ao mesmo tempo.

## 13. Entregas

| Fase | Entrega | Pronto quando |
|---|---|---|
| **1** | Instâncias (QR, código, estados, reconexão), `send-text`, `send-image`, `send-document`, `message.received`, `message.status` e a fila com limites | 3 instâncias conectadas no teste, enviando e recebendo; sobrevivem a reinício |
| **2** | Botões e listas **com plano B**, `button.reply`, áudio PTT, vídeo, reação, descadastro | Os 3 tipos de botão chegam, ou o plano B chega; resposta "2" vira `button.reply` |
| **3** | Adapter no AltDesk + tela no superadmin; robô do teste diário | Um cliente de teste do AltDesk atende pelo gateway, do QR ao chamado fechado |
| **4** | Vários workers, métricas, S3 para mídia | 100 instâncias em 2 workers; um worker morre e as instâncias passam para o outro |

## 14. Fora do escopo (por enquanto)

Status/stories, chamadas de voz, comunidades, canais, catálogo de produtos e envio em massa para lista fria (D7).

## 15. Referências

- Baileys (WhiskeySockets): github.com/WhiskeySockets/Baileys. A v7 ainda era "release candidate" em maio de 2026, e a conexão exigiu correção em fev/2026.
- Rotas e campos de referência: documentação da Z-API (developer.z-api.io), seções *message* e *webhooks*.
- Botões interativos sobre o Baileys dependem de nós binários extras (`biz`, `interactive`, `native_flow`). Ver os *helpers* da comunidade e isolar em `src/wa/interactive.ts` (seção 4).
