# Gateway de WhatsApp — casos de uso para testar a API

> Companheiro de `gateway-whatsapp-definicoes.md`. Para o Leo usar depois de construir cada fase, e ir ampliando.
> Os números das seções (§) apontam para o documento de definições.

---

## 0. Preparação (uma vez)

| O que | Para quê |
|---|---|
| **2 celulares com chip de teste**: o **Número A** (vira a instância) e o **Número B** (faz o papel do "cliente final") | Nunca testar com o número de um cliente nem com o seu pessoal: pode ser banido. |
| **Um terceiro número (C)**, opcional | Testes com 2 instâncias e com grupo |
| Ambiente de teste no ar: `https://wa-teste.altdesk.com.br` | Testes de API |
| **Receptor de webhooks**: o app de teste da seção 3, ou, no começo, um endereço do webhook.site | Ver cada evento que o gateway manda |

Variáveis usadas nos comandos (cole no terminal):
```bash
export GW=https://wa-teste.altdesk.com.br
export ADMIN=...          # Admin-Token (GitHub Secrets)
export CT=...             # Client-Token da conta
export B=5511900000000    # Número B (cliente final de teste)
# depois do UC-01:
export ID=... ; export TK=...
export I="$GW/instances/$ID/token/$TK"
```

---

## 1. Casos de uso

Cada caso traz o **objetivo**, os **passos**, **o que deve acontecer** e o critério de **passou**. Marque ✅ ou ❌ e, quando falhar, anote o que veio.

### Fase 1 — instância, texto e fila

#### UC-01 · Criar instância e conectar por QR
**Objetivo:** do zero até `CONNECTED`.
```bash
curl -s -X POST $GW/admin/instances -H "Admin-Token: $ADMIN" -H 'Content-Type: application/json' \
  -d '{"name":"Teste A","webhookUrl":"<URL do receptor>"}'
# guarde id e token em ID e TK
curl -s $I/qr-code/image -H "Client-Token: $CT"     # abra o PNG e leia com o Número A
curl -s $I/status -H "Client-Token: $CT"
```
**Deve acontecer:** o QR aparece; depois da leitura chega o webhook `instance.status` com `CONNECTED` e o `phone` do Número A.
**Passou se:** `status=CONNECTED` em menos de 30 s depois da leitura.

#### UC-02 · Conectar por código de pareamento
**Passos:** crie outra instância e chame `GET $I/phone-code/<Número A>`. No celular: Aparelhos conectados → Conectar com número de telefone → digite o código.
**Passou se:** chega `CONNECTED` sem QR.

#### UC-03 · Enviar texto e acompanhar até "lida"
```bash
curl -s -X POST $I/send-text -H "Client-Token: $CT" -H 'Content-Type: application/json' \
  -d "{\"phone\":\"$B\",\"message\":\"Teste UC-03 $(date +%H:%M:%S)\",\"clientRef\":\"uc03\"}"
```
**Deve acontecer:** a resposta da chamada volta na hora com `queued:true`. Em seguida chegam os webhooks `message.sent` (com `clientRef:"uc03"`), depois `message.status: DELIVERED` e, quando você abrir no Número B, `READ`.
**Passou se:** a mensagem chega no Número B e os 3 eventos chegam nessa ordem.

#### UC-04 · Receber mensagem
**Passos:** do Número B, mande para o Número A: um texto, uma foto, um áudio gravado e um documento PDF.
**Passou se:** chegam 4 webhooks `message.received` com o `type` certo (`text`, `image`, `audio`, `document`) e com `media.url` que abre o arquivo.

#### UC-05 · Imagem e documento
`POST $I/send-image` com `image` (URL pública de um JPG) e `caption`; `POST $I/send-document` com um PDF e `fileName`.
**Passou se:** chegam no Número B com legenda e nome de arquivo certos.

#### UC-06 · Fila e limites (não pode atropelar)
```bash
for n in $(seq 1 20); do
  curl -s -X POST $I/send-text -H "Client-Token: $CT" -H 'Content-Type: application/json' \
    -d "{\"phone\":\"$B\",\"message\":\"Fila $n\"}" ; done
curl -s $I/queue -H "Client-Token: $CT"
```
**Deve acontecer:** as 20 chamadas respondem na hora; no Número B as mensagens chegam **em ordem** (1 a 20), com intervalo de **3 a 8 s** entre elas (padrão, §8).
**Passou se:** ordem certa, nenhuma em menos de 3 s, nenhuma perdida.

