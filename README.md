# Painel Twilio

Painel web para acompanhar, hora a hora, as filas de atendimento de uma central (voz e chat): quem entrou na fila, quanto esperou, se foi atendido dentro da meta, por que o cliente procurou o atendimento, quanto tempo levou o atendimento, quão ocupados estavam os agentes e o que eles produziram enquanto estavam ociosos. Construído com **Google Apps Script + Google Sheets**, alimentado por **workflows n8n** que consultam a **API da Twilio** (TaskRouter) e um data warehouse (Databricks).

> **Sobre esta versão:** este repositório é uma versão de portfólio. Todos os dados são fictícios (`usuario.01@exemplo.com`, `Coordenação A`, `PRODUTO A - 0800`, `tb_atendimentos`), os IDs de planilhas foram trocados por marcadores (`COLE_AQUI_O_ID_DA_PLANILHA_1`…) e os nomes de pessoas, de produtos e a marca da empresa foram substituídos. Os fluxos do n8n não foram incluídos, porque carregam credenciais e regras internas da operação.

## O que o painel mostra

- **Abas por área de atendimento**: 0800 (voz), Digital (chat, com as subabas Receptivo e Ativo), VOC e Demais Filas, com filtro de filas quando a aba tem mais de uma.
- **Resumo Executivo do dia**: entradas, fila agora, tempos médios com metas (TME, TMA, TPA, TMO e Idle Médio), CSAT e ocupação.
- **Top 5 Motivos**: por que os clientes entraram na fila, com a comparação contra um dia normal da mesma semana, cobertura (quantas entradas têm motivo) e um modal com distribuição, mapa de calor por hora e tabela completa.
- **Nível de serviço em faixas de espera**: atendidas até 20 s, de 21 s a 5 min, após 5 min e abandonos (no chat, faixas de 3 e 10 min), por hora e no dia, com a linha da meta e regra de abandono configurável.
- **NS e Demanda por Hora** (no 0800 e no Receptivo, cada um com a sua régua): demanda real × planejada sobre as faixas de espera, **Agentes por Hora** (escalados × disponíveis × quantos logaram, com cobertura colorida) e um checklist por hora do que pode ter derrubado o nível de serviço (absenteísmo, atrasos, TMA/TPA acima da meta, demanda, capacity e pausas fora do previsto).
- **Taxa de ocupação dos agentes** por hora e no dia, com uma **linha de tickets tratados no assíncrono durante o Idle** (a mesma regra da coluna "No Assíncrono"), para ver se o tempo ocioso vira produção. No dia corrente, as horas que o warehouse ainda não trouxe aparecem como *aguardando*, com o horário da próxima atualização.
- **Produção dos agentes**: atendimentos, retornos, tempos médios, **Idle**, **produção no assíncrono durante o Idle** e **tickets por hora de Idle**, ocupação e CSAT por agente, com cargo, tempo de casa (data de admissão ao passar o mouse), ordenação por coluna, filtros e cabeçalho fixo.
- **Histórico**: um mês por vez, com gráficos por dia, tabela diária, detalhe de cada dia (mesma visão do dia, incluindo motivos, Idle e produção) e Consolidado do mês por coordenação.
- **Mapa de filas configurável** (engrenagem do painel): cada fila vai para uma aba (ou é ignorada); fila nova aparece sozinha em Demais Filas com aviso.
- Tema claro/escuro, animações curtas (respeitando quem prefere menos movimento) e layout sem rolagem lateral.
- **Ocupação do Receptivo unificada**: ocupação (tempo com pelo menos 1 conversa) e slots preenchidos (quanto da capacidade de atendimento simultâneo foi usada) no mesmo card, com o agente médio em slots, a distribuição do tempo com 0, 1, 2 e 3 ou mais conversas, a separação concierge × WhatsApp e um gráfico por hora ou meia hora com as duas barras.
- **Parking do Receptivo**: conversas que os agentes estacionaram aguardando o cliente responder (inclui o estacionamento automático por ociosidade), no card de tempos do dia, na Visão por Hora e no Histórico (resumo do período, gráfico "Parking por Dia" com o desfecho, tabela por dia e modal do dia). Por agente, na Produção dos Agentes do dia, no modal do dia e no Consolidado do mês, para ver quem mais estaciona.

## De onde vêm os dados

| Fonte | O que traz |
|---|---|
| API da Twilio (TaskRouter) | Fila, entradas, abandonos e faixas de espera (estatísticas acumuladas por fila e por bloco de horário); eventos dos agentes (status, reservas) para TMA, TPA, ocupação e intervalos de Idle |
| Data warehouse (Databricks) | CSAT, motivos dos tickets, TMR/TMPR do chat e produção assíncrona com o horário de cada ação |
| Planilhas de apoio (Google Sheets) | Headcount (cargo, coordenação, admissão), histórico de gestão, férias e escala planejada |

## Arquitetura

```
API da Twilio ─┐
               ├─► n8n (agendado, de hora em hora) ──► Apps Script (doPost) ──► Google Sheets (estado + histórico)
Databricks ────┘                                              │
                                                              └──► painel.html (doGet) ◄── navegador
```

- **n8n** consulta a API da Twilio e o data warehouse, calcula os indicadores e envia o estado do dia para o Apps Script.
- **Apps Script** (`Code.gs`) grava o estado e o histórico numa planilha (blocos de 30 minutos, em pedaços de JSON) e serve o painel. As gravações usam trava (`LockService`), porque envios simultâneos regravando a mesma aba apagavam dados.
- **Painel** (`painel.html`) é uma página única (HTML + CSS + JS puro) que lê o estado com `google.script.run` e desenha tudo no navegador.