#### UC-07 · Teto por minuto
Configure `limits.perMinute=5` na instância e mande 12 mensagens.
**Passou se:** saem 5 no primeiro minuto, chega `queue.throttled` com `resumeAt`, e as outras saem nos minutos seguintes, sem nenhuma descartada.

#### UC-08 · Reinício do servidor (instâncias voltam sozinhas)
**Passos:** com 2 instâncias `CONNECTED`, reinicie o container do gateway (`docker restart ...`).
**Passou se:** em até 60 s as duas voltam a `CONNECTED` **sem QR novo**, e mensagens que estavam na fila saem depois de voltar.

#### UC-09 · Celular desconecta o aparelho
**Passos:** no Número A: Aparelhos conectados → desconecte o gateway.
**Passou se:** chega `instance.status: LOGGED_OUT`, o envio devolve erro claro (não fica "na fila para sempre") e o `qr-code` volta a funcionar.

#### UC-10 · Três instâncias ao mesmo tempo
**Passos:** 3 instâncias (Números A, C e um terceiro de teste), cada uma mandando 10 mensagens para o Número B ao mesmo tempo.
**Passou se:** cada instância respeita o próprio intervalo; uma não atrasa a outra; os webhooks de cada uma vão para a URL dela.

### Fase 2 — botões, listas e plano B

#### UC-11 · Botões de resposta (pesquisa "resolvido?")
```bash
curl -s -X POST $I/send-button-list -H "Client-Token: $CT" -H 'Content-Type: application/json' -d "{
  \"phone\":\"$B\",\"message\":\"Seu chamado #123 foi resolvido. Ficou tudo certo?\",\"footer\":\"AltDesk\",
  \"buttonList\":{\"buttons\":[{\"id\":\"sim\",\"label\":\"Sim, resolvido\"},{\"id\":\"nao\",\"label\":\"Não, reabrir\"}]},
  \"fallback\":\"auto\"}"
```
**Passos:** no Número B, toque em "Não, reabrir".
**Passou se:** chega `button.reply` com `buttonId:"nao"` e `viaFallback:false`. **Anote** em qual celular e versão do WhatsApp o botão apareceu (Android, iPhone, WhatsApp Web).

#### UC-12 · Plano B por resposta numerada
Repita o UC-11 com `"fallback":"always"`.
**Deve chegar no Número B:**
```
Seu chamado #123 foi resolvido. Ficou tudo certo?

1 - Sim, resolvido
2 - Não, reabrir

Responda com o número.
```
**Passos:** responda `2`; depois, numa nova pergunta, responda `Sim, resolvido` (o texto) e, em outra, `um`.
**Passou se:** os três viram `button.reply` com o id certo e `viaFallback:true`.

#### UC-13 · Desligar os botões de todo mundo
Mude `buttonsEnabled=false` na instância e repita o UC-11 com `"fallback":"auto"`.
**Passou se:** sai direto o plano B, sem erro e sem mudar nada no corpo da chamada.

#### UC-14 · Botões de ação (link, copiar, ligar)
```bash
curl -s -X POST $I/send-button-actions -H "Client-Token: $CT" -H 'Content-Type: application/json' -d "{
  \"phone\":\"$B\",\"message\":\"Seu boleto está pronto.\",
  \"buttonActions\":[{\"type\":\"URL\",\"label\":\"Abrir boleto\",\"url\":\"https://altdesk.com.br\"},
                     {\"type\":\"COPY\",\"label\":\"Copiar código\",\"code\":\"34191.79001 01043.510047\"},
                     {\"type\":\"CALL\",\"label\":\"Falar conosco\",\"phone\":\"5511973798041\"}],
  \"fallback\":\"auto\"}"
```
**Passou se:** cada botão faz o que diz (abre o site, copia o código, abre a ligação). No plano B, os três aparecem como texto com link e número.

#### UC-15 · Lista de opções (menu de atendimento)
`POST $I/send-option-list` com a lista "Assuntos" de §7.4 (Impressora, Internet / rede).
**Passou se:** tocar em "Impressora" gera `button.reply` com `buttonId:"impressora"`; no plano B, responder `1` dá o mesmo resultado.

#### UC-16 · Descadastro (SAIR)
**Passos:** do Número B, mande `SAIR`. Depois tente `send-text` para o B **sem** que ele tenha escrito antes.
**Passou se:** chega `contact.opted_out`; o envio devolve `OPTED_OUT`. Se o B escrever de novo, a resposta dentro de 24 h é permitida.