Os JSON dos workflows n8n não foram publicados, porque carregam credenciais, o esquema e as regras internas da empresa. Em resumo:

| Rotina | Quando | O que faz |
|---|---|---|
| Rodada da API | De hora em hora, no expediente | Lê da Twilio as estatísticas das filas e os eventos do dia e envia fila, nível de serviço, tempos, ocupação e intervalos de Idle. |
| Rodada do warehouse | De hora em hora | Envia CSAT, motivos, produção por agente e produção assíncrona com horário. A última rodada do dia grava o histórico. |
| Recuperação | Sob demanda (webhooks) | Refaz um dia ou um intervalo de dias (eventos da Twilio até 30 dias atrás; produção do warehouse sem limite). |

## Decisões de cálculo

- **Histórico do mês e Consolidado**: TPA, TMO (TMA + TPA), Ocupação, Idle Médio e produção no assíncrono durante o Idle por dia, por coordenação e por agente, com as mesmas regras e metas do histórico do dia (TPA 1 min, TMO 8 min, Ocupação 85%). Os números do mês usam só os dias fechados, para o Histórico e o Consolidado mostrarem o mesmo valor. O modal do agente traz o resumo do mês comparado ao time e o dia a dia.

- **Fila ao fechamento**: clientes na fila às 20h00 em ponto (a operação vai das 8h às 20h todos os dias), seguidos pelos eventos da API da Twilio até o fim do dia seguinte: desistiram (saíram sem atendimento), atendidos depois das 20h ou ficaram para o dia seguinte (atendidos na abertura). No chat a tarefa é a mesma de um dia para o outro; o warehouse registra a conversa de novo no dia do atendimento, por isso essa conta vem da API.

- **Receptivo (chat)**: NS = atendidas em até 3 min ÷ entradas (meta de 80%), TMA com meta de 25 min e sem TPA; pessoas necessárias pelo Erlang C com 27 min por conversa e até 3 conversas simultâneas (9 min efetivos), espera média de até 15 min e ocupação de até 87%.

- Métricas de fila e nível de serviço contam na **hora em que o cliente entrou**; a produção do agente conta na hora do atendimento.
- Médias são sempre calculadas na tela a partir de **somas e quantidades** guardadas por bloco (nunca média de médias).
- **NS 20 s** = atendidas em até 20 s ÷ entradas consideradas (abandonos curtos ficam fora da conta).
- **Idle Médio** = tempo ocioso (Disponível ou Pós sem cliente) ÷ atendimentos.
- **Produção no Idle**: cada ticket tratado no assíncrono conta quando o horário da ação cai dentro de um intervalo de Idle do agente (medição minuto a minuto).
- **Slots preenchidos**: soma do tempo de cada conversa aberta ÷ (tempo em Disponível ou Pós × slots que o agente tinha naquele momento). Os slots vêm dos eventos de mudança de capacidade da Twilio ao longo do dia; conversas além dos slots não passam de 100% e contas de administração ficam de fora. O cálculo roda logo depois da rodada principal de cada hora, para ocupação e slots chegarem juntos e com as mesmas horas fechadas.
- **Motivo do atendimento**: no chat, o motivo do ticket da conversa; quando a conversa trata de um ticket que já existia, vale o ticket em que o agente registrou o atendimento. Na voz, que não guarda ticket, vale o ticket do mesmo cliente em que o atendimento da ligação foi registrado (de 5 min antes a 60 min depois do início) e, na falta dele, o ticket com motivo aberto mais perto da ligação. Tickets sem motivo, como o automático aberto na chegada da ligação e depois mesclado, não contam.
- **Parking**: cada estacionamento conta uma vez, pela hora em que foi feito, na fila da conversa. O desfecho separa quem respondeu e voltou para a fila, quem não respondeu, o encerrado fora do horário e o que ainda não tem desfecho registrado. Vem do lakehouse a cada hora, com os últimos 35 dias recalculados em cada rodada. O agente vem da API da Twilio: o parking encerra a reserva de quem estava com a conversa no mesmo segundo, e o n8n liga cada parking a essa reserva (no automático por ociosidade, conta para quem estava com a conversa).

## Estrutura

```
apps-script/
  Code.gs          servidor (doGet/doPost, gravação do estado e do histórico, mapa de filas, configurações)
  painel.html      interface completa do painel
  appsscript.json  manifesto do projeto
```

## Como executar

1. Crie uma planilha no Google Sheets e um projeto Apps Script ligado a ela.
2. Copie `Code.gs`, `painel.html` e `appsscript.json` para o projeto.
3. Em `Code.gs`, troque os `COLE_AQUI_O_ID_DA_PLANILHA_…` pelos IDs das suas planilhas (estado/histórico e planilhas de apoio).
4. Implante como **App da Web** (Implantar → Nova implantação).
5. Envie um estado de teste por POST para a URL da implantação (no formato esperado por `doPost`) ou adapte o seu próprio fluxo de dados.

Sem um fluxo de dados configurado, o painel abre vazio: ele foi feito para receber o estado de processos externos (em produção, o n8n).

## Tecnologias

Google Apps Script · Google Sheets · HTML/CSS/JavaScript puro · n8n · API da Twilio (TaskRouter) · SQL (Databricks)