#### UC-17 · Áudio gravado, vídeo e reação
`send-audio` com um MP3 e `ptt:true`, `send-video` e `send-reaction` (👍) numa mensagem recebida.
**Passou se:** o áudio chega como **gravado** (com a bolinha azul de microfone), não como arquivo; o vídeo toca; a reação aparece na mensagem certa.

### Segurança e falhas (todas as fases)

#### UC-18 · Token errado
Chame `$GW/instances/$ID/token/errado/status`.
**Passou se:** `401`, sem dizer se a instância existe; nada no log mostra o token.

#### UC-19 · Webhook fora do ar
Aponte a `webhookUrl` para um endereço que devolve erro 500 e receba 3 mensagens. Volte a URL boa depois de 2 minutos.
**Passou se:** os 3 eventos chegam depois, em ordem, com o mesmo `X-Gateway-Delivery` em cada repetição.

#### UC-20 · Assinatura do webhook
No receptor, recalcule o HMAC SHA-256 do corpo com o `webhookSecret`.
**Passou se:** confere com `X-Gateway-Signature` em 100% dos eventos.

#### UC-21 · Parada de segurança
Mande 20 mensagens para números **inexistentes** (por exemplo `5511900000001` a `...020`).
**Passou se:** a instância vai para `PAUSED` antes da vigésima e chega `instance.status` com `reason`. Ela **não** pode continuar disparando.

### Fase 3 — de ponta a ponta com o AltDesk

#### UC-22 · Atendimento completo
1. No superadmin de teste, crie o canal "Gateway" para uma empresa de teste e leia o QR com o Número A.
2. Do Número B, escreva "minha impressora não imprime".
3. No AltDesk: a conversa aparece, o chamado é aberto e o atendente responde → a resposta chega no B.
4. O atendente fecha o chamado → o B recebe a pesquisa **com botões** (UC-11) e responde "Não, reabrir".

**Passou se:** o chamado reabre sozinho no AltDesk. Repita com os botões desligados (UC-13) e resposta `2`: mesmo resultado.

#### UC-23 · Migração de um cliente do GTI (§10.1)
Numa empresa de teste que usa o GTI: desconecte o aparelho do GTI no celular e leia o QR do gateway **no mesmo número**.
**Passou se:** a conversa continua no mesmo atendimento do AltDesk, sem perder histórico, e a primeira mensagem nova chega pelo gateway.

---

## 2. Teste real diário (robô)

Automatizar os UC-03, UC-11, UC-12, UC-14 e UC-15 entre os Números A e B, todo dia às 7h, e gravar o resultado. **Dois dias seguidos de botão falhando** → avisar o Tony e o Leo por WhatsApp e propor `buttonsEnabled=false` (§12).

## 3. App de teste (o Leo constrói e vai aumentando)

Uma página simples, só para uso interno, em `wa-teste.altdesk.com.br/lab`, protegida pelo Admin-Token:

| Parte | O que faz |
|---|---|
| **Instâncias** | Lista com estado colorido; botão "Mostrar QR"; reiniciar; desconectar |
| **Enviar** | Escolhe a instância e o número; um botão para cada tipo (texto, imagem, documento, áudio, botões de resposta, de ação, lista); caixa "plano B: auto / sempre / nunca" |
| **Eventos ao vivo** | Recebe os webhooks do próprio gateway e mostra cada evento numa linha (hora, tipo, resumo), com o JSON ao clicar. Marca em verde quando a assinatura confere |
| **Casos de uso** | Os UCs deste documento como checklist: rodar com um clique o que for automático; marcar ✅/❌ o que é manual; baixar relatório |
| **Saúde** | Fila por instância, envios do dia contra o teto, taxa de erro dos últimos 50 envios |

Ordem sugerida: **Eventos ao vivo** primeiro (dá para testar tudo pelo terminal com ele), depois **Enviar**, depois **Casos de uso**.

## 4. Planilha de resultado (por rodada)

| UC | Fase | Resultado | Celular / versão do WhatsApp | Observação |
|---|---|---|---|---|
| UC-01 | 1 | | | |
| … | | | | |

Guardar uma por rodada. A coluna do celular importa para os botões: eles se comportam diferente no Android, no iPhone e no WhatsApp Web.
