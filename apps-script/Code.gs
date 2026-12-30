/**
 * HUB · Painel Twilio — Apps Script (Code.gs)
 * ----------------------------------------------------
 * Papel: banco de dados + servidor do painel (mesmo modelo do Painel Backlog 2.0).
 *
 * Abas da planilha (criadas automaticamente na primeira rodada):
 *   estado           → JSON do dia corrente, em pedaços de 45 mil caracteres na coluna A (limite de 50 mil por célula)
 *   fila_bloco       → 1 linha por data × fila × bloco de 30 min (somas e quantidades; a média é calculada na tela)
 *   producao_agente  → 1 linha por data × fila × agente × bloco de 30 min (bloco = hora em que o atendimento começou)
 *   conversas        → 1 linha por conversa (listas clicáveis). Guarda os últimos CONVERSAS_DIAS dias.
 *   mapa_filas       → fila_key | nome de exibição | aba (0800, Receptivo, Ativo, VOC, Demais Filas, Ignorar) | ordem
 *   rodadas          → log de cada rodada recebida (data, rótulo, corte, linhas, duração)
 *
 * Fluxo: o n8n roda de hora em hora (:40), consulta o Databricks com o DIA INTEIRO até o corte e envia
 * um POST com {blocos, producao, conversas}. Cada rodada substitui as linhas do dia (revalida as horas
 * anteriores) — por isso o estado nunca fica "engessado" na hora do disparo.
 */

var CONVERSAS_DIAS = 45;          // quantos dias de conversas ficam na aba conversas (listas clicáveis)
var ESTADO_PEDACO = 45000;        // tamanho de cada pedaço do JSON do estado
var HEADCOUNT_ID = 'COLE_AQUI_O_ID_DA_PLANILHA_1';   // Headcount - Customer - Consolidado
var HEADCOUNT_GID = 456209400;
var GESTAO_ID = 'COLE_AQUI_O_ID_DA_PLANILHA_2';      // Histórico de gestão
var GESTAO_GID = 1774657778;
var FERIAS_ID = 'COLE_AQUI_O_ID_DA_PLANILHA_3';      // Central de Indicadores - Férias (aba Consolidado/26)
var FERIAS_ABA = 'Consolidado/26';

// Expediente: editável no ⚙ do painel (aba config). Valores iniciais usados na primeira rodada.
var CFG_PAINEL_PADRAO = { abertura: '08:00', fechamento: '20:00', fechamento_anterior: '19:00', fechamento_desde: '2026-11-03', fechamento_sab: '', fech_por_dia: '{"6":{"0800":"20:00","Receptivo":"20:00","Ativo":"16:00","VOC":"","Demais Filas":"16:00"},"0":{"0800":"","Receptivo":"","Ativo":"","VOC":"","Demais Filas":""}}', filas_avisadas: '[]' };
var COL_CONFIG = ['chave', 'valor'];
// Fotos do Slack: mesma aba que o Painel Backlog 2.0 já mantém (email | foto | atualizado)
var BACKLOG_SS_ID = 'COLE_AQUI_O_ID_DA_PLANILHA_4';
var ABA_FOTOS_SLACK = 'fotos_slack';

var COL_BLOCO = ['data','fila_key','fila_raw','blk','bloco','entradas','atendidas','abandonos','transferidas','ate20','ate5min',
                 'esp_atend_soma','esp_aband_soma','tma_soma','tmr_soma','tmr_n','tmpr_soma','tmpr_n','na_fila_fim','csat_n','csat_soma','csat_sat','csat_res_sim','csat_res_n','corte','atualizado_em','ate30min','tme_n','tma_n','ab_curto','esp_ab_curto','ate3min','ate10min'];   // ate3min/ate10min: faixas do Receptivo (até 3 min, 3 a 10 min, mais de 10 min)   // ab_curto: abandonos de até 20 s (0800 e Receptivo) fora da conta
var COL_PROD  = ['data','fila_key','agente','blk','atendidas','transferidas','tma_soma','esp_soma','tmr_soma','tmr_n','tmpr_soma','tmpr_n','csat_n','csat_soma','csat_sat','csat_res_sim','csat_res_n','corte','atualizado_em','tma_n'];
var COL_CONV  = ['data','fila_key','link','entrada','espera','atendida','tma','tmr','tmpr','transf','agentes','nota','csat_res'];
var COL_MAPA  = ['fila_key','nome','aba','ordem','atualizado_em'];

// Mapa inicial (decisões de 24/10/2026). O usuário edita na aba mapa_filas ou no ⚙ do painel.
var MAPA_INICIAL = [
  ['PRODUTO A - 0800','PRODUTO A - 0800','0800',1],
  ['SERVICE - RECEPTIVO - POS VENDA - GERAL','SERVICE - RECEPTIVO - POS VENDA - GERAL','Receptivo',1],
  ['SERVICE - RECEPTIVO - CARTOES','SERVICE - RECEPTIVO - CARTOES','Receptivo',2],
  ['SERVICE - RECEPTIVO - CONFERENCIA - GERAL','SERVICE - RECEPTIVO - CONFERENCIA - GERAL','Receptivo',3],
  ['RECLAME AQUI - AVALIAO','RECLAME AQUI - AVALIAÇÃO','Ativo',1],
  ['SUCCESS-PREVENTIVA','SUCCESS-PREVENTIVA','Ativo',2],
  ['RETENCAO - ATIVO - PRODUTO D - SEM FORM','RETENCAO - ATIVO - PRODUTO D - SEM FORM','Ativo',3],
  ['RETENCAO - ATIVO - PRODUTO A - FORMALIZACAO','RETENCAO - ATIVO - PRODUTO A - FORMALIZACAO','Ativo',4],
  ['RETENCAO - ATIVO -PRODUTO A - SEM FORM','RETENCAO - ATIVO -PRODUTO A - SEM FORM','Ativo',5],
  ['RETENCAO - RECEPTIVO - PRODUTO A - RETENCAO','RETENCAO - RECEPTIVO - PRODUTO A - RETENCAO','Ativo',6],
  ['VOC - RECEPTIVO - GERAL - GERAL - CANAL INTERNO','VOC - RECEPTIVO - GERAL - GERAL - CANAL INTERNO','VOC',1],
  ['VOC - ATIVO - GERAL - FALE_CONOSCO - EMAIL','VOC - ATIVO - GERAL - FALE_CONOSCO - EMAIL','VOC',2],
  ['VOC - LOJAS - CRITICAS - 1 E 2','VOC - LOJAS - CRITICAS - 1 e 2','VOC',3],
  ['VOC - LOJAS - NEUTRAS - 3','VOC - LOJAS - NEUTRAS - 3','VOC',4],
  ['VOC - LOJAS - POSITIVAS - 4 E 5','VOC - LOJAS - POSITIVAS - 4 e 5','VOC',5],
  ['CS - CARTOES - PRE - CONTRATACAO','CS - CARTOES - PRE - CONTRATACAO','Demais Filas',1],
  ['CS - SEGURO - POS - CONTRATACAO','CS - SEGURO - POS - CONTRATACAO','Demais Filas',2],
  ['CUSTOMER FORA DE FLUXO','CUSTOMER FORA DE FLUXO','Demais Filas',3],
  ['RETORNO TICKET FALLBACK','RETORNO TICKET FALLBACK','Demais Filas',4],
  ['SERVICE - RECEPTIVO - CARTAO - POS','SERVICE - RECEPTIVO - CARTAO - POS','Demais Filas',5],
  ['SERVICE - RECEPTIVO - PRODUTO B - POS','SERVICE - RECEPTIVO - PRODUTO B - POS','Demais Filas',6],
  ['SERVICE - RECEPTIVO - PRODUTO B - POS - PRIORIDADE','SERVICE - RECEPTIVO - PRODUTO B - POS - PRIORIDADE','Demais Filas',7],
  ['SERVICE - RECEPTIVO - PRODUTO A - POS','SERVICE - RECEPTIVO - PRODUTO A - POS','Demais Filas',8],
  ['SERVICE - RECEPTIVO - PRODUTO C - POS','SERVICE - RECEPTIVO - PRODUTO C - POS','Demais Filas',9],
  ['CX - ATIVO - PRODUTO A - PRE - INTEGRACAO_NEW','CX - ATIVO - PRODUTO A - PRE - INTEGRACAO_NEW','Demais Filas',10],
  ['VOC - GERAL - GERAL - LOJAS','VOC - GERAL - GERAL - LOJAS','Ignorar',0],
  ['BOT - END - SERVICE','BOT - END - SERVICE','Ignorar',0],
  ['OFFHOURS - CHAT - END','OFFHOURS - CHAT - END','Ignorar',0],
  ['SUCCESS - ATIVO - PRODUTO B - COBRANCA','SUCCESS - ATIVO - PRODUTO B - COBRANCA','Ignorar',0],
  ['SUCCESS - ATIVO - PRODUTO B - EMPREGADORES','SUCCESS - ATIVO - PRODUTO B - EMPREGADORES','Ignorar',0],
  ['SERVICE - RECEPTIVO - PRODUTO B - EMPREGADORES','SERVICE - RECEPTIVO - PRODUTO B - EMPREGADORES','Ignorar',0],
  ['TECH','TECH','Ignorar',0],
  ['0800 - OUVIDORIA','0800 - OUVIDORIA','Ignorar',0],
  ['SEGURANCA DO PRODUTO - RECEPTIVO','SEGURANCA DO PRODUTO - RECEPTIVO','Ignorar',0],
  ['PENDENCIAS - SEGURANCA - ATIVO','PENDENCIAS - SEGURANCA - ATIVO','Ignorar',0],
  ['TRANSFERENCIA - GERAL','TRANSFERENCIA - GERAL','Ignorar',0],
  ['WHATSAPP -ATIVO - SEM ATENDIMENTO','WHATSAPP -ATIVO - SEM ATENDIMENTO','Ignorar',0],
  ['EMAIL GERAL','Email Geral','Ignorar',0]
];

// ─────────────────────────────────────────────────────────────────────────────
// Web App
// ─────────────────────────────────────────────────────────────────────────────
function doGet(e) {
  var p = (e && e.parameter) || {};
  if (p.action === 'mapa')   return json_({ ok: true, mapa: getMapa_() });
  if (p.action === 'estado') return json_({ ok: true, estado: lerEstado_() });
  if (p.action === 'ping')   return json_({ ok: true, agora: new Date().toISOString() });
  if (p.action === 'config') return json_({ ok: true, config: getConfig_(), publica: configPublica_(getConfig_()) });
  return HtmlService.createHtmlOutputFromFile('painel')
    .setTitle('Painel Twilio')
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL);
}

function doPost(e) {
  var t0 = Date.now();
  var lock = LockService.getScriptLock();
  lock.waitLock(120000);
  try {
    var body = JSON.parse(e.postData.contents || '{}');
    if (body.tipo === 'api_fech') { var rfe = salvarFechApi_(body); rfe.ms = Date.now() - t0; return json_(rfe); }   // fila às 20h e o que aconteceu com ela (eventos da API da Twilio)
    if (body.tipo === 'api_idle') { var rid = salvarIdle_(body); rid.ms = Date.now() - t0; return json_(rid); } // intervalos de Idle no 0800 (n8n API, homologação)
    if (body.tipo === 'prod_async') { var rpa = salvarProdAsync_(body); rpa.ms = Date.now() - t0; return json_(rpa); } // produção assíncrona com horário (régua do Painel Backlog)
    if (body.tipo === 'parking_agente') { var rpa = salvarParkingAgente_(body); rpa.ms = Date.now() - t0; return json_(rpa); }   // parking por agente (Databricks + API da Twilio)
    if (body.tipo === 'parking') { var rpk = salvarParking_(body); rpk.ms = Date.now() - t0; return json_(rpk); }   // parking do Receptivo (Databricks)
    if (body.tipo === 'motivos') { var rmo = salvarMotivos_(body); rmo.ms = Date.now() - t0; return json_(rmo); } // Top 5 motivos (Receptivo, motivo do ticket)
    if (body.tipo === 'api_blocos') { var rab = apiSalvarBlocos_(body); rab.ms = Date.now() - t0; return json_(rab); }   // homologação: números da fila pela API da Twilio
    if (body.tipo === 'api_csat_ag') { var rcg = apiSalvarCsatAg_(body); rcg.ms = Date.now() - t0; return json_(rcg); }   // CSAT do 0800 por agente (pesquisa de voz)
    if (body.tipo === 'api_csat') { var rac = apiSalvarCsat_(body); rac.ms = Date.now() - t0; return json_(rac); }
    if (body.tipo === 'api_eventos') { var rae = apiSalvarEventos_(body); rae.ms = Date.now() - t0; return json_(rae); }
    if (body.tipo === 'api_slots') { var rsl = apiSalvarSlots_(body); rsl.ms = Date.now() - t0; return json_(rsl); }   // slots do Receptivo (homologação)
    if (body.tipo === 'api_ocup30') { var r30 = apiSalvarOcup30_(body); r30.ms = Date.now() - t0; return json_(r30); }
    if (body.tipo === 'prev_demanda') { var rpv = dnsSalvarPrevisao_(body); rpv.ms = Date.now() - t0; return json_(rpv); }   // versões da previsão (Por Que o NS Caiu)   // ocupação por meia hora (homologação)
    if (body.tipo === 'api_conv') { var rcv = apiSalvarConv_(body); rcv.ms = Date.now() - t0; return json_(rcv); }   // lista de ligações pela API (entradas, atendidas e abandonos)
    if (body.tipo === 'api_dias') { var rad = apiSalvarDias_(body); rad.ms = Date.now() - t0; return json_(rad); }
    if (body.tipo === 'diag_eventos') { var rdg = diagSalvarEventos_(body); rdg.ms = Date.now() - t0; return json_(rdg); }   // homologação: status da Twilio para o diagnóstico do nível de serviço
    if (body.tipo === 'ocupacao_dia') { var ro = atualizarOcupacaoDia_(body); ro.ms = Date.now() - t0; return json_(ro); }   // ocupação de um dia já fechado (foto + histórico), sem mexer no dia atual
    if (body.tipo === 'rodada' && body.hist) {   // reprocessamento do histórico: não mexe no painel; grava as conversas se o dia está nos últimos CONVERSAS_DIAS
      var rh = gravarHistorico_(body);
      try { var dH = String(body.data || '').slice(0, 10); if (dH >= isoDias_(-CONVERSAS_DIAS)) { substituirDia_('conversas', COL_CONV, dH, (body.conversas || []).map(function (r) { return [dH, r.fila_key, r.link, r.entrada, num_(r.espera), num_(r.atendida), num_(r.tma), r.tmr == null ? '' : num_(r.tmr), r.tmpr == null ? '' : num_(r.tmpr), num_(r.transf), r.agentes || '', r.nota == null || r.nota === '' ? '' : num_(r.nota), r.csat_res || '']; }), CONVERSAS_DIAS); rh.conversas = (body.conversas || []).length; } } catch (eC) { rh.erro_conversas = String(eC); }
      rh.ms = Date.now() - t0; return json_(rh); }
    if (body.tipo === 'rodada') {
      var r = receberRodada_(body);
      if (body.ultima || String(body.rotulo_hora) === 'fechamento') { /* 20h30: foto do dia; 8h30 (fechamento): substitui pela do dia completo */ try { r.foto = JSON.parse(salvarFoto(body.data)); } catch (eF) { r.foto = { ok: false, erro: String(eF) }; } }
    if (RESTAURAR_ESTADO_) { escreverEstado_(RESTAURAR_ESTADO_); r.estado_mantido = RESTAURAR_ESTADO_.data; RESTAURAR_ESTADO_ = null; }   // não deixa um dia passado virar o "Hoje"
  if (String(body.rotulo_hora) === 'fechamento' || body.ultima) { try { r.historico = gravarHistorico_(body); } catch (eh) { r.historico = { ok: false, erro: String(eh) }; } }
      r.ms = Date.now() - t0;
      return json_(r);
    }
    if (body.tipo === 'mapa') { salvarMapa_(body.mapa || []); return json_({ ok: true }); }
    return json_({ ok: false, erro: 'tipo desconhecido: ' + body.tipo });
  } catch (err) {
    return json_({ ok: false, erro: String(err && err.stack || err) });
  } finally {
    lock.releaseLock();
  }
}

// Resumo por aba para o Slack (entradas, NS, na fila no último bloco com dados)
function resumoAbas_(blocos, mapa, corte, data, cfg) {
  var abaDe = {}; (mapa || []).forEach(function (m) { abaDe[normFila_(m.fila_key)] = m.aba; });
  var mc = String(corte || '').match(/(\d{2}):(\d{2})/), lim = mc ? (+mc[1]) * 2 + (+mc[2] >= 30 ? 1 : 0) : 47;
  var ordem = ['0800', 'Receptivo', 'Ativo', 'VOC'], out = {}, ult = {};
  ordem.forEach(function (a) { out[a] = { entradas: 0, atendidas: 0, ate20: 0, abandonos: 0, na_fila: 0, esp: 0, voz: a === '0800' }; });
  (blocos || []).forEach(function (b) {
    var a = abaDe[normFila_(b.fila_key)], o = out[a], blk = num_(b.blk); if (!o || blk > lim) return;
    o.entradas += num_(b.entradas); o.atendidas += num_(b.atendidas); o.ate20 += num_(b.ate20); o.abandonos += num_(b.abandonos); o.esp += num_(b.esp_atend_soma);
    var k = a + '|' + b.fila_key; if (!ult[k] || blk > ult[k].blk) ult[k] = { blk: blk, n: num_(b.na_fila_fim) };
  });
  Object.keys(ult).forEach(function (k) { out[k.split('|')[0]].na_fila += ult[k].n; });
  ordem.forEach(function (a) { var o = out[a];
    o.ns = o.entradas ? Math.round((o.voz ? o.ate20 : o.atendidas) / o.entradas * 100) : 0;
    o.tme = o.atendidas ? Math.round(o.esp / o.atendidas) : 0;
    if (fechamentoDe_(cfg, data, a) === '') o.sem_operacao = true;
    delete o.esp; });
  return out;
}
function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

// ─────────────────────────────────────────────────────────────────────────────
// Rodada (n8n → aqui)
// payload: { tipo:'rodada', data:'2026-10-22', rotulo_hora:'14h', corte:'2026-10-22 13:29:59',
//            executado_em: ISO, blocos:[...], producao:[...], conversas:[...] }
// ─────────────────────────────────────────────────────────────────────────────
var RESTAURAR_ESTADO_ = null;   // reprocessamento de um dia passado: depois da foto, o painel volta para o dia mais recente
function receberRodada_(b) {
  var data = String(b.data || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) throw new Error('data inválida: ' + b.data);
  var corte = String(b.corte || '');
  var agora = new Date().toISOString();
  var blocos = b.blocos || [], prod = b.producao || [], conv = b.conversas || [];
  // filas classificadas como "Ignorar" (robôs, outras áreas) não são gravadas: só as mapeadas e as novas ainda não classificadas
  var ign = filasIgnoradas_(); blocos = blocos.filter(function (r) { return !ign[normFila_(r.fila_key)]; });

  // 1) fila_bloco: substitui o dia inteiro
  substituirDia_('fila_bloco', COL_BLOCO, data, blocos.map(function (r) {
    return [data, r.fila_key, r.fila_raw, num_(r.blk), r.bloco, num_(r.entradas), num_(r.atendidas), num_(r.abandonos), num_(r.transferidas),
            num_(r.ate20), num_(r.ate5min), num_(r.esp_atend_soma), num_(r.esp_aband_soma), num_(r.tma_soma), num_(r.tmr_soma), num_(r.tmr_n),
            num_(r.tmpr_soma), num_(r.tmpr_n), num_(r.na_fila_fim), num_(r.csat_n), num_(r.csat_soma), num_(r.csat_sat), num_(r.csat_res_sim), num_(r.csat_res_n), corte, agora, num_(r.ate30min), num_(r.tme_n), num_(r.tma_n), num_(r.ab_curto), num_(r.esp_ab_curto), num_(r.ate3min), num_(r.ate10min)]; })); limparIgnoradasUmaVez_(ign);

  // 2) producao_agente: substitui o dia inteiro
  substituirDia_('producao_agente', COL_PROD, data, prod.map(function (r) {
    return [data, r.fila_key, String(r.agente || '').toLowerCase(), num_(r.blk), num_(r.atendidas), num_(r.transferidas), num_(r.tma_soma),
            num_(r.esp_soma), num_(r.tmr_soma), num_(r.tmr_n), num_(r.tmpr_soma), num_(r.tmpr_n), num_(r.csat_n), num_(r.csat_soma), num_(r.csat_sat), num_(r.csat_res_sim), num_(r.csat_res_n), corte, agora, num_(r.tma_n)];
  }));

  // 3) conversas: substitui o dia e apaga o que passou de CONVERSAS_DIAS
  substituirDia_('conversas', COL_CONV, data, conv.map(function (r) {
    return [data, r.fila_key, r.link, r.entrada, num_(r.espera), num_(r.atendida), num_(r.tma), r.tmr == null ? '' : num_(r.tmr),
            r.tmpr == null ? '' : num_(r.tmpr), num_(r.transf), r.agentes || '', r.nota == null || r.nota === '' ? '' : num_(r.nota), r.csat_res || ''];
  }), CONVERSAS_DIAS);

  // 4) estado do dia (o que o painel lê a cada 60s)
  // registro do horário de cada carga das fontes (tabela de atendimento e twilio_tasks), para acompanhar a frequência
  try { aba_('cargas_fontes', ['registrado_em', 'rodada', 'carga_atendimento', 'carga_tasks', 'tasks_presas_antigas']).appendRow([agora, String(b.rotulo_hora || ''), String(b.carga || ''), String(b.fila_agora && b.fila_agora.carga || ''), b.fila_agora ? num_(b.fila_agora.presas_antigas) : '']); } catch (eC) {}
  var mapa = getMapa_(), cfg = getConfig_();
  var estado = {
    data: data, rotulo_hora: b.rotulo_hora || '', corte: corte, carga: b.carga || '', fila_agora: b.fila_agora || null, executado_em: b.executado_em || agora, gravado_em: agora,
    blocos: blocos, producao: prod, expediente: filaExpediente_(conv, corte, data, cfg), config: configPublica_(cfg),
    filas_novas: filasNovas_(blocos, mapa),
    tpa: b.tpa || null,   // TPA do 0800 (Q6): por agente e hora · n ligações, s = soma em segundos
    ocupacao: b.ocupacao || null   // taxa de ocupação (Q5): por área, agente e meia hora
  };
  var atualEst_ = null; try { atualEst_ = lerEstado_(); } catch (eL) {}
  escreverEstado_(estado);
  if (atualEst_ && atualEst_.data && String(atualEst_.data) > data) RESTAURAR_ESTADO_ = atualEst_;   // dia passado: grava foto e histórico, depois devolve o dia atual

  // 5) log
  var sh = aba_('rodadas', ['data', 'rotulo_hora', 'corte', 'blocos', 'producao', 'conversas', 'filas_novas', 'recebido_em']);
  sh.appendRow([data, estado.rotulo_hora, corte, blocos.length, prod.length, conv.length, estado.filas_novas.join(' | '), agora]);

  var resumo = {}; try { resumo = resumoAbas_(blocos, mapa, corte, data, cfg); } catch (eR) { resumo = { erro: String(eR) }; }
  return { ok: true, resumo: resumo, dados_ate: String(corte).slice(11, 16), data: data, blocos: blocos.length, producao: prod.length, conversas: conv.length, filas_novas: estado.filas_novas, filas_novas_ineditas: filasNovasIneditas_(estado.filas_novas) };
}

// Clientes na fila na abertura e no fechamento do dia, por fila, mais o que ficou de ontem (conversas que
// entraram ontem e ainda esperavam no fechamento de ontem). Na fila no instante T = entrou até T e (entrada + espera) > T.
// A conversa fica gravada no dia de entrada, então quem virou a noite está nas conversas de ontem com espera > fechamento.
// Conversa que 'entra' até 15 min depois da abertura com espera que passa do fechamento: é a fila da noite anterior
// re-carimbada na abertura com a espera da madrugada (ex.: 21/10 08:01 com 13h de espera). Não é cliente na fila à noite.
function madrugadaFalsa_(r, s, tFim, ab8) { return num_(r.atendida) === 1 && s > tFim + 3600 && s < ab8; }   // 'atendida' entre 1h após o fechamento e as 8h = fila re-carimbada pela manhã (ninguém atende de madrugada)
function esperaInconsistente_(e, s, tIni, tFim) { return e >= tIni && e <= tIni + 900 && (s > tFim || s - e >= 14400); }   // mesma regra do Q1: espera de 4h+ na abertura = fila de ontem
function filaExpediente_(conv, corte, data, cfg) {
  function seg(hm) { var p = String(hm).split(':'); return (+p[0]) * 3600 + (+p[1]) * 60; }
  var abaDe = {}; getMapa_().forEach(function (m) { abaDe[normFila_(m.fila_key)] = m.aba; });
  var abaF = function (k) { return abaDe[normFila_(k)] || 'Demais Filas'; };
  var tIni = seg(cfg.abertura || '08:00'), mc = String(corte || '').match(/(\d{2}):(\d{2}):(\d{2})/);
  var tCorte = mc ? (+mc[1]) * 3600 + (+mc[2]) * 60 + (+mc[3]) : 0;
  var ABAS = ['0800', 'Receptivo', 'Ativo', 'VOC', 'Demais Filas'], fimAba = {}, fimAbaOntem = {};
  ABAS.forEach(function (a) { fimAba[a] = fechamentoDe_(cfg, data, a); });
  var fech = fechamentoDe_(cfg, data), tFimG = fech ? seg(fech) : tIni, por = {};
  conv.forEach(function (r) {
    var fa = fimAba[abaF(r.fila_key)]; if (fa === '') return;            // aba sem operação no dia
    var tFim = seg(fa), e = seg(hhmm_(r.entrada)), s = e + num_(r.espera), f = por[r.fila_key] || (por[r.fila_key] = { ini: 0, fim: 0 });
    if (esperaInconsistente_(e, s, tIni, tFim)) return;
    if (e <= tIni && s > tIni) f.ini++;
    if (e <= tFim && s > tFim) f.fim++;
  });
  // Fila na abertura (29/10): a fonte encerra no fechamento quem ficou na fila e registra de novo de manhã, com a espera contando desde
  // o dia anterior. Quem começou a esperar antes da abertura e só saiu da fila depois dela estava na fila às 8h00.
  var abertura = {};
  conv.forEach(function (r) {
    var e = seg(hhmm_(r.entrada)), ini = e - num_(r.espera); if (!(e >= tIni && ini < tIni)) return;
    var a = abertura[r.fila_key] || (abertura[r.fila_key] = { n: 0, blocos: {} }); a.n++;
    for (var bk = Math.floor(tIni / 1800); bk * 1800 + 1799 < e && bk < 48; bk++) a.blocos[bk] = (a.blocos[bk] || 0) + 1;   // ainda esperando no fim do bloco
  });
  var ontem = listarDias_().filter(function (d) { return d < data; }).sort().pop() || null, noite = {};
  if (ontem) {
    ABAS.forEach(function (a) { fimAbaOntem[a] = fechamentoDe_(cfg, ontem, a); });
    var ab8 = 86400 + tIni;
    lerLinhas_('conversas', COL_CONV, ontem).forEach(function (r) {
      var fo = fimAbaOntem[abaF(r.fila_key)], e = seg(hhmm_(r.entrada)), s = e + num_(r.espera);
      if (fo !== '') { var fechO = seg(fo); if (!(e <= fechO && s > fechO)) return; if (esperaInconsistente_(e, s, tIni, fechO)) return; if (madrugadaFalsa_(r, s, fechO, ab8)) return; }
      // fo === '': a aba não operou ontem (ex.: VOC no sábado) — tudo o que entrou fica para hoje
      var f = noite[r.fila_key] || (noite[r.fila_key] = { ficaram: 0, atend_noite: 0, aband_noite: 0, as8h: 0, atend_depois: 0, aband_depois: 0 });
      var at = num_(r.atendida) === 1; f.ficaram++;
      if (s <= ab8) { if (at) f.atend_noite++; else f.aband_noite++; } else { f.as8h++; if (at) f.atend_depois++; else f.aband_depois++; }
    });
  }
  return { inicio: cfg.abertura || '08:00', fim: fech, fim_aba: fimAba, fim_aba_ontem: ontem ? fimAbaOntem : null, tem_inicio: tCorte >= tIni, tem_fim: tCorte >= tFimG, filas: por,
           ontem: ontem, fechamento_ontem: ontem ? fechamentoDe_(cfg, ontem) : null, noite: noite, abertura: abertura };
}

function getConfig_() {
  var sh = aba_('config_painel', COL_CONFIG), out = {}; for (var k in CFG_PAINEL_PADRAO) out[k] = CFG_PAINEL_PADRAO[k];
  if (sh.getLastRow() < 2) { var linhas = Object.keys(CFG_PAINEL_PADRAO).map(function (k) { return [k, CFG_PAINEL_PADRAO[k]]; }); sh.getRange(2, 1, linhas.length, 2).setNumberFormat('@').setValues(linhas); return out; }
  var guardadas = {};
  sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues().forEach(function (r) { var k = String(r[0] || '').trim(); if (k) guardadas[k] = 1; if (k) out[k] = r[1] instanceof Date ? (/_desde$/.test(k) ? isoData_(r[1]) : hhmm_(r[1])) : String(r[1] == null ? '' : r[1]); });
  if (!guardadas.fechamento_desde) {   // 03/11/2026: de segunda a sexta o atendimento passou a ir até 20h00 (antes, 19h00)
    out.fechamento = '20:00'; out.fechamento_anterior = '19:00'; out.fechamento_desde = '2026-11-03';
    var lin = Object.keys(out).map(function (k) { return [k, String(out[k] == null ? '' : out[k])]; });   // grava direto (salvarConfig_ chamaria getConfig_ de novo)
    if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, 2).clearContent();
    sh.getRange(2, 1, lin.length, 2).setNumberFormat('@').setValues(lin);
  }
  if (!guardadas.sab_20h_ok) {   // 30/11/2026: no sábado o 0800 e o Receptivo vão até 20h00 (desde 07/11), como os outros dias; ajuste feito uma vez na config salva
    try { var fpd = JSON.parse(out.fech_por_dia || '{}') || {}; fpd['6'] = fpd['6'] || {}; fpd['6']['0800'] = '20:00'; fpd['6']['Receptivo'] = '20:00'; out.fech_por_dia = JSON.stringify(fpd); } catch (e) {}
    out.sab_20h_ok = '2026-11-30';
    var lin2 = Object.keys(out).map(function (k2) { return [k2, String(out[k2] == null ? '' : out[k2])]; });
    if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, 2).clearContent();
    sh.getRange(2, 1, lin2.length, 2).setNumberFormat('@').setValues(lin2);
  }
  if (out.fechamento === '18:50') { // 25/10: fechamento passou a ser 19h00 em ponto
    out.fechamento = '19:00'; var vv = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues();
    for (var i = 0; i < vv.length; i++) if (String(vv[i][0]).trim() === 'fechamento') sh.getRange(i + 2, 2).setNumberFormat('@').setValue('19:00');
  }
  return out;
}
function salvarConfig_(cfg) {
  var atual = getConfig_(); Object.keys(cfg || {}).forEach(function (k) { if (k in CFG_PAINEL_PADRAO) atual[k] = String(cfg[k] == null ? '' : cfg[k]); });
  var sh = aba_('config_painel', COL_CONFIG), linhas = Object.keys(atual).map(function (k) { return [k, atual[k]]; });
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, 2).clearContent();
  sh.getRange(2, 1, linhas.length, 2).setNumberFormat('@').setValues(linhas);
  return atual;
}
// Horário de fechamento válido para uma data (o novo horário passa a valer a partir de fechamento_novo_desde)
function fechamentoDe_(cfg, dataIso, aba) {
  // fechamento por dia da semana e por aba (config fech_por_dia: {"6":{"0800":"15:00",...}}; "" = sem operação)
  var d = new Date(String(dataIso || '').slice(0, 10) + 'T12:00:00'), dw = isNaN(d) ? -1 : d.getDay(), m = {};
  try { m = JSON.parse(cfg.fech_por_dia || '{}') || {}; } catch (e) { m = {}; }
  if (cfg.fechamento_desde && String(dataIso || '').slice(0, 10) >= cfg.fechamento_desde && dw !== 6) return cfg.fechamento || '20:00';   // desde 03/11: segunda a sexta e domingo até 20h00 (sábado segue o fech_por_dia)
  var dia = m[String(dw)];
  if (dia && aba && Object.prototype.hasOwnProperty.call(dia, aba)) return String(dia[aba] || '');
  if (dia && !aba) { var vs = Object.keys(dia).map(function (k) { return String(dia[k] || ''); }).filter(String).sort(); return vs.length ? vs[vs.length - 1] : ''; }
  if (dw === 6 && cfg.fechamento_sab) return cfg.fechamento_sab;
  if (cfg.fechamento_desde && cfg.fechamento_anterior && String(dataIso || '').slice(0, 10) < cfg.fechamento_desde) return cfg.fechamento_anterior;   // vigência do horário
  return cfg.fechamento || '20:00';
}

function configPublica_(cfg) { return { abertura: cfg.abertura, fechamento: cfg.fechamento, fechamento_sab: cfg.fechamento_sab || '', fech_por_dia: cfg.fech_por_dia || '', fechamento_anterior: cfg.fechamento_anterior || '', fechamento_desde: cfg.fechamento_desde || '' }; }

// Filas novas que nunca foram avisadas (o n8n manda o alerta no Slack e a lista fica na config)
function filasIgnoradas_() { var o = {}; getMapa_().forEach(function (m) { if (String(m.aba) === 'Ignorar') o[normFila_(m.fila_key)] = 1; }); return o; }
// Limpeza única das linhas já gravadas de filas ignoradas (roda na primeira rodada depois desta versão)
function limparIgnoradasUmaVez_(ign) {
  var props = PropertiesService.getScriptProperties(); if (props.getProperty('limpeza_ignoradas_v1')) return;
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('fila_bloco'); if (!sh || sh.getLastRow() < 2) { props.setProperty('limpeza_ignoradas_v1', '1'); return; }
  var n = sh.getLastRow() - 1, cols = sh.getLastColumn(), v = sh.getRange(2, 1, n, cols).getValues();
  var manter = v.filter(function (r) { return !ign[normFila_(r[1])]; });
  if (manter.length < v.length) {
    sh.getRange(2, 1, n, cols).clearContent();
    if (manter.length) { textoNasColunas_(sh, 2, manter.length, COL_BLOCO); sh.getRange(2, 1, manter.length, cols).setValues(manter.map(function (r) { return r.map(function (x, k) { return k === 0 ? isoData_(x) : (x instanceof Date ? hhmm_(x) : x); }); })); }
    if (sh.getMaxRows() > manter.length + 50) sh.deleteRows(manter.length + 2, sh.getMaxRows() - manter.length - 1);
  }
  props.setProperty('limpeza_ignoradas_v1', String(v.length - manter.length));
}
function filasNovasIneditas_(novas) {
  var cfg = getConfig_(), avisadas = []; try { avisadas = JSON.parse(cfg.filas_avisadas || '[]'); } catch (e) { avisadas = []; }
  var ineditas = (novas || []).filter(function (k) { return avisadas.indexOf(k) < 0; });
  if (ineditas.length) salvarConfig_({ filas_avisadas: JSON.stringify(avisadas.concat(ineditas)) });
  return ineditas;
}
function filasNovas_(blocos, mapa) {
  var conhecidas = {};
  mapa.forEach(function (m) { conhecidas[m.fila_key] = true; });
  var novas = {};
  blocos.forEach(function (r) { if (!conhecidas[r.fila_key] && num_(r.entradas) > 0) novas[r.fila_key] = true; });
  return Object.keys(novas).sort();
}

function num_(v) { var n = Number(v); return isFinite(n) ? n : 0; }

// Substitui todas as linhas de uma data numa aba de linhas. Mantém o cabeçalho.
function substituirDia_(nome, cols, data, linhas, manterDias) {
  var sh = aba_(nome, cols);
  var ultima = sh.getLastRow();
  if (ultima > 1) {
    var datas = sh.getRange(2, 1, ultima - 1, 1).getValues();
    var limite = manterDias ? isoDias_(-manterDias) : null;
    var manter = [];
    var tudo = sh.getRange(2, 1, ultima - 1, cols.length).getValues();
    for (var i = 0; i < tudo.length; i++) {
      var d = isoData_(datas[i][0]);
      if (d === data) continue;
      if (limite && d < limite) continue;
      manter.push(tudo[i]);
    }
    if (manter.length !== tudo.length) {
      sh.getRange(2, 1, ultima - 1, cols.length).clearContent();
      if (manter.length) textoNasColunas_(sh, 2, manter.length, cols);
      if (manter.length) sh.getRange(2, 1, manter.length, cols.length).setValues(manter.map(function (r) { return r.map(function (x, k) { return k === 0 ? isoData_(x) : (x instanceof Date ? hhmm_(x) : x); }); }));
      ultima = manter.length + 1;
    }
  }
  if (linhas.length) { textoNasColunas_(sh, ultima + 1, linhas.length, cols); sh.getRange(ultima + 1, 1, linhas.length, cols.length).setValues(linhas); }
}

// Só as colunas de data/hora ficam como texto (o resto continua número)
function textoNasColunas_(sh, linha, n, cols) {
  cols.forEach(function (nome, k) { if (k === 0 || /^(entrada|bloco|corte|atualizado_em)$/.test(nome)) sh.getRange(linha, k + 1, n, 1).setNumberFormat('@'); });
}

// A planilha converte '2026-10-22' e '08:04' em data/hora; toda leitura passa por aqui
function isoData_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone() || 'America/Sao_Paulo', 'yyyy-MM-dd');
  return String(v || '').slice(0, 10);
}
function hhmm_(v) {
  if (v instanceof Date) return Utilities.formatDate(v, SpreadsheetApp.getActiveSpreadsheet().getSpreadsheetTimeZone() || 'America/Sao_Paulo', 'HH:mm');
  var s = String(v || ''); var m = s.match(/(\d{1,2}):(\d{2})/); return m ? ('0' + m[1]).slice(-2) + ':' + m[2] : s;
}

function isoDias_(n) {
  var d = new Date(); d.setDate(d.getDate() + n);
  return Utilities.formatDate(d, 'America/Sao_Paulo', 'yyyy-MM-dd');
}

function aba_(nome, cols) {
  var ss = SpreadsheetApp.getActiveSpreadsheet();
  var sh = ss.getSheetByName(nome);
  if (sh && sh.getLastColumn() < cols.length) sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold'); // colunas novas (ex.: CSAT)
  if (!sh) {
    sh = ss.insertSheet(nome);
    sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');
    sh.setFrozenRows(1);
    if (nome === 'mapa_filas') {
      sh.getRange(2, 1, MAPA_INICIAL.length, 4).setNumberFormat('@').setValues(MAPA_INICIAL);
    }
  }
  return sh;
}

// ─────────────────────────────────────────────────────────────────────────────
// Estado (JSON em pedaços)
// ─────────────────────────────────────────────────────────────────────────────
function escreverEstado_(obj) {
  var sh = aba_('estado', ['json']);
  var s = JSON.stringify(obj), partes = [];
  for (var i = 0; i < s.length; i += ESTADO_PEDACO) partes.push([s.slice(i, i + ESTADO_PEDACO)]);
  sh.clearContents();
  sh.getRange(1, 1).setValue('json');
  sh.getRange(2, 1, partes.length, 1).setValues(partes);
}

function lerEstado_() {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('estado');
  if (!sh || sh.getLastRow() < 2) return null;
  var v = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues().map(function (r) { return String(r[0]); }).join('');
  try { return JSON.parse(v); } catch (e) { return null; }
}

// ─────────────────────────────────────────────────────────────────────────────
// Mapa de filas
// ─────────────────────────────────────────────────────────────────────────────
function getMapa_() {
  var sh = aba_('mapa_filas', COL_MAPA);
  var n = sh.getLastRow();
  if (n < 2) return [];
  return sh.getRange(2, 1, n - 1, 4).getValues()
    .filter(function (r) { return String(r[0]).trim(); })
    .map(function (r) { var aba = String(r[2] || 'Demais Filas'); if (aba === '800') aba = '0800'; return { fila_key: normFila_(r[0]), nome: String(r[1] || r[0]), aba: aba, ordem: num_(r[3]) }; });
}

function salvarMapa_(mapa) {
  var sh = aba_('mapa_filas', COL_MAPA);
  var agora = new Date().toISOString();
  var linhas = mapa.map(function (m) { return [normFila_(m.fila_key), m.nome || m.fila_key, m.aba || 'Demais Filas', num_(m.ordem), agora]; });
  if (sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, COL_MAPA.length).clearContent();
  if (linhas.length) sh.getRange(2, 1, linhas.length, COL_MAPA.length).setNumberFormat('@').setValues(linhas);
  // o estado guarda a lista de filas novas: recalcula com o mapa novo
  var est = lerEstado_();
  if (est) { est.filas_novas = filasNovas_(est.blocos || [], getMapa_()); escreverEstado_(est); }
}

// Mesma normalização da query: maiúsculas, sem acentos/caracteres estranhos, espaços simples
function normFila_(s) {
  return String(s || '').toUpperCase().replace(/[^A-Z0-9 _-]/g, '').replace(/ +/g, ' ').trim();
}

// ─────────────────────────────────────────────────────────────────────────────
// Pessoas — MESMAS funções e regras do Painel Backlog 2.0 (Code.gs), portadas em 24/10/2026:
//   lerHeadcountCustomer_, casarHeadcount_, normNome_, normCoord_, dataNum_, lerHistGestao_, coordDoPeriodo_,
//   montarContextoHistorico_, contextoHistorico_, limparCacheHistorico, reclassificarReg_ (adaptada para
//   receber {data, pessoas}), reclassificarPeloHeadcount_, feriasLista_ (+ helpers).
// Regras: quem é Customer = Headcount (por e-mail; se não achar, pelo nome); coordenação do dia = período do
// histórico de gestão que cobre o dia (a linha sem data fim é a coordenação atual e vale sobre o Headcount,
// exceto Pessoa E/Coordenação D/Pessoa F); quem saiu do Customer entra pelo histórico; produção depois do desligamento
// vai para a última coordenação; novatos entram pelo Headcount atual desde a admissão.
// ─────────────────────────────────────────────────────────────────────────────
var HEADCOUNT_SS_ID = HEADCOUNT_ID, HIST_GESTAO_SS_ID = GESTAO_ID, HIST_GESTAO_GID = GESTAO_GID, FERIAS_PLANILHA_ID = FERIAS_ID;
var CONFIG_PADRAO = { aliases: [['IA & Automação', 'Coordenação A'], ['Rotinas', 'Coordenação A'], ['Coordenação B', 'Coordenação B'], ['Coordenação C', 'Coordenação C']] };
var CONTAS_CUSTOMER = { 'usuario.lote@exemplo.com': {nome: 'usuario.lote (conta de lote)', coord: 'Coordenação A', funcao: 'Conta de lote (automação)'} };
var COORD_SEMPRE_HEADCOUNT_ = {'usuario.01@exemplo.com': 1, 'usuario.02@exemplo.com': 1, 'usuario.03@exemplo.com': 1};
var CTX_HIST_TTL = 600;
var __CFG = null;
function cfg_() {
  if (!__CFG) { var an = {}; CONFIG_PADRAO.aliases.forEach(function(p) { an[normNome_(p[0])] = p[1]; }); __CFG = {aliasesNorm: an}; }
  return __CFG;
}
function contaCustomer_(k) { return CONTAS_CUSTOMER[String(k || '').trim().toLowerCase()] || null; }

function normNome_(s) {
  s = String(s || '');
  try { s = s.normalize('NFD').replace(/[\u0300-\u036f]/g, ''); } catch (e) {}
  return s.toLowerCase().replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();
}
// "IA & Automação" não é coordenação própria: quem está nela fica sob o Coordenação A.
function normCoord_(c) {
  var s = String(c || '').trim();
  var n = normNome_(s);
  var ALIAS = cfg_().aliasesNorm;
  return ALIAS[n] || s;
}

function lerHeadcountCustomer_() {
  var ss = SpreadsheetApp.openById(HEADCOUNT_SS_ID);
  var sh = null;
  ss.getSheets().forEach(function(s) { if (s.getSheetId() === HEADCOUNT_GID) sh = s; });
  if (!sh) throw new Error('aba do Headcount Consolidado não encontrada (gid ' + HEADCOUNT_GID + ')');
  var v = sh.getDataRange().getDisplayValues();
  var H = v[0].map(function(x) { return String(x).trim(); });
  var iN = H.indexOf('colaborador'), iE = H.indexOf('email'), iC = H.indexOf('Coordenação/Gerencia'), iF = H.indexOf('funcao'), iA = H.indexOf('admissao');
  if (iN < 0 || iE < 0) throw new Error('colunas colaborador/email não encontradas no headcount');
  var out = [];
  for (var r = 1; r < v.length; r++) {
    var em = String(v[r][iE] || '').trim().toLowerCase(), nm = String(v[r][iN] || '').trim();
    if (!em && !nm) continue;
    out.push({email: em, nome: nm, coord: normCoord_(iC >= 0 ? String(v[r][iC] || '').trim() : ''),
              funcao: iF >= 0 ? String(v[r][iF] || '').trim() : '', adm: iA >= 0 ? String(v[r][iA] || '').trim() : '', tok: normNome_(nm).split(' ')});
  }
  return out;
}

// 1º pelo e-mail; se não achar, pelo nome (só vincula quando há um único candidato cujo primeiro nome é igual
// e que contém todos os nomes da produção).
function casarHeadcount_(chave, hc, idxEmail, chavesProducao) {
  var k = String(chave || '').trim(), kl = k.toLowerCase();
  var ehEmail = kl.indexOf('@') > 0;
  if (ehEmail && idxEmail[kl]) return {h: idxEmail[kl], via: 'email'};
  var base = ehEmail ? kl.split('@')[0].replace(/[._\d-]+/g, ' ') : k;
  var tk = normNome_(base).split(' ').filter(function(t) { return t.length > 1; });
  if (tk.length < 2) return null;
  var cands = hc.filter(function(h) {
    return h.tok[0] === tk[0] && tk.every(function(t) { return h.tok.indexOf(t) >= 0; });
  });
  if (cands.length !== 1) return null;
  if (ehEmail && cands[0].email && chavesProducao[cands[0].email]) return null;
  return {h: cands[0], via: 'nome'};
}

function dataNum_(s) {
  var p = String(s || '').trim().split(/[\/\-\.]/);
  if (p.length !== 3) return 0;
  if (p[0].length === 4) return (+p[0]) * 10000 + (+p[1]) * 100 + (+p[2]); // yyyy-mm-dd
  var y = +String(p[2]).replace(/\D.*$/, ''); if (y < 100) y += 2000;
  return y * 10000 + (+p[1]) * 100 + (+p[0]);
}

function lerHistGestao_() {
  var ss = SpreadsheetApp.openById(HIST_GESTAO_SS_ID), sh = null;
  ss.getSheets().forEach(function(s) { if (s.getSheetId() === HIST_GESTAO_GID) sh = s; });
  if (!sh) return null;
  var v = sh.getDataRange().getDisplayValues();
  var H = v[0].map(function(x) { return normNome_(x); });
  var iE = H.indexOf('email do analista'), iL = H.indexOf('lider'), iC = H.indexOf('coordenacao'),
      iI = H.indexOf('data inicio'), iF = H.indexOf('data fim'), iM = H.indexOf('motivo');
  if (iE < 0) iE = 0; if (iL < 0) iL = 2; if (iC < 0) iC = 3; if (iI < 0) iI = 5; if (iF < 0) iF = 6; if (iM < 0) iM = 7;
  var porEmail = {}, lider = {};
  for (var r = 1; r < v.length; r++) {
    var em = String(v[r][iE] || '').trim().toLowerCase(); if (!em) continue;
    var row = {lider: String(v[r][iL] || '').trim(), coord: normCoord_(String(v[r][iC] || '').trim()),
               ini: dataNum_(v[r][iI]), fim: dataNum_(v[r][iF]), fimTxt: String(v[r][iF] || '').trim(), motivo: String(v[r][iM] || '').trim()};
    (porEmail[em] = porEmail[em] || []).push(row);
    if (row.lider && row.coord) { var kl = normNome_(row.lider); (lider[kl] = lider[kl] || []).push({ini: row.ini, coord: row.coord}); }
  }
  return {porEmail: porEmail, lider: lider};
}

// Coordenação do período: a da própria linha; se vazia, a do líder na data mais próxima.
function coordDoPeriodo_(hg, row) {
  if (row.coord) return row.coord;
  var l = hg.lider[normNome_(row.lider)]; if (!l || !l.length) return '';
  var melhor = '', dist = Infinity;
  l.forEach(function(x) { var d = Math.abs(x.ini - row.ini); if (d < dist) { dist = d; melhor = x.coord; } });
  return melhor;
}

// Índice compacto dos ex-Customer, montado a partir do Headcount + histórico de gestão (cache de 10 min).
function montarContextoHistorico_() {
  var coords = {}, hcEmails = {};
  lerHeadcountCustomer_().forEach(function(h) { if (h.coord) coords[h.coord] = 1; if (h.email) hcEmails[h.email] = h.coord || 1; });
  coords['Coordenação A'] = 1;
  var hg = lerHistGestao_(), idx = {};
  if (hg) Object.keys(hg.porEmail).forEach(function(em) {
    var rows = hg.porEmail[em], per = [];
    // Quem não está no Headcount só volta a contar se de fato SAIU (último período encerrado).
    var ultimo = rows.reduce(function(x, y) { return (y.ini > x.ini) ? y : x; });
    if (!hcEmails[em] && !ultimo.fim && !/desligamento/i.test(ultimo.motivo || '')) return;
    // [início, fim, coordenação, 1 se é o período atual (em aberto)]
    rows.forEach(function(r) { var c = coordDoPeriodo_(hg, r); if (c && coords[c] && r.ini) per.push([r.ini, r.fim || 0, c, r.fim ? 0 : 1]); });
    if (!per.length) return;
    var s = '';
    if (!hcEmails[em]) {
      var ult = rows.reduce(function(x, y) { return (y.ini > x.ini) ? y : x; });
      s = /desligamento/i.test(ult.motivo) ? (ult.fimTxt ? 'desligado em ' + ult.fimTxt.slice(0, 5) : 'desligado')
        : (ult.fim ? 'saiu do Customer em ' + ult.fimTxt.slice(0, 5) : 'não está no headcount atual');
    }
    idx[em] = {p: per, s: s, hc: hcEmails[em] ? 1 : 0};
  });
  // Headcount atual (coordenação, cargo, nome e admissão) para quem entrou no Headcount depois de já ter produção
  var hcAtual = {};
  lerHeadcountCustomer_().forEach(function(h) { if (h.email && h.coord) hcAtual[String(h.email).toLowerCase()] = {c: h.coord, f: h.funcao || '', n: h.nome || '', a: dataNum_(h.adm || '')}; });
  return {coords: coords, idx: idx, hcAtual: hcAtual};
}

function contextoHistorico_() {
  var cache = CacheService.getScriptCache();
  try {
    var n = cache.get('ctxhist3_n');
    if (n) {
      var keys = []; for (var i = 0; i < +n; i++) keys.push('ctxhist3_' + i);
      var parts = cache.getAll(keys), s = '';
      for (var j = 0; j < +n; j++) { if (parts['ctxhist3_' + j] == null) { s = null; break; } s += parts['ctxhist3_' + j]; }
      if (s) return JSON.parse(s);
    }
  } catch (e) {}
  var ctx = montarContextoHistorico_();
  try {
    var str = JSON.stringify(ctx), obj = {}, k = 0;
    for (var p = 0; p < str.length; p += 40000) { obj['ctxhist3_' + k] = str.substring(p, p + 40000); k++; }
    obj['ctxhist3_n'] = String(k);
    cache.putAll(obj, CTX_HIST_TTL);
  } catch (e) { console.error('cache ctxhist: ' + e); }
  return ctx;
}

// Rodar pelo editor para forçar releitura imediata (ex.: logo após editar o histórico de gestão).
function limparCacheHistorico() {
  var cache = CacheService.getScriptCache(), n = +(cache.get('ctxhist3_n') || 0), keys = ['ctxhist3_n', 'hc_v1', 'ferias_v3', 'fotos_tw_v1'];
  for (var i = 0; i < Math.max(n, 20); i++) keys.push('ctxhist3_' + i);
  cache.removeAll(keys);
  console.log('cache do histórico de gestão limpo');
}

function reclassificarPeloHeadcount_(p, em, d, ctx) {
  var h = ctx && ctx.hcAtual && ctx.hcAtual[em]; if (!h || !h.c) return false;
  if (h.a && d && d < h.a) return false; // antes da admissão não muda
  p.hc = true; p.coord = h.c; if (!p.funcao) p.funcao = h.f; if (!p.nome) p.nome = h.n; p.via = 'hc_posterior';
  return true;
}

// reg = {data: 'dd/mm/aaaa', pessoas: {id: {email, nome, coord, funcao, hc}}} — igual ao Backlog 2.0
function reclassificarReg_(reg, ctx) {
  if (!ctx || !ctx.idx || !reg || !reg.pessoas) return reg;
  var d = dataNum_(reg.data);
  Object.keys(reg.pessoas).forEach(function(id) {
    var p = reg.pessoas[id]; if (!p.email) return;
    var ccFixa = contaCustomer_(p.email);
    if (ccFixa) { p.hc = true; p.coord = ccFixa.coord; p.funcao = ccFixa.funcao; if (!p.nome) p.nome = ccFixa.nome; p.via = 'conta_customer'; delete p.saida; return; }
    if (p.hc) {
      // Quem já conta como Customer: nos períodos encerrados usa a coordenação da época;
      // no período atual (em aberto) mantém a do Headcount, que é a fonte oficial de hoje.
      var eh = ctx.idx[String(p.email).toLowerCase()];
      if (!eh) return;
      var perH = null; eh.p.forEach(function(x) { if (x[0] <= d && (!x[1] || d <= x[1]) && (!perH || x[0] >= perH[0])) perH = x; });
      if (perH && perH[2] && perH[2] !== p.coord && !COORD_SEMPRE_HEADCOUNT_[String(p.email).toLowerCase()]) { p.coordHoje = p.coord; p.coord = perH[2]; }
      return;
    }
    var em = String(p.email).toLowerCase();
    var e = ctx.idx[em];
    if (!e) { reclassificarPeloHeadcount_(p, em, d, ctx); return; }
    var c = '';
    var cIni = 0; e.p.forEach(function(x) { if (x[0] <= d && (!x[1] || d <= x[1]) && x[0] >= cIni) { c = x[2]; cIni = x[0]; } });
    // produção depois do desligamento conta para a última coordenação da pessoa
    if (!c && !e.hc && /^desligado/.test(e.s || '')) { var ult = null; e.p.forEach(function(x) { if (x[1] && x[1] < d && (!ult || x[1] > ult[1])) ult = x; }); if (ult) c = ult[2]; }
    if (!c) { reclassificarPeloHeadcount_(p, em, d, ctx); return; }
    p.hc = true; p.coord = c;
    if (e.hc) { p.via = 'hc_posterior'; }
    else { p.via = 'historico'; if (e.s) p.saida = e.s; }
  });
  return reg;
}

// ── Férias (planilha Central de Indicadores - Férias, aba Consolidado/26) — igual ao Backlog 2.0 ──
function feriasNorm_(s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().replace(/\s+/g, ' ').trim(); }
function feriasTok_(s) { var ign = {DA: 1, DE: 1, DO: 1, DAS: 1, DOS: 1, E: 1}; return feriasNorm_(s).split(' ').filter(function(t) { return t && !ign[t]; }); }
function feriasNomeCasa_(a, b) { var A = feriasTok_(a), B = feriasTok_(b); if (A.length < 2 || B.length < 2 || A[0] !== B[0]) return false; var me = A.length <= B.length ? A : B, ma = me === A ? B : A; return me.every(function(t) { return ma.indexOf(t) >= 0; }); }
function feriasDtTxt_(d, tz) { return Utilities.formatDate(d, tz || 'America/Sao_Paulo', 'dd/MM/yyyy'); }
function feriasDtNum_(s) { var p = String(s).split('/'); return +(p[2] + p[1] + p[0]); }
function feriasLista_() {
  var c = CacheService.getScriptCache(), raw = null; try { raw = c.get('ferias_v3'); } catch (e) {}
  if (raw) { try { return JSON.parse(raw); } catch (e) {} }
  var out = [];
  try {
    var ss = SpreadsheetApp.openById(FERIAS_PLANILHA_ID), sh = ss.getSheetByName('Consolidado/26'), tzF = ss.getSpreadsheetTimeZone() || 'UTC';
    var hc = ss.getSheetByName('Headcount Consolidado'), hcL = [];
    if (hc && hc.getLastRow() > 1) hc.getRange(2, 2, hc.getLastRow() - 1, 3).getValues().forEach(function(r) { var em = String(r[2] || '').toLowerCase().trim(); if (r[0] && /@/.test(em)) hcL.push({nome: String(r[0]), email: em}); });
    var vals = sh.getDataRange().getValues(), vistos = {};
    for (var i = 1; i < vals.length; i++) {
      var r = vals[i]; if (!r[0] || !(r[3] instanceof Date) || !(r[4] instanceof Date)) continue;
      var em = String(r[6] || '').toLowerCase().trim(), via = 'email';
      if (!/@/.test(em)) { var cand = {}; hcL.forEach(function(h) { if (feriasNomeCasa_(h.nome, r[0])) cand[h.email] = 1; }); var ks = Object.keys(cand); em = ks.length === 1 ? ks[0] : ''; via = em ? 'nome (headcount)' : ''; }
      var ini = feriasDtTxt_(r[3], tzF), fim = feriasDtTxt_(r[4], tzF), chave = (em || feriasNorm_(r[0])) + '|' + ini + '|' + fim;
      if (vistos[chave]) continue; vistos[chave] = 1;
      out.push({nome: String(r[0]), email: em, ini: ini, fim: fim, dias: +r[5] || null, via: via});
    }
  } catch (e) { console.error('ferias: ' + e); }
  try { c.put('ferias_v3', JSON.stringify(out), 1800); } catch (e) {}
  return out;
}
function emFerias_(email, dBR, lista) {
  var d = feriasDtNum_(dBR), em = String(email || '').toLowerCase();
  for (var i = 0; i < lista.length; i++) { var f = lista[i]; if (f.email === em && feriasDtNum_(f.ini) <= d && d <= feriasDtNum_(f.fim)) return true; }
  return false;
}

// Fotos do Slack por e-mail (aba fotos_slack da planilha do Painel Backlog 2.0), em cache por 30 min
function fotosSlack_() {
  var c = CacheService.getScriptCache(), raw = null; try { raw = c.get('fotos_tw_v1'); } catch (e) {}
  if (raw) { try { return JSON.parse(raw); } catch (e) {} }
  var m = {};
  try {
    var sh = SpreadsheetApp.openById(BACKLOG_SS_ID).getSheetByName(ABA_FOTOS_SLACK);
    if (sh && sh.getLastRow() > 1) sh.getRange(2, 1, sh.getLastRow() - 1, 2).getValues().forEach(function (r) { var em = String(r[0] || '').toLowerCase().trim(), ft = String(r[1] || '').trim(); if (em && /^https:\/\//.test(ft)) m[em] = ft; });
  } catch (e) { console.error('fotos: ' + e); }
  try { c.put('fotos_tw_v1', JSON.stringify(m), 1800); } catch (e) {}
  return m;
}

// Headcount em cache (30 min)
function headcountCache_() {
  var cache = CacheService.getScriptCache(); var c = cache.get('hc_v1');
  if (c) { try { return JSON.parse(c); } catch (e) {} }
  var hc = lerHeadcountCustomer_();
  try { cache.put('hc_v1', JSON.stringify(hc), 1800); } catch (e) {}
  return hc;
}

// Classifica os agentes de um dia: devolve { email: {nome, coord, funcao, adm (dd/mm/aaaa), hc, via, saida, ferias, coordHoje} }
// Mesma sequência do Backlog: casarHeadcount_ (e-mail → nome) e depois reclassificarReg_ com o histórico de gestão.
function classificarPessoas_(emails, dataISO) {
  var dataBR = String(dataISO).slice(8, 10) + '/' + String(dataISO).slice(5, 7) + '/' + String(dataISO).slice(0, 4);
  var hc = headcountCache_(), idx = {}; hc.forEach(function(h) { if (h.email) idx[h.email] = h; });
  var chavesProducao = {}; emails.forEach(function(k) { chavesProducao[String(k).toLowerCase()] = 1; });
  var pessoas = {};
  emails.forEach(function(k) {
    var cc = contaCustomer_(k);
    var c = cc ? {h: {email: String(k).trim().toLowerCase(), nome: cc.nome, coord: cc.coord, funcao: cc.funcao}, via: 'conta_customer'} : casarHeadcount_(k, hc, idx, chavesProducao);
    var em = String(k).trim().toLowerCase();
    pessoas[em] = {email: em, nome: c ? c.h.nome : '', coord: c ? c.h.coord : '', funcao: c ? c.h.funcao : '', adm: c && c.h.adm ? c.h.adm : '', hc: !!(c && c.h.coord), via: c ? c.via : ''};
  });
  try { reclassificarReg_({data: dataBR, pessoas: pessoas}, contextoHistorico_()); } catch (e) { console.error('reclassificar: ' + e); }
  var fer = feriasLista_(), fotos = fotosSlack_();
  Object.keys(pessoas).forEach(function(em) { var p = pessoas[em]; p.ferias = emFerias_(em, dataBR, fer); if (!p.adm && idx[em] && idx[em].adm) p.adm = idx[em].adm; if (fotos[em]) p.foto = fotos[em]; });
  return pessoas;
}

// ─────────────────────────────────────────────────────────────────────────────
// Chamadas do painel (google.script.run)
// ─────────────────────────────────────────────────────────────────────────────
// ⚙: quem atendeu nas filas do painel (desde 16/06) e não está no Headcount nem no histórico de gestão (sai como 'Fora do Customer' ou sem coordenação)
function getPessoasNaoIdentificadas(forcar) {
  var cache = CacheService.getScriptCache(), c = forcar ? null : cache.get('pessoas_nao_ident2');
  if (c) return c;
  var hoje = Utilities.formatDate(new Date(), 'America/Sao_Paulo', 'yyyy-MM-dd');
  var l = JSON.parse(getHistoricoAgentes('2026-06-16', hoje)), abaDe = {};
  getMapa_().forEach(function (m) { abaDe[normFila_(m.fila_key)] = m.aba; });
  var at = {}, ult = {}, abas = {};
  l.forEach(function (r) { var a = abaDe[normFila_(r.fila_key || '')]; if (!a || a === 'Ignorar' || a === 'Demais Filas') return;   // só as áreas do Customer (quem só atende Demais Filas é de outra área) var e = String(r.agente || '').toLowerCase(); if (!e) return;
    at[e] = (at[e] || 0) + (Number(r.atendidas) || 0); if (!ult[e] || r.ult > ult[e]) ult[e] = r.ult; (abas[e] = abas[e] || {})[a] = 1; });
  var out = [];
  Object.keys(at).forEach(function (e) { var d = String(ult[e] || hoje).slice(0, 10), p = classificarPessoas_([e], d)[e] || {};
    if (!p.hc || !p.coord) out.push({ email: e, atendidas: at[e], ultimo_dia: d, abas: Object.keys(abas[e]), motivo: !p.hc && !p.nome ? 'não está no Headcount nem no histórico de gestão' : (!p.coord ? 'sem coordenação no período' : 'fora do Customer') }); });
  out.sort(function (a, b) { return b.atendidas - a.atendidas; });
  var s = JSON.stringify({ gerado_em: new Date().toISOString(), pessoas: out });
  try { cache.put('pessoas_nao_ident2', s, 21600); } catch (e) {}
  return s;
}

function pollDados() {
  try { migrarRetencao_(); } catch (eM) { console.error('migrarRetencao: ' + eM); }
  var est = lerEstado_(), pessoas = {};
  if (est && est.producao) {
    var ems = {}; est.producao.forEach(function(r) { if (r.agente) ems[String(r.agente).toLowerCase()] = 1; });
    try { pessoas = classificarPessoas_(Object.keys(ems), est.data); } catch (e) { console.error('pessoas: ' + e); }
  }
  if (est && est.blocos) recepFaixas_(est.blocos);   // Receptivo: faixas de 3 e 10 min
  return JSON.stringify({ estado: est, mapa: getMapa_(), pessoas: pessoas, dias: listarDias_() });
}

// Lista de datas com dados na aba fila_bloco (para o Histórico; a leitura de um dia é feita por getDia)
function listarDias_() {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('fila_bloco');
  if (!sh || sh.getLastRow() < 2) return [];
  var v = sh.getRange(2, 1, sh.getLastRow() - 1, 1).getValues(), set = {};
  v.forEach(function (r) { var d = isoData_(r[0]); if (d) set[d] = 1; });
  return Object.keys(set).sort();
}

// Devolve blocos + produção de um dia (Histórico)
function getDia(data) {
  data = String(data || '').slice(0, 10);
  var prod = lerLinhas_('producao_agente', COL_PROD, data), ems = {}; prod.forEach(function(r) { if (r.agente) ems[String(r.agente).toLowerCase()] = 1; });
  var pessoas = {}; try { pessoas = classificarPessoas_(Object.keys(ems), data); } catch (e) {}
  return JSON.stringify({ data: data, blocos: recepFaixas_(lerLinhas_('fila_bloco', COL_BLOCO, data)), producao: prod, pessoas: pessoas });
}

// Devolve as conversas de um dia (listas clicáveis) — opcionalmente só de uma fila
function getConversas(data, fila_key) {
  data = String(data || '').slice(0, 10);
  var rows = lerLinhas_('conversas', COL_CONV, data);
  if (fila_key) rows = rows.filter(function (r) { return r.fila_key === fila_key; });
  try { var api = convPelaApi_(data, fila_key, rows); if (api) return JSON.stringify(api); } catch (e) {}   // com a lista da API, os modais batem com a linha da hora
  return JSON.stringify(rows);
}
function apiSalvarConv_(b) {   // lista de ligações pela API da Twilio, por dia (Histórico)
  var porData = {};
  (b.linhas || []).forEach(function (r) { var d = String(r.data || b.data || '').slice(0, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return; (porData[d] = porData[d] || []).push(COL_ACONV.map(function (c) { var v = r[c] === undefined || r[c] === null ? '' : r[c]; return c === 'data' ? d : ((c === 'entrada' || c === 'fim') && v !== '' ? "'" + v : v); })); });   // horários como texto (a planilha não converte em data)
  Object.keys(porData).forEach(function (d) { histSubstituirDia_('api_conv', COL_ACONV, d, porData[d]); });
  return { ok: true, api: 'conv', dias: Object.keys(porData).length, linhas: (b.linhas || []).length };
}
function convPelaApi_(data, fila_key, dbRows) {   // monta a lista dos modais pela API e aproveita link, TMA e CSAT do Databricks quando a ligação existe lá
  var api = lerHist_('api_conv', COL_ACONV, function (x) { return x === data; }).filter(function (r) { var s = String(r.situacao); return s === 'atendida' || s === 'abandono' || s === 'aguardando'; });   // linhas *_ant (entrou em outro dia) só servem para juntar a tarefa entre dias
  if (fila_key) api = api.filter(function (r) { return r.fila_key === fila_key; });
  if (!api.length) return null;
  var hhmm = function (v) { return v instanceof Date ? Utilities.formatDate(v, 'GMT-03:00', 'HH:mm:ss') : String(v || ''); };
  api.forEach(function (r) { r.entrada = hhmm(r.entrada); r.fim = hhmm(r.fim); });
  var hm = function (s) { var m = String(s || '').match(/(\d{1,2}):(\d{2})(?::(\d{2}))?/); return m ? (+m[1]) * 60 + (+m[2]) + (+(m[3] || 0)) / 60 : null; };
  var usados = {};
  var achar = function (r, atend) {
    var t = hm(r.entrada), ag = String(r.agente || '').toLowerCase(), melhor = -1, dif = 1e9;
    dbRows.forEach(function (x, i) {
      if (usados[i] || (String(x.atendida) === '1') !== atend || x.fila_key !== r.fila_key) return;
      if (atend && ag && String(x.agentes || '').toLowerCase().indexOf(ag) < 0) return;
      var dd = Math.abs(hm(x.entrada) - t); if (dd <= 3 && dd < dif) { dif = dd; melhor = i; }
    });
    if (melhor >= 0) usados[melhor] = 1; return melhor >= 0 ? dbRows[melhor] : null;
  };
  return api.sort(function (a, b) { return String(a.entrada).localeCompare(String(b.entrada)); }).map(function (r) {
    var atend = String(r.situacao) === 'atendida', agu = String(r.situacao) === 'aguardando', x = agu ? {} : (achar(r, atend) || {});   // aguardando: ainda na fila na hora da consulta
    return { data: data, fila_key: r.fila_key, link: x.link || '', entrada: String(r.entrada).slice(0, 5), espera: num_(r.espera), atendida: atend ? 1 : 0,
      tma: x.tma === undefined ? '' : x.tma, tmr: x.tmr === undefined ? '' : x.tmr, tmpr: x.tmpr === undefined ? '' : x.tmpr, transf: x.transf || 0,
      agentes: atend ? (r.agente || x.agentes || '') : (x.agentes || ''), nota: x.nota === undefined ? '' : x.nota, csat_res: x.csat_res || '',
      fonte: x.link || x.tma ? 'api+databricks' : 'api', motivo: atend ? '' : String(r.motivo || ''), tel: String(r.tel || ''), situacao: String(r.situacao || '') };
  });
}

function lerLinhas_(nome, cols, data) {
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName(nome);
  if (!sh || sh.getLastRow() < 2) return [];
  var v = sh.getRange(2, 1, sh.getLastRow() - 1, cols.length).getValues(), out = [];
  for (var i = 0; i < v.length; i++) {
    if (isoData_(v[i][0]) !== data) continue;
    var o = {}; for (var c = 0; c < cols.length; c++) { var x = v[i][c]; o[cols[c]] = c === 0 ? isoData_(x) : (x instanceof Date ? hhmm_(x) : x); }
    out.push(o);
  }
  return out;
}

function salvarMapa(json) { salvarMapa_(JSON.parse(json || '[]')); return 'ok'; }
function salvarConfig(json) { return JSON.stringify(configPublica_(salvarConfig_(JSON.parse(json || '{}')))); }
function getConfig() { return JSON.stringify(configPublica_(getConfig_())); }
function limparCachePessoas() { limparCacheHistorico(); return 'ok'; }

// ─────────────────────────────────────────────────────────────────────────────
// HISTÓRICO (25/10/2026) — planilha separada "Painel Twilio - Histórico"
//   hist_fila_hora   : dia × fila × hora (somas, como a fila_bloco, por hora cheia)
//   hist_agente_hora : dia × fila × agente × hora
//   hist_dia         : dia × fila (somas do dia + o que ficou na fila ao fechamento e como terminou)
// Gravado em toda rodada de fechamento (8h40) e no reprocessamento com hist:true (que NÃO mexe no painel do dia).
// ─────────────────────────────────────────────────────────────────────────────
var HIST_SS_ID = 'COLE_AQUI_O_ID_DA_PLANILHA_5';
var HIST_SOMAS = ['entradas','atendidas','abandonos','transferidas','ate20','ate5min','esp_atend_soma','esp_aband_soma','tma_soma',
                  'tmr_soma','tmr_n','tmpr_soma','tmpr_n','csat_n','csat_soma','csat_sat','csat_res_sim','csat_res_n'];
var COL_HFH  = ['data','fila_key','aba','hora'].concat(HIST_SOMAS).concat(['na_fila_fim','ate30min','tme_n','tma_n','ab_curto','esp_ab_curto','ate3min','ate10min']); var COL_HAH  = ['data','fila_key','aba','agente','hora','atendidas','transferidas','tma_soma','esp_soma','tmr_soma','tmr_n','tmpr_soma','tmpr_n',
                'csat_n','csat_soma','csat_sat','csat_res_sim','csat_res_n','tma_n'];
var COL_HDIA = ['data','fila_key','aba'].concat(HIST_SOMAS).concat(['fila_fechamento','fech_atend_noite','fech_aband_madrugada','fech_ainda_abertura','fechamento','gravado_em','ate30min','tme_n','tma_n','ab_curto','esp_ab_curto','ate3min','ate10min']); function histAba_(nome, cols) {
  var ss = SpreadsheetApp.openById(HIST_SS_ID), sh = ss.getSheetByName(nome);
  if (!sh) {
    sh = ss.insertSheet(nome);
    sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');
    sh.setFrozenRows(1);
    ['Página1', 'Sheet1', 'Planilha1'].forEach(function (n) { var p = ss.getSheetByName(n); if (p && p.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(p); });
  }
  if (sh.getLastColumn() < cols.length) sh.getRange(1, 1, 1, cols.length).setValues([cols]).setFontWeight('bold');   // colunas novas entram no fim: atualiza o cabeçalho
  return sh;
}
var COL_HOC  = ['data','agente','hora','atendeu_0800','atendeu_receptivo','seg_disponivel','seg_com_cliente','seg_em_ligacao','seg_pos','seg_com_cliente_pos'];   // seg_disponivel = Disponível + Pós; seg_pos = só Pós
var COL_HTPA = ['data','agente','hora','ligacoes','tpa_soma_s'];   // TPA do 0800 (Q6) por agente e hora: ligações e soma do TPA em segundos   // ocupação por agente e hora (com pelo menos 1 cliente)
function histSubstituirDia_(nome, cols, data, linhas) {
  var sh = histAba_(nome, cols), n = sh.getLastRow();
  if (n > 1) {
    var col = sh.getRange(2, 1, n - 1, 1).getDisplayValues(), ini = -1, fim = -1, i;
    for (i = 0; i < col.length; i++) if (col[i][0] === data) { if (ini < 0) ini = i; fim = i; }
    if (ini >= 0) {
      var contiguo = true; for (i = ini; i <= fim; i++) if (col[i][0] !== data) { contiguo = false; break; }
      if (contiguo) { if (ini === 0 && fim === col.length - 1) sh.getRange(2, 1, col.length, sh.getLastColumn()).clearContent();   /* a aba só tem este dia: a planilha não deixa apagar todas as linhas, então limpa o conteúdo */ else sh.deleteRows(ini + 2, fim - ini + 1); }
      else for (i = col.length - 1; i >= 0; i--) if (col[i][0] === data) sh.deleteRow(i + 2);
    }
  }
  if (linhas.length) {
    var r0 = sh.getLastRow() + 1;
    sh.getRange(r0, 1, linhas.length, 3).setNumberFormat('@');   // data, fila e aba como texto (a aba 0800 não pode virar 800)
    sh.getRange(r0, 1, linhas.length, cols.length).setValues(linhas);
  }
  return linhas.length;
}
function gravarHistorico_(b) {
  var data = String(b.data || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) throw new Error('data inválida: ' + b.data);
  var ign = filasIgnoradas_(), mapa = getMapa_(), abaDe = {}, cfg = getConfig_(), agora = new Date().toISOString();
  mapa.forEach(function (m) { abaDe[normFila_(m.fila_key)] = m.aba; });
  var aba = function (k) { return abaDe[normFila_(k)] || 'Demais Filas'; };
  // só o que entra no painel: filas mapeadas para uma aba (nada de Ignorar, robôs ou filas não classificadas) e só as horas de operação (8h até a hora do fechamento da aba)
  var mapeada = function (k) { var a = abaDe[normFila_(k)]; return !!a && a !== 'Ignorar' && !ign[normFila_(k)]; };
  var hMax = function (k) { var f = fechamentoDe_(cfg, data, aba(k)); return f ? +String(f).split(':')[0] : 19; };
  var hOk = function (r) { var h = Math.floor(num_(r.blk) / 2); return h >= 8 && h <= hMax(r.fila_key); };
  var blocos = (b.blocos || []).filter(function (r) { return mapeada(r.fila_key) && hOk(r); });
  var prod = (b.producao || []).filter(function (r) { return mapeada(r.fila_key) && hOk(r); });
  var conv = (b.conversas || []).filter(function (r) { return mapeada(r.fila_key); });
  // dia × fila × hora
  var fh = {}, dia = {};
  blocos.forEach(function (r) {
    var h = Math.floor(num_(r.blk) / 2), k = r.fila_key + '|' + h, o = fh[k], d = dia[r.fila_key];
    if (!o) { o = fh[k] = { fila_key: r.fila_key, hora: h, na_fila_fim: 0 }; HIST_SOMAS.forEach(function (c) { o[c] = 0; }); }
    if (!d) { d = dia[r.fila_key] = { fila_key: r.fila_key }; HIST_SOMAS.forEach(function (c) { d[c] = 0; }); }
    HIST_SOMAS.forEach(function (c) { o[c] += num_(r[c]); d[c] += num_(r[c]); }); o.ate30min = (o.ate30min || 0) + num_(r.ate30min); d.ate30min = (d.ate30min || 0) + num_(r.ate30min); ['ab_curto', 'esp_ab_curto', 'ate3min', 'ate10min'].forEach(function (c) { o[c] = (o[c] || 0) + num_(r[c]); d[c] = (d[c] || 0) + num_(r[c]); }); ['tme_n', 'tma_n'].forEach(function (c) { o[c] = (o[c] || 0) + num_(r[c]); d[c] = (d[c] || 0) + num_(r[c]); });
    if (num_(r.blk) % 2 === 1) o.na_fila_fim = num_(r.na_fila_fim);           // fila ao fim da hora (HH:59)
  });
  var lFH = Object.keys(fh).map(function (k) { var o = fh[k];
    return [data, o.fila_key, aba(o.fila_key), o.hora].concat(HIST_SOMAS.map(function (c) { return o[c]; })).concat([o.na_fila_fim, o.ate30min || 0, o.tme_n || 0, o.tma_n || 0, o.ab_curto || 0, o.esp_ab_curto || 0, o.ate3min || 0, o.ate10min || 0]); });
  // dia × fila × agente × hora
  var ah = {}, CA = COL_HAH.slice(5);
  prod.forEach(function (r) {
    var h = Math.floor(num_(r.blk) / 2), ag = String(r.agente || '').toLowerCase(), k = r.fila_key + '|' + ag + '|' + h, o = ah[k];
    if (!o) { o = ah[k] = { fila_key: r.fila_key, agente: ag, hora: h }; CA.forEach(function (c) { o[c] = 0; }); }
    CA.forEach(function (c) { o[c] += num_(r[c]); });
  });
  var lAH = Object.keys(ah).map(function (k) { var o = ah[k];
    return [data, o.fila_key, aba(o.fila_key), o.agente, o.hora].concat(CA.map(function (c) { return o[c]; })); });
  // dia × fila: quem ficou na fila ao fechamento e como terminou
  function seg(hm) { var p = String(hm).split(':'); return (+p[0]) * 3600 + (+p[1]) * 60; }
  var tIni = seg(cfg.abertura || '08:00'), noite = {}, fechF = function (k) { return fechamentoDe_(cfg, data, aba(k)); };
  conv.forEach(function (r) {
    var fa = fechF(r.fila_key); if (fa === '') return; var tFim = seg(fa);
    var e = seg(hhmm_(r.entrada)), s = e + num_(r.espera);
    if (!(e <= tFim && s > tFim) || esperaInconsistente_(e, s, tIni, tFim) || madrugadaFalsa_(r, s, tFim, 86400 + tIni)) return;
    var f = noite[r.fila_key] || (noite[r.fila_key] = { n: 0, at: 0, ab: 0, ainda: 0 });
    f.n++; if (s <= 86400 + tIni) { if (num_(r.atendida) === 1) f.at++; else f.ab++; } else f.ainda++;
  });
  var lD = Object.keys(dia).map(function (k) { var d = dia[k], f = noite[k] || { n: 0, at: 0, ab: 0, ainda: 0 };
    return [data, k, aba(k)].concat(HIST_SOMAS.map(function (c) { return d[c]; })).concat([f.n, f.at, f.ab, f.ainda, fechF(k) || 'sem', agora, d.ate30min || 0, d.tme_n || 0, d.tma_n || 0, d.ab_curto || 0, d.esp_ab_curto || 0, d.ate3min || 0, d.ate10min || 0]); });
  var rOc = null;
  if (b.ocupacao && b.ocupacao.linhas) {   // ocupação (Q5): só quando vem na rodada; o reprocessamento não apaga a já gravada
    var oc = {};
    b.ocupacao.linhas.forEach(function (r) { var k = r.agente + '|' + r.hr; oc[k] = [data, r.agente, num_(r.hr), num_(r.v), num_(r.r), num_(r.disp), num_(r.oc), num_(r.ov), num_(r.dp), num_(r.op)]; });   // já vem por agente e hora
    rOc = histSubstituirDia_('hist_ocupacao_v3', COL_HOC, data, Object.keys(oc).map(function (k) { return oc[k]; }));
  }
  var rTpa = null;
  if (b.tpa && b.tpa.linhas && b.tpa.linhas.length) {   // TPA (Q6): só quando vem; reprocessamento sem TPA não apaga o já gravado
    rTpa = histSubstituirDia_('hist_tpa', COL_HTPA, data, b.tpa.linhas.map(function (r) { return [data, r.agente, num_(r.hr), num_(r.n), num_(r.s)]; }));
  }
  return {
    ok: true, hist: true, data: data, ocupacao: rOc, tpa: rTpa,
    fila_hora: histSubstituirDia_('hist_fila_hora', COL_HFH, data, lFH),
    agente_hora: histSubstituirDia_('hist_agente_hora', COL_HAH, data, lAH),
    dia: histSubstituirDia_('hist_dia', COL_HDIA, data, recepFaixasApi_(data, lD))
  };
}
// Leitura para a aba Histórico do painel: dias de [de, ate] (hist_dia) — o dia completo vem de getHistoricoDia
// Faixas de espera do Receptivo (20 s, 3, 5 e 10 min) pela lista de conversas da API do dia (régua da Twilio, a mesma da tela).
// A consulta do Databricks mede a espera do chat de outro jeito (tempo_de_espera da visão gerencial). Aplica o % da amostra
// da API sobre as atendidas do dia; sem conversas da API para o dia/fila, mantém o que veio. Decisão de 21/12/2026.
function recepFaixasApi_(data, linhas) {
  try {
    if (!linhas || !linhas.length) return linhas;
    var abas = typeof recepAbas_ === 'function' ? recepAbas_() : {};
    var conv = lerHist_('api_conv', COL_ACONV, function (d) { return d === data; });
    if (!conv.length) return linhas;
    var C = {};
    conv.forEach(function (r) {
      if (String(r.situacao) !== 'atendida') return; var e = Number(r.espera); if (isNaN(e)) return;
      var o = C[r.fila_key] || (C[r.fila_key] = { at: 0, a20: 0, a3: 0, a5: 0, a10: 0 });
      o.at++; if (e <= 20) o.a20++; if (e <= 180) o.a3++; if (e <= 300) o.a5++; if (e <= 600) o.a10++;
    });
    linhas.forEach(function (L) {
      var arr = Array.isArray(L), ix = function (c) { return COL_HDIA.indexOf(c); };
      var get = function (c) { return arr ? L[ix(c)] : L[c]; }, set = function (c, v) { if (arr) { if (ix(c) >= 0) L[ix(c)] = v; } else L[c] = v; };
      var fk = get('fila_key'); if ((abas[fk] || get('aba')) !== 'Receptivo') return;
      var o = C[fk], at = num_(get('atendidas')); if (!o || !o.at || !at) return;
      var p = function (x) { return Math.min(Math.round(x / o.at * at), at); };
      set('ate20', p(o.a20)); set('ate5min', p(o.a5)); set('ate3min', p(o.a3)); set('ate10min', p(o.a10));
    });
  } catch (e) { console.log('recepFaixasApi_: ' + e); }
  return linhas;
}
function lerHist_(nome, cols, filtro) {
  var sh = SpreadsheetApp.openById(HIST_SS_ID).getSheetByName(nome); if (!sh || sh.getLastRow() < 2) return [];
  var v = sh.getRange(2, 1, sh.getLastRow() - 1, cols.length).getValues(), out = [];
  v.forEach(function (r) { var d = r[0] instanceof Date ? isoData_(r[0]) : String(r[0]); if (!filtro(d)) return; var o = {}; cols.forEach(function (c, i) { o[c] = i === 0 ? d : r[i]; }); out.push(o); });
  return out;
}
function getHistorico(de, ate) {
  de = String(de || '2000-01-01'); ate = String(ate || '2999-12-31');
  return JSON.stringify(recepFaixas_(fechTexto_(fechApi_(lerHist_('hist_dia', COL_HDIA, function (d) { return d >= de && d <= ate; })))));
}
// 29/12/2026: no modal do dia, entradas, atendidas, abandonos e faixas de espera das filas da API (0800 e Receptivo) vêm da API
// da Twilio, somando os dois blocos de meia hora de cada hora, com a mesma régua da tabela do Histórico (resumo diário da API):
// abandono de até 20 s fica fora das entradas e dos abandonos (vai para ab_curto). Tempos médios, CSAT e agentes seguem do Databricks.
function histFhComApi_(fh, data) {
  var api = [];
  try { api = recepFaixas_(consultaBr_(lerHist_('api_blocos', COL_APIB, function (d) { return d === data; }))); } catch (e) { return fh; }
  if (!api || !api.length) return fh;
  var n = function (v) { return Number(v) || 0; }, G = {}, abaDe = {};
  (fh || []).forEach(function (r) { if (r.aba) abaDe[r.fila_key] = r.aba; });
  api.forEach(function (r) { var h = Math.floor(n(r.blk) / 2), k = r.fila_key + '|' + h, x = G[k] || (G[k] = { fila_key: r.fila_key, hora: h, ent: 0, at: 0, ab: 0, cu: 0, a20: 0, a5: 0, a30: 0, a3: 0, a10: 0, r3: 0, ea: 0, eb: 0 });
    x.ent += n(r.entradas); x.at += n(r.atendidas); x.ab += n(r.abandonos); x.cu += n(r.ab_curto); x.a20 += n(r.ate20); x.a5 += n(r.ate5min); x.a30 += n(r.ate30min);
    x.a3 += n(r.ate3min); x.a10 += n(r.ate10min); if (n(r.__r3) > 0) x.r3 = 1; x.ea += n(r.esp_atend_soma); x.eb += n(r.esp_aband_soma); });
  var idx = {}; (fh || []).forEach(function (r) { idx[r.fila_key + '|' + n(r.hora)] = r; });
  Object.keys(G).forEach(function (k) { var x = G[k], r = idx[k];
    if (!r) { r = { data: data, fila_key: x.fila_key, aba: abaDe[x.fila_key] || '', hora: x.hora }; fh.push(r); idx[k] = r; }
    var cu = Math.min(x.cu, x.ab), at = Math.min(x.at, Math.max(0, x.ent - x.ab));
    r.entradas = Math.max(0, x.ent - cu); r.atendidas = at; r.abandonos = x.ab - cu; r.ab_curto = cu;
    r.ate20 = Math.min(x.a20, at); r.ate5min = Math.min(x.a5, at); r.ate30min = Math.min(x.a30, at);
    if (x.r3) { r.ate3min = Math.min(x.a3, at); r.ate10min = Math.min(Math.max(x.a10, r.ate3min), at); r.__r3 = 1; }
    r.esp_atend_soma = x.ea; r.esp_aband_soma = x.eb; r.tme_n = at; r.__api = 1; });
  // clientes na fila no fechamento: entram na última hora da fila (19h) e o fim do dia mostra quantos esperavam às 20h
  try {
    var dias = {}; lerHist_('api_dias', COL_APID, function (d) { return d === data; }).forEach(function (r) { dias[r.fila_key] = r; });
    var dd = {}; dd[data] = 1; var F = fechMapa_(dd), somaEnt = {}, ult = {};
    Object.keys(G).forEach(function (k) { var x = G[k]; somaEnt[x.fila_key] = (somaEnt[x.fila_key] || 0) + x.ent; if (!(x.fila_key in ult) || x.hora > ult[x.fila_key]) ult[x.fila_key] = x.hora; });
    Object.keys(dias).forEach(function (fk) { if (!(fk in ult)) return; var r = idx[fk + '|' + ult[fk]], f = F[data + '|' + fk]; if (!r) return;
      if (f) r.na_fila_fim = n(f.na_fila);
      var P = n(dias[fk].entradas) - (somaEnt[fk] || 0); if (!(P > 0)) return;
      var y = fechDestino_(f, P); r.entradas = n(r.entradas) + P; r.__fechP = P;
      if (y && !y.aguardando) { r.atendidas = n(r.atendidas) + y.atendidas; r.abandonos = n(r.abandonos) + y.abandonos; r.tme_n = n(r.atendidas); } else { r.aguardando = n(r.aguardando) + P; } });
  } catch (e) {}
  return fh;
}
function getHistoricoDia(data) {
  data = String(data);
  var f = function (d) { return d === data; };
  return JSON.stringify({ fila_hora: histFhComApi_(recepFaixas_(lerHist_('hist_fila_hora', COL_HFH, f)), data), agente_hora: csatVozJuntar_(lerHist_('hist_agente_hora', COL_HAH, f), data, data, null), ocupacao: ocupDiaApi_(data, f), tpa: tpaDiaApi_(data, f) });   // ocupação e TPA da API (Databricks só se a API não tiver o dia)
}
// Histórico: ocupação (0800 e Receptivo) e TPA (0800) somados por dia e aba
function getHistOcupTpa(de, ate) {   // ocupação e TPA por dia: da API da Twilio; o Databricks só nos dias sem dados da API
  de = String(de || '2000-01-01'); ate = String(ate || '2999-12-31');
  var f = function (d) { return d >= de && d <= ate; }, R = {}, temApi = {};
  var pega = function (d, a) { var o = R[d] || (R[d] = {}); return o[a] || (o[a] = { disp: 0, oc: 0, dp: 0, op: 0, n: 0, s: 0 }); };
  lerHist_('api_ocup', COL_AOC, f).forEach(function (r) { var a = Number(r.v) ? '0800' : (Number(r.r) ? 'Receptivo' : null); if (!a) return; temApi[r.data] = 1; var x = pega(r.data, a), disp = Number(r.disp) || 0; x.disp += disp; x.oc += Math.min(Number(r.oc) || 0, disp); idleAgSoma_(x, r.agente, disp, Math.min(Number(r.oc) || 0, disp)); x.dp += Number(r.dp) || 0; x.op += Number(r.op) || 0; });
  var temTpa = {}; lerHist_('api_tpa', COL_ATPA, f).forEach(function (r) { temTpa[r.data] = 1; var x = pega(r.data, '0800'); x.n += Number(r.n) || 0; x.s += Number(r.s) || 0; });
  lerHist_('hist_ocupacao_v3', COL_HOC, f).forEach(function (r) { if (temApi[r.data]) return; var a = Number(r.atendeu_0800) === 1 ? '0800' : (Number(r.atendeu_receptivo) === 1 ? 'Receptivo' : null); if (!a) return; var x = pega(r.data, a); x.disp += Number(r.seg_disponivel) || 0; x.oc += Number(r.seg_com_cliente) || 0; idleAgSoma_(x, r.agente, Number(r.seg_disponivel) || 0, Number(r.seg_com_cliente) || 0); x.dp += Number(r.seg_pos) || 0; x.op += Number(r.seg_com_cliente_pos) || 0; });
  lerHist_('hist_tpa', COL_HTPA, f).forEach(function (r) { if (temTpa[r.data]) return; var x = pega(r.data, '0800'); x.n += Number(r.ligacoes) || 0; x.s += Number(r.tpa_soma_s) || 0; });
  return JSON.stringify(R);
}
// Consolidado: agentes do período (soma de hist_agente_hora por agente × fila) e o dia a dia de um agente
// Idle Médio por agente no Histórico (21/12/2026): por dia e área, [segundos em Disponível ou Pós, segundos com cliente] de cada agente
function idleAgSoma_(x, agente, disp, oc) {
  var k = String(agente || '').trim().toLowerCase(); if (!k || !(disp > 0)) return;
  var g = x.ag || (x.ag = {}), y = g[k] || (g[k] = [0, 0]); y[0] += Math.round(disp); y[1] += Math.round(Math.min(oc || 0, disp));
}

function lerAgentesHist_(de, ate, filtroAg) {
  var sh = SpreadsheetApp.openById(HIST_SS_ID).getSheetByName('hist_agente_hora'); if (!sh || sh.getLastRow() < 2) return [];
  var v = sh.getRange(2, 1, sh.getLastRow() - 1, COL_HAH.length).getValues(), C = COL_HAH.slice(5), out = [];
  v.forEach(function (r) { var d = r[0] instanceof Date ? isoData_(r[0]) : String(r[0]); if (d < de || d > ate) return;
    var ag = String(r[3]).toLowerCase(); if (filtroAg && ag !== filtroAg) return;
    var o = { data: d, fila_key: String(r[1]), agente: ag, hora: Number(r[4]) }; C.forEach(function (c, i) { o[c] = Number(r[5 + i]) || 0; }); out.push(o); });
  return csatVozJuntar_(out, de, ate, filtroAg);   // CSAT do 0800 vem da pesquisa de voz (o banco não tem nota de ligação)
}
function getHistoricoAgentes(de, ate) {   // resultado guardado 30 min no cache (o Consolidado abria lendo a planilha inteira toda vez)
  var ck = 'hag2|' + de + '|' + ate, cache = CacheService.getScriptCache(), hit = null;
  try { var n = Number(cache.get(ck + '|n') || 0); if (n) { var ps = cache.getAll(Array.apply(null, Array(n)).map(function (_, i) { return ck + '|' + i; })); hit = ''; for (var i = 0; i < n; i++) { if (ps[ck + '|' + i] == null) { hit = null; break; } hit += ps[ck + '|' + i]; } } } catch (eC) { hit = null; }
  if (hit) return hit;
  var out = getHistoricoAgentesSemCache_(de, ate);
  try { var parts = {}, N = 45000, k = 0; for (var p = 0; p < out.length; p += N) parts[ck + '|' + (k++)] = out.slice(p, p + N); parts[ck + '|n'] = String(k); cache.putAll(parts, 1800); } catch (eP) {}
  return out;
}
function getHistoricoAgentesSemCache_(de, ate) {
  var ag = {}, C = COL_HAH.slice(5);
  lerAgentesHist_(String(de), String(ate), null).forEach(function (r) {
    var k = r.fila_key + '|' + r.agente, o = ag[k];
    if (!o) { o = ag[k] = { fila_key: r.fila_key, agente: r.agente, dias: {}, ult: r.data }; C.forEach(function (c) { o[c] = 0; }); }
    C.forEach(function (c) { o[c] += r[c]; }); o.dias[r.data] = 1; if (r.data > o.ult) o.ult = r.data;
  });
  return JSON.stringify(Object.keys(ag).map(function (k) { var o = ag[k]; o.dias = Object.keys(o.dias).length; return o; }));
}
function getHistoricoAgente(email, de, ate) {
  var d = {}, C = COL_HAH.slice(5);
  lerAgentesHist_(String(de), String(ate), String(email).toLowerCase()).forEach(function (r) {
    var k = r.data + '|' + r.fila_key, o = d[k];
    if (!o) { o = d[k] = { data: r.data, fila_key: r.fila_key, horas: {} }; C.forEach(function (c) { o[c] = 0; }); }
    C.forEach(function (c) { o[c] += r[c]; }); o.horas[r.hora] = 1;
  });
  return JSON.stringify(Object.keys(d).map(function (k) { var o = d[k]; o.horas = Object.keys(o.horas).length; return o; }));
}

// Diagnóstico do cruzamento de pessoas (rodar pelo editor)
function diagPessoas() {
  var l = JSON.parse(getHistoricoAgentes('2026-10-01','2026-10-31')), em = {}, ult = {};
  l.forEach(function(r){ em[r.agente] = (em[r.agente] || 0) + r.atendidas; if (!ult[r.agente] || r.ult > ult[r.agente]) ult[r.agente] = r.ult; });
  var ems = Object.keys(em), p = classificarPessoas_(ems, '2026-10-24'), semC = [], semF = [];
  ems.forEach(function(e){ var x = p[e] || {}; if (!x.hc || !x.coord) semC.push(e + ' (' + em[e] + ' at, ult ' + ult[e] + ', via=' + (x.via||'') + ', nome=' + (x.nome||'') + ')'); if (!x.foto) semF.push(e + ' (' + em[e] + ')'); });
  console.log('agentes out: ' + ems.length + ' | sem coord: ' + semC.length + ' | sem foto: ' + semF.length);
  console.log('SEM COORD: ' + semC.join(' ; '));
  console.log('SEM FOTO: ' + semF.join(' ; '));
}

// Diagnóstico da fila de Retenção (rodar pelo editor)
function diagRetencao() {
  getMapa_().forEach(function(x){ if (/RETEN|POS PAG|CARTOES|CONFER/.test(x.fila_key)) console.log('mapa: ' + JSON.stringify(x)); });
  var sh = SpreadsheetApp.openById(HIST_SS_ID).getSheetByName('hist_dia'); var v = sh.getRange(2, 1, sh.getLastRow() - 1, 4).getValues(), n = 0, ent = 0;
  v.forEach(function(r){ if (/RETEN/.test(String(r[1]))) { n++; ent += Number(r[3]) || 0; } });
  console.log('hist_dia retencao: linhas=' + n + ' entradas=' + ent);
}
// Pessoas de um período (Histórico): classifica os e-mails na data informada (mesma regra do painel do dia)
function getPessoas(emailsJson, dataISO) {
  var emails = JSON.parse(emailsJson || '[]'); if (!emails.length) return '{}';
  return JSON.stringify(classificarPessoas_(emails, String(dataISO || isoData_(new Date()))));
}
// 25/10: a fila de Retenção é receptiva → aba Receptivo, depois de Pós-venda e Cartões (roda uma vez)
function migrarRetencao_() {
  var pr = PropertiesService.getScriptProperties(); if (pr.getProperty('mig_retencao_v1')) return;
  var K = 'RETENCAO - RECEPTIVO - PRODUTO A - RETENCAO', mapa = getMapa_(), maxOrd = 0, achou = false;
  mapa.forEach(function(x){ if (x.aba === 'Receptivo' && x.fila_key !== K) maxOrd = Math.max(maxOrd, num_(x.ordem)); });
  mapa.forEach(function(x){ if (x.fila_key === K) { x.aba = 'Receptivo'; x.ordem = maxOrd + 10; x.nome = x.nome && x.nome !== K ? x.nome : 'SERVICE - RECEPTIVO - RETENÇÃO'; achou = true; } });
  if (!achou) mapa.push({ fila_key: K, nome: 'SERVICE - RECEPTIVO - RETENÇÃO', aba: 'Receptivo', ordem: maxOrd + 10 });
  salvarMapa_(mapa); pr.setProperty('mig_retencao_v1', new Date().toISOString());
}

function diagRodadas() {
  var e = lerEstado_(); console.log('ESTADO: data=' + e.data + ' rotulo=' + e.rotulo_hora + ' corte=' + e.corte + ' gravado=' + e.gravado_em + ' novas=' + JSON.stringify(e.filas_novas));
  var sh = aba_('rodadas', ['data','rotulo_hora','corte','blocos','producao','conversas','filas_novas','recebido_em']), n = sh.getLastRow();
  var v = sh.getRange(Math.max(2, n - 11), 1, Math.min(12, n - 1), 8).getValues();
  v.forEach(function (r) { console.log('RODADA ' + isoData_(r[0]) + ' ' + r[1] + ' corte=' + r[2] + ' blocos=' + r[3] + ' conv=' + r[5] + ' recebido=' + r[7]); });
  var hd = aba_('hist_dia', COL_HDIA), m = hd.getLastRow(), dd = hd.getRange(2, 1, m - 1, 1).getValues().map(function (r) { return isoData_(r[0]); }); var c = {}; dd.forEach(function (d) { if (d >= '2026-10-20') c[d] = (c[d] || 0) + 1; }); console.log('HIST_DIA linhas por dia: ' + JSON.stringify(c));
  console.log('CONFIG: ' + JSON.stringify(getConfig_()));
}

function diagFech() {
  var cfg = getConfig_(), out = [];
  ['2026-10-23','2026-10-24','2026-10-25','2026-10-26'].forEach(function (d) { out.push(d + ': ' + ['0800','Receptivo','Ativo','VOC','Demais Filas'].map(function (a) { return a + '=' + (fechamentoDe_(cfg, d, a) || 'sem'); }).join(' ') + ' | geral=' + fechamentoDe_(cfg, d)); });
  console.log(out.join('\n'));
  var e = lerEstado_(); console.log('RESUMO ' + e.data + ' ' + JSON.stringify(resumoAbas_(e.blocos, getMapa_(), e.corte, e.data, cfg)));
  var x = filaExpediente_([], '2026-10-24 23:59:59', '2026-10-24', cfg); console.log('EXP sab: ' + JSON.stringify({fim: x.fim, fim_aba: x.fim_aba, ontem: x.ontem, fim_aba_ontem: x.fim_aba_ontem}));
}

function diagRecept() {
  var l = JSON.parse(getHistoricoAgentes('2026-10-01','2026-10-31')); console.log('CAMPOS ' + Object.keys(l[0]||{}).join(','));
  var abaDe = {}; getMapa_().forEach(function (m) { abaDe[normFila_(m.fila_key)] = m.aba; });
  var at = {}; l.forEach(function (r) { var a = r.aba || abaDe[normFila_(r.fila_key || '')]; if (a !== 'Receptivo') return; at[r.agente] = (at[r.agente] || 0) + (Number(r.atendidas) || 0); });
  var ems = Object.keys(at), p = classificarPessoas_(ems, '2026-10-24'), porC = {}, fora = [];
  ems.forEach(function (e) { var x = p[e] || {}; var c = x.coord || '(sem coordenação)'; porC[c] = (porC[c] || 0) + 1; if (!x.hc || !x.coord) fora.push(e + ' · at=' + at[e] + ' · hc=' + !!x.hc + ' · coord=' + (x.coord||'') + ' · cargo=' + (x.cargo||'') + ' · via=' + (x.via||'')); });
  console.log('RECEPTIVO OUT: ' + ems.length + ' pessoas · por coordenação: ' + JSON.stringify(porC));
  console.log('FORA/SEM COORD: ' + (fora.length ? fora.join(' ; ') : 'nenhuma'));
}

function diagOutubro() {
  var rows = JSON.parse(getHistorico('2026-10-01','2026-10-24')); var rs = rows.rows || rows; console.log('linhas ' + rs.length + ' campos ' + Object.keys(rs[0]||{}).join(','));
  var A = {}; rs.forEach(function (r) { var a = r.aba || '?'; var o = A[a] = A[a] || { d: {}, ent: 0, at: 0, a20: 0, ab: 0, esp: 0, tma: 0, sem: 0 }; if (String(r.fechamento) === 'sem') { o.sem++; return; } o.d[r.data] = 1; o.ent += +r.entradas || 0; o.at += +r.atendidas || 0; o.a20 += +r.ate20 || 0; o.ab += +r.abandonos || 0; o.esp += +r.esp_atend_soma || 0; o.tma += +r.tma_soma || 0; });
  Object.keys(A).forEach(function (a) { var o = A[a]; console.log(a + ': dias=' + Object.keys(o.d).length + ' ent=' + o.ent + ' NS20=' + (o.ent ? (o.a20 / o.ent * 100).toFixed(1) : '-') + '% atend=' + (o.ent ? (o.at / o.ent * 100).toFixed(1) : '-') + '% TME=' + (o.at ? (o.esp / o.at / 60).toFixed(1) : '-') + 'min TMA=' + (o.at ? (o.tma / o.at / 60).toFixed(1) : '-') + 'min linhasSem=' + o.sem); });
}

function diagNoite() {
  var cfg = getConfig_(); var mapa = {}; getMapa_().forEach(function (x) { mapa[normFila_(x.fila_key)] = x.aba; });
  var ex = filaExpediente_(lerLinhas_('conversas', COL_CONV, '2026-10-24'), '2026-10-24 23:59:59', '2026-10-24', cfg);
  var s = { ficaram: 0, atend_noite: 0, aband_noite: 0, as8h: 0 };
  Object.keys(ex.noite).forEach(function (k) { if (mapa[normFila_(k)] !== 'Receptivo') return; var f = ex.noite[k]; s.ficaram += f.ficaram; s.atend_noite += f.atend_noite; s.aband_noite += f.aband_noite; s.as8h += f.as8h; console.log(k + ' ' + JSON.stringify(f)); });
  console.log('RECEPTIVO ' + JSON.stringify(s) + ' fech_ontem ' + JSON.stringify(ex.fim_aba_ontem));
}

function diagPessoasTudo() {
  var l = JSON.parse(getHistoricoAgentes('2026-06-16','2026-10-24'));
  var abaDe = {}; getMapa_().forEach(function (m) { abaDe[normFila_(m.fila_key)] = m.aba; });
  var at = {}, ult = {}, abas = {};
  l.forEach(function (r) { var a = abaDe[normFila_(r.fila_key || '')] || 'Demais Filas'; if (a === 'Ignorar') return; var e = String(r.agente || '').toLowerCase(); at[e] = (at[e] || 0) + (Number(r.atendidas) || 0); if (!ult[e] || r.ult > ult[e]) ult[e] = r.ult; (abas[e] = abas[e] || {})[a] = 1; });
  var ems = Object.keys(at), fora = [];
  ems.forEach(function (e) { var p = classificarPessoas_([e], String(ult[e] || '2026-10-24').slice(0, 10))[e] || {}; if (!p.hc || !p.coord) fora.push(e + ' | at=' + at[e] + ' | ult=' + String(ult[e]).slice(0, 10) + ' | ' + Object.keys(abas[e]).join('/') + ' | hc=' + !!p.hc + ' | coord=' + (p.coord || '') + ' | nome=' + (p.nome || '') + ' | via=' + (p.via || '')); });
  console.log('pessoas=' + ems.length + ' problemas=' + fora.length);
  for (var i = 0; i < fora.length; i += 25) console.log(fora.slice(i, i + 25).join('\n'));
}

function diagCinco() {
  var ems = ['renata.cavalcante','maiara.rodrigues','nataniel.pereira','francisca.lima','fabricio.cruz'];
  var tira = function (s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase(); };
  var ctx = contextoHistorico_();
  ems.forEach(function (e) { var k = e + '@exemplo.com'; console.log('GEST ' + e + ': ' + JSON.stringify(ctx.idx[k] || null).slice(0, 300)); var sob = e.split('.')[1], pri = e.split('.')[0];
    Object.keys(ctx.idx).forEach(function (kk) { var v = ctx.idx[kk]; var n = tira(v.n || ''); if (kk !== k && n.indexOf(pri) >= 0 && n.indexOf(sob) >= 0) console.log('  GEST nome ' + kk + ' ' + JSON.stringify(v).slice(0, 250)); });
    headcountCache_().forEach(function (h) { var n = tira(h.nome); if (n.indexOf(pri) >= 0 && n.indexOf(sob) >= 0) console.log('  HC nome ' + JSON.stringify(h).slice(0, 200)); }); });
}

function ajustarMapa26out() {
  var mp = getMapa_(), ordem = { 'SERVICE - RECEPTIVO - POS VENDA - GERAL': 1, 'SERVICE - RECEPTIVO - CARTOES': 2, 'RETENCAO - RECEPTIVO - PRODUTO A - RETENCAO': 3 };
  mp.forEach(function (x) { if (x.aba === 'Receptivo' && ordem[x.fila_key]) x.ordem = ordem[x.fila_key]; });
  if (!mp.some(function (x) { return x.fila_key === 'WHATSAPP - ATIVO'; })) mp.push({ fila_key: 'WHATSAPP - ATIVO', nome: 'WHATSAPP - ATIVO', aba: 'Demais Filas', ordem: 99 });
  salvarMapa_(mp);
  console.log(JSON.stringify(getMapa_().filter(function (x) { return x.aba === 'Receptivo' || x.fila_key === 'WHATSAPP - ATIVO'; })));
}

function diagListas() {
  var rows = JSON.parse(getConversas('2026-10-26'));
  var mapa = {}; getMapa_().forEach(function (x) { mapa[normFila_(x.fila_key)] = x.aba; });
  var por = {};
  rows.forEach(function (r) { var a = mapa[normFila_(r.fila_key)] || '?'; if (a !== '0800') return; var h = String(r.entrada); por[h.slice(0, 2)] = (por[h.slice(0, 2)] || 0) + 1; });
  console.log('total=' + rows.length + ' 0800 por hora=' + JSON.stringify(por));
  console.log('exemplos: ' + JSON.stringify(rows.filter(function (r) { return mapa[normFila_(r.fila_key)] === '0800'; }).slice(0, 4)));
  console.log('agora ' + new Date());
}

// Fotos das coordenadoras (Headcount: função de coordenação) pelo primeiro nome, para os blocos do Consolidado
// Fotos dos coordenadores (26/12/2026): mesma fonte do Painel de Escalas. Aba Coordenacoes (coordenação → email_responsavel) e aba
// fotos_slack (e-mail → foto, reescrita todo dia pelo n8n), as duas na planilha do Painel de Escalas. Reserva: headcount + fotos do Backlog.
var ESCALAS_DB_ID = 'COLE_AQUI_O_ID_DA_PLANILHA_6';
function getFotosCoord() {
  var c = CacheService.getScriptCache(), hit = null; try { hit = c.get('fotos_coord_v2'); } catch (eC) {} if (hit) return hit;
  var out = {}, norm = function (s) { return String(s || '').normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase(); };
  try {
    var ss = SpreadsheetApp.openById(ESCALAS_DB_ID), fotos = {}, sf = ss.getSheetByName('fotos_slack');
    if (sf && sf.getLastRow() > 1) sf.getRange(2, 1, sf.getLastRow() - 1, 2).getValues().forEach(function (r) { var em = String(r[0] || '').trim().toLowerCase(), ft = String(r[1] || '').trim(); if (em && /^https:\/\//.test(ft)) fotos[em] = ft; });
    var sc = ss.getSheetByName('Coordenacoes');
    if (sc && sc.getLastRow() > 1) { var v = sc.getDataRange().getValues(), cab = v[0].map(function (x) { return String(x).trim().toLowerCase(); }), iN = cab.indexOf('nome_exibicao'), iE = cab.indexOf('email_responsavel'), iR = cab.indexOf('rotulos_headcount'), iA = cab.indexOf('ativo');
      v.slice(1).forEach(function (r) { if (iA >= 0 && String(r[iA]).toUpperCase() !== 'SIM') return; var ft = fotos[String(r[iE] || '').trim().toLowerCase()]; if (!ft) return;
        [r[iN]].concat(String(iR >= 0 ? r[iR] : '').split('|')).forEach(function (nm) { var k = norm(nm); if (!k) return; if (!out[k]) out[k] = ft; var pri = k.split(/\s+/)[0]; if (pri && !out[pri]) out[pri] = ft; }); }); }
  } catch (eE) { console.error('fotos coord (escalas): ' + eE); }
  try { var hc = headcountCache_(), fb = fotosSlack_(); (hc || []).forEach(function (h) { if (!/coorden/i.test(String(h.funcao || ''))) return; var pri = norm(String(h.nome || '').split(/\s+/)[0]); var ft = fb[String(h.email || '').toLowerCase()]; if (pri && ft && !out[pri]) out[pri] = ft; }); } catch (eB) {}
  var s = JSON.stringify(out); try { c.put('fotos_coord_v2', s, 1800); } catch (eP) {} return s;
}

// ── FOTO DO DIA: cópia congelada da tela (estado + mapa + pessoas) para apresentar sem atualizar ──
// Gravada sozinha na rodada das 20h30 (última do dia); link: <url do painel>?foto=AAAA-MM-DD
function salvarFoto(tag) {
  var raw = pollDados(), est = JSON.parse(raw).estado || {};
  tag = String(tag || est.data || '').slice(0, 10); if (!tag) throw new Error('sem data');
  var ss = SpreadsheetApp.getActiveSpreadsheet(), sh = ss.getSheetByName('fotos') || ss.insertSheet('fotos');
  if (sh.getLastRow() < 1) sh.appendRow(['foto', 'parte', 'conteudo', 'gravado_em']);
  var v = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, 1).getDisplayValues() : [];
  for (var i = v.length - 1; i >= 0; i--) if (String(v[i][0]) === 'F' + tag) sh.deleteRow(i + 2);
  var partes = [], N = 45000; for (var p = 0; p < raw.length; p += N) partes.push(raw.slice(p, p + N));
  var agora = new Date(); sh.getRange(sh.getLastRow() + 1, 1, partes.length, 4).setValues(partes.map(function (c, k) { return ['F' + tag, k, c, agora]; }));
  return JSON.stringify({ foto: tag, partes: partes.length, tamanho: raw.length, corte: est.corte || '' });
}
function getFoto(tag) {
  tag = String(tag || '').slice(0, 10);
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('fotos'); if (!sh || sh.getLastRow() < 2) return '';
  var v = sh.getRange(2, 1, sh.getLastRow() - 1, 3).getValues().filter(function (r) { return String(r[0]) === 'F' + tag; });
  v.sort(function (a, b) { return Number(a[1]) - Number(b[1]); });
  return v.map(function (r) { return String(r[2]); }).join('');
}

// ── Ocupação de um dia já fechado: substitui a ocupação dentro da foto do dia e grava hist_ocupacao_v2 (não mexe no estado de hoje) ──
function gravarFotoRaw_(tag, raw) {
  var ss = SpreadsheetApp.getActiveSpreadsheet(), sh = ss.getSheetByName('fotos') || ss.insertSheet('fotos');
  if (sh.getLastRow() < 1) sh.appendRow(['foto', 'parte', 'conteudo', 'gravado_em']);
  var v = sh.getLastRow() > 1 ? sh.getRange(2, 1, sh.getLastRow() - 1, 1).getDisplayValues() : [];
  for (var i = v.length - 1; i >= 0; i--) if (String(v[i][0]) === 'F' + tag) sh.deleteRow(i + 2);
  var partes = [], N = 45000; for (var p = 0; p < raw.length; p += N) partes.push(raw.slice(p, p + N));
  var agora = new Date(); sh.getRange(sh.getLastRow() + 1, 1, partes.length, 4).setValues(partes.map(function (c, k) { return ['F' + tag, k, c, agora]; }));
  return partes.length;
}
function atualizarOcupacaoDia_(b) {
  var data = String(b.data || '').slice(0, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) throw new Error('data inválida: ' + b.data);
  var oc = b.ocupacao; if (!oc || !oc.linhas || !oc.linhas.length) throw new Error('sem ocupação');
  var r = { ok: true, data: data, linhas: oc.linhas.length };
  var raw = getFoto(data);
  if (raw) { var o = JSON.parse(raw); o.estado = o.estado || {}; o.estado.ocupacao = oc; r.foto_partes = gravarFotoRaw_(data, JSON.stringify(o)); } else r.foto = 'sem foto';
  var rows = oc.linhas.map(function (x) { return [data, x.agente, num_(x.hr), num_(x.v), num_(x.r), num_(x.disp), num_(x.oc), num_(x.ov), num_(x.dp), num_(x.op)]; });
  r.hist = histSubstituirDia_('hist_ocupacao_v3', COL_HOC, data, rows);
  return r;
}

// ===== Diagnóstico do nível de serviço (homologação: só aparece no link com ?homolog=1) =====
var DIAG_ESC_ID = 'COLE_AQUI_O_ID_DA_PLANILHA_6';   // planilha do Portal de Escalas (escala, presença, filas do chat, pessoas, fotos)
var COL_DIAGEV = ['data', 'email', 'eventos', 'ate'];
function diagSalvarEventos_(b) {   // n8n: status da Twilio do dia (gold.tb_aderencia), um texto por agente "HH:MM:SS|Status|segundos;..."
  var data = String(b.data || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return { ok: false, erro: 'data inválida' };
  var ate = String(b.ate || '');
  var linhas = (b.linhas || []).map(function (r) { return [data, String(r.email || '').toLowerCase(), String(r.eventos || ''), ate]; });
  histSubstituirDia_('diag_eventos', COL_DIAGEV, data, linhas);
  try { var c = CacheService.getScriptCache(); c.remove('diag75_' + data + '_0800'); c.remove('diag75_' + data + '_Receptivo'); } catch (e) {}
  return { ok: true, diag: true, data: data, agentes: linhas.length };
}
function getDiagNS(data, aba) {
  data = String(data || '').slice(0, 10); aba = aba === 'Receptivo' ? 'Receptivo' : '0800';
  var ck = 'diag75_' + data + '_' + aba, cache = CacheService.getScriptCache(), c = cache.get(ck);
  if (c) return c;
  var out;
  try { out = JSON.stringify(diagCalcular_(data, aba)); } catch (e) { out = JSON.stringify({ ok: false, erro: String(e && e.message || e) }); }
  try { if (out.length < 95000) cache.put(ck, out, 300); } catch (e2) {}
  return out;
}
function diagLer_(ss, nome) { var sh = ss.getSheetByName(nome); if (!sh || sh.getLastRow() < 2) return []; return sh.getRange(1, 1, sh.getLastRow(), sh.getLastColumn()).getDisplayValues(); }
function diagMin_(t) { var p = String(t || '').split(':'); if (p.length < 2 || p[0] === '') return null; return Number(p[0]) * 60 + Number(p[1]) + (p[2] ? Number(p[2]) / 60 : 0); }
function diagCalcular_(data, aba) {
  var ess = SpreadsheetApp.openById(DIAG_ESC_ID), mes = data.slice(0, 7), dia = Number(data.slice(8, 10));
  var atu = aba === '0800' ? '0800' : 'chat';
  var hojeBR = Utilities.formatDate(new Date(), 'America/Sao_Paulo', 'yyyy-MM-dd');
  var agora = data === hojeBR ? diagMin_(Utilities.formatDate(new Date(), 'America/Sao_Paulo', 'HH:mm')) : 24 * 60;
  var col = function (cab, nome) { return cab.indexOf(nome); };
  // pessoas e fotos
  var PES = {}, pv = diagLer_(ess, 'Pessoas');
  if (pv.length) { var hp = pv[0], iE = col(hp, 'email'), iN = col(hp, 'nome'), iC = col(hp, 'rotulo_coord_headcount'); pv.slice(1).forEach(function (r) { PES[String(r[iE]).toLowerCase()] = { nome: r[iN], coord: r[iC] }; }); }
  var FOTO = {}; diagLer_(ess, 'fotos_slack').slice(1).forEach(function (r) { FOTO[String(r[0]).toLowerCase()] = r[1]; });
  // presença do dia (Controle de Logados)
  var ST = {}; diagLer_(ess, 'Presencas').forEach(function (r) { if (r[0] === data) ST[String(r[1]).toLowerCase()] = String(r[2] || ''); });
  // fila do chat de cada pessoa (Receptivo = Pós-venda): última definição até a data
  var FQ = {};
  if (atu === 'chat') diagLer_(ess, 'FilasChat').slice(1).forEach(function (r) { var em = String(r[0]).toLowerCase(), de = String(r[2]).slice(0, 10); if (de && de <= data && (!FQ[em] || FQ[em].de <= de)) FQ[em] = { de: de, area: String(r[1] || '') }; });
  // escala do dia
  var ev = diagLer_(ess, 'Escalas'), he = ev[0] || [], iMes = col(he, 'mes'), iEm = col(he, 'email'), iDias = col(he, 'dias_publicados'), iAt = col(he, 'atuacao_publicada');
  var pes = [];
  ev.slice(1).forEach(function (r) {
    if (r[iMes] !== mes) return;
    var em = String(r[iEm]).toLowerCase(), dias = String(r[iDias] || '');
    if (dias.charAt(dia - 1) !== 'T') return;
    var a; try { a = JSON.parse(r[iAt]); } catch (e) { return; }
    var dd = a && a.d && a.d[String(dia)]; if (!dd) return;
    var segs = (dd[3] || []).filter(function (s) { return s[0] === atu; }).map(function (s) { return [diagMin_(s[1]), diagMin_(s[2])]; });
    if (!segs.length) return;
    if (atu === 'chat' && !(FQ[em] && /p[oó]s/i.test(FQ[em].area))) return;
    pes.push({ em: em, ent: diagMin_(dd[0]), alm: diagMin_(dd[1]), sai: diagMin_(dd[2]), segs: segs, st: ST[em] || '' });
  });
  // status da Twilio: enviados pelo n8n (dia corrente e reprocessamentos) ou, para dias fechados, os que o Portal carrega (TwilioTempos_AAAA-MM)
  var EV = {}, ateTw = null;
  var poe = function (em, s) {
    var L = [];
    String(s || '').split(';').forEach(function (x) { var p = x.split('|'); if (p.length < 3) return; var i0 = diagMin_(p[0]); if (i0 == null) return; L.push({ i: i0, st: p[1], f: i0 + Number(p[2] || 0) / 60 }); });
    L.sort(function (x, y) { return x.i - y.i; });
    for (var k = 0; k < L.length - 1; k++) L[k].f = Math.min(L[k].f, L[k + 1].i);
    EV[em] = L;
  };
  lerHist_('diag_eventos', COL_DIAGEV, function (d) { return d === data; }).forEach(function (r) { poe(String(r.email).toLowerCase(), r.eventos); if (r.ate) ateTw = String(r.ate); });
  var fonte = 'twilio_n8n';
  if (!Object.keys(EV).length) { fonte = 'portal'; diagLer_(ess, 'TwilioTempos_' + mes).forEach(function (r) { if (r[0] === data) poe(String(r[1]).toLowerCase(), r[3]); }); }
  if (!Object.keys(EV).length) fonte = 'sem_dados';
  var limite = agora;
  if (ateTw && ateTw.slice(0, 10) === data) { var mA = diagMin_(ateTw.slice(11, 16)); if (mA != null) limite = Math.min(limite, mA); }
  // cobertura: o último status de cada agente continua valendo até o horário mais recente que a tabela tem (no dia corrente, o diagnóstico para aí)
  // no dia corrente, vai até onde a maioria dos agentes já tem status registrado (mediana do fim do último status de cada um)
  var fins = []; Object.keys(EV).forEach(function (em) { var L = EV[em]; if (L.length) fins.push(Math.min(L[L.length - 1].f, agora)); });
  fins.sort(function (x, y) { return x - y; });
  var cob = fins.length ? fins[Math.floor(fins.length / 2)] : 0;
  if (data === hojeBR && cob > 0) limite = Math.min(limite, Math.floor(cob));
  var stEm = function (L, m) { for (var k = 0; k < L.length; k++) { if (L[k].i <= m && m < L[k].f) return L[k].st; if (L[k].i > m) break; } return null; };
  var ausente = function (st) { return st && st !== 'PRESENTE' && !/AGUARD/i.test(st); };
  var cat = function (p, s) {
    if (ausente(p.st)) return 'aus';
    if (s === 'Disponível') return 'disp';
    if (s === 'Pós') return 'pos';
    if (s === 'Almoço') return 'alm';
    if (s == null || s === 'Offline') return 'off';
    if (/ass[ií]ncrono/i.test(s)) return 'out';
    return 'pau';
  };
  var CATS = ['disp', 'pos', 'pau', 'alm', 'out', 'off', 'aus'];
  var horas = {};
  pes.forEach(function (p) {
    var L = EV[p.em] || [], fimAg = L.length ? L[L.length - 1].f : null;   // depois do último status registrado do agente, o status ainda não chegou: fica fora da conta
    p.segs.forEach(function (sg) {
      for (var m = Math.floor(sg[0]); m < sg[1] && m < limite; m++) {
        var h = Math.floor(m / 60), c = cat(p, stEm(L, m + 0.5));
        var H = horas[h] || (horas[h] = { esc: {}, min: {}, pes: {}, sd: 0 });
        if (c !== 'aus' && fimAg != null && m >= fimAg) { H.sd++; continue; }   // minutos escalados ainda sem status registrado
        H.esc[p.em] = 1; H.min[c] = (H.min[c] || 0) + 1;
        var pp = H.pes[p.em] || (H.pes[p.em] = {}); pp[c] = (pp[c] || 0) + 1;
      }
    });
  });
  Object.keys(horas).forEach(function (h) { var H = horas[h]; H.n = Object.keys(H.esc).length; delete H.esc; });
  // atrasos: primeiro Disponível do dia em relação à entrada da escala (qualquer atraso conta)
  var atrasos = [];
  pes.forEach(function (p) {
    if (p.ent == null || p.ent > limite) return;
    var L = EV[p.em] || [], d1 = null;
    for (var k = 0; k < L.length; k++) if (L[k].st === 'Disponível' && L[k].i >= p.ent - 180) { d1 = L[k].i; break; }
    atrasos.push({ em: p.em, ent: p.ent, disp: d1, atraso: ausente(p.st) ? null : (d1 == null ? null : Math.max(0, Math.round(d1 - p.ent))), st: p.st });
  });
  // almoço: horário da escala (1 h) x Almoço na Twilio
  var almoco = [];
  pes.forEach(function (p) {
    if (p.alm == null || p.alm > limite || ausente(p.st)) return;
    var L = EV[p.em] || [], a0 = null, a1 = null;
    for (var k = 0; k < L.length; k++) if (L[k].st === 'Almoço' && L[k].i >= p.alm - 180) { a0 = L[k].i; a1 = L[k].f; var j = k + 1; while (j < L.length && L[j].st === 'Almoço' && L[j].i - a1 < 2) { a1 = L[j].f; j++; } if (j >= L.length && a1 - a0 < 1) a1 = null; break; }
    almoco.push({ em: p.em, prev: p.alm, saiu: a0, voltou: a1 });
  });
  // volume: média das entradas por hora nas últimas 4 semanas, mesmo dia da semana
  var ds = [], base = new Date(data + 'T12:00:00Z');
  for (var w = 1; w <= 4; w++) ds.push(new Date(base.getTime() - w * 7 * 864e5).toISOString().slice(0, 10));
  var vs = {}, vd = {};
  lerHist_('hist_fila_hora', COL_HFH, function (d) { return ds.indexOf(d) >= 0; }).forEach(function (r) {
    if (r.aba !== aba) return; var h = Number(r.hora); vs[h] = (vs[h] || 0) + Number(r.entradas || 0); vd[r.data] = 1;
  });
  var nd = Object.keys(vd).length, vol4 = {}; Object.keys(vs).forEach(function (h) { vol4[h] = nd ? vs[h] / nd : null; });
  var pessoas = {};
  pes.forEach(function (p) { var x = PES[p.em] || {}; pessoas[p.em] = { nome: x.nome || p.em.split('@')[0], coord: x.coord || '', foto: FOTO[p.em] || '' }; });
  return { ok: true, data: data, aba: aba, fonte: fonte, limite: limite, cats: CATS, horas: horas, atrasos: atrasos, almoco: almoco, vol4: vol4, semanas: nd, pessoas: pessoas };
}

// ===== API da Twilio (homologação): fila e nível de serviço do 0800 e do Receptivo, de hora em hora =====
var COL_APIB = ['data','fila_key','blk','entradas','atendidas','abandonos','ab_curto','ate20','ate5min','ate30min','esp_atend_soma','esp_aband_soma','consultado_em','ate3min','ate10min'];
var COL_ACONV = ['data','fila_key','task','entrada','espera','situacao','agente','fim','motivo','tel','consultado_em','pri','ent_iso','fim_iso'];   // pri = prioridade da tarefa; ent_iso/fim_iso = horários completos para juntar a mesma tarefa entre dias   // ligação por ligação pela API da Twilio (mesma regra da linha da hora)
var COL_APID = ['data','fila_key','entradas','atendidas','abandonos','ab_curto','ate20','ate5min','ate30min','esp_atend_soma','esp_aband_soma','consultado_em','ate3min','ate10min'];
function apiSalvarBlocos_(b) {   // junta com as meias horas já gravadas do dia (cada rodada traz só as últimas horas)
  var data = String(b.data || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return { ok: false, erro: 'data inválida' };
  var m = {};
  if (!b.coorte) lerHist_('api_blocos', COL_APIB, function (d) { return d === data; }).forEach(function (r) { m[r.fila_key + '|' + Number(r.blk)] = COL_APIB.map(function (c) { return c === 'data' ? data : r[c]; }); });
  (b.linhas || []).forEach(function (r) { m[r.fila_key + '|' + Number(r.blk)] = COL_APIB.map(function (c) { return c === 'data' ? data : (r[c] === undefined ? '' : r[c]); }); });
  var linhas = Object.keys(m).map(function (k) { return m[k]; });
  histSubstituirDia_('api_blocos', COL_APIB, data, linhas);
  return { ok: true, api: 'blocos', data: data, linhas: linhas.length };
}
function apiSalvarDias_(b) {   // um total por fila e dia (Histórico)
  var porData = {};
  (b.linhas || []).forEach(function (r) {
    var d = String(r.data || '').slice(0, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return;
    (porData[d] = porData[d] || []).push(COL_APID.map(function (c) { return c === 'data' ? d : (r[c] === undefined ? '' : r[c]); }));
  });
  Object.keys(porData).forEach(function (d) { histSubstituirDia_('api_dias', COL_APID, d, porData[d]); });
  return { ok: true, api: 'dias', dias: Object.keys(porData).length };
}
function getApiBlocos(data) { data = String(data || '').slice(0, 10); return JSON.stringify(recepFaixas_(consultaBr_(lerHist_('api_blocos', COL_APIB, function (d) { return d === data; })))); }
// 29/12/2026: clientes que ficaram na fila no fechamento (20h). O resumo diário da API conta como entrada quem entrou no dia,
// mas só conta atendida/abandono o que aconteceu até a consulta. fechDestino_ reparte o resto (P = entradas - atendidas - abandonos)
// pelo destino registrado no fechamento (fech_api, atualizado às 20h10 e às 13h10 do dia seguinte): quem desistiu à noite vira abandono,
// quem foi atendido à noite ou na manhã seguinte vira atendida, no dia em que entrou. Enquanto o destino não sai, fica como aguardando.
function fechMapa_(datas) { var F = {}; try { lerHist_('fech_api', COL_FECH, function (d) { return !!datas[d]; }).forEach(function (r) { F[String(r.data).slice(0, 10) + '|' + r.fila_key] = r; }); } catch (e) {} return F; }
function fechDestino_(f, P) {
  var n = function (v) { return Number(v) || 0; }; if (!f || !(P > 0)) return null;
  var N = n(f.na_fila), A = n(f.atend_noite), D = n(f.desistiram), Fi = n(f.ficaram), Ag = n(f.aguardando);
  if (Ag > 0 || (A + D + Fi) <= 0) return { aguardando: P };                 // destino ainda não saiu
  var jaContados = Math.max(0, N - P), jaAt = Math.min(A, jaContados), jaAb = jaContados - jaAt;   // resolvidos que a consulta da manhã já contou
  var ab = Math.min(P, Math.max(0, D - jaAb)); return { atendidas: P - ab, abandonos: ab };
}
function getApiDias() {
  var rows = recepFaixas_(lerHist_('api_dias', COL_APID, function (d) { return d >= '2026-11-01'; })), ds = {};
  rows.forEach(function (r) { ds[String(r.data).slice(0, 10)] = 1; });
  var F = fechMapa_(ds), n = function (v) { return Number(v) || 0; };
  rows.forEach(function (r) { var P = n(r.entradas) - n(r.atendidas) - n(r.abandonos); var x = fechDestino_(F[String(r.data).slice(0, 10) + '|' + r.fila_key], P);
    if (!x) return; if (x.aguardando) { r.aguardando_fech = x.aguardando; return; } r.atendidas = n(r.atendidas) + x.atendidas; r.abandonos = n(r.abandonos) + x.abandonos; r.fech_resolvidos = P; });
  return JSON.stringify(rows);
}

// API da Twilio (homologação): TMA, TPA e ocupação calculados a partir dos eventos (aceite, pós-atendimento, conclusão e trocas de status)
var COL_AOC = ['data','agente','hr','v','r','disp','oc','ov','dp','op','ort'];
var COL_AOC30 = ['data','agente','blk','v','r','disp','oc','ov','dp','op','ort'];   // ocupação por meia hora (blk = meia hora do dia: 18 = 9h00, 19 = 9h30);   // ort: retornando a ligação ao cliente (0800 - ATIVO)
var COL_ATPA = ['data','agente','hr','n','s','sr','rn'];   // sr: segundos de retorno ao cliente dentro do pós-atendimento (fora do TPA); rn: ligações com retorno
var COL_ARET = ['data','agente','hr','n','s','sc'];   // retornos ao cliente pela fila 0800 - ATIVO: tentativas, tempo total e tempo de conversa
var COL_ATMA = ['data','fila_key','blk','tma_soma','tma_n'];
var COL_AMETA = ['data','ate','reservas','status','cheio','gravado_em'];
function apiSalvarEventos_(b) {
  var data = String(b.data || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return { ok: false, erro: 'data inválida' };
  var lin = function (cols, L) { return (L || []).map(function (r) { return cols.map(function (c) { return c === 'data' ? data : (r[c] === undefined ? '' : r[c]); }); }); };
  histSubstituirDia_('api_ocup', COL_AOC, data, lin(COL_AOC, b.ocup));
  histSubstituirDia_('api_tpa', COL_ATPA, data, lin(COL_ATPA, b.tpa));
  histSubstituirDia_('api_tma', COL_ATMA, data, lin(COL_ATMA, b.tma));
  histSubstituirDia_('api_ret', COL_ARET, data, lin(COL_ARET, b.ret));
  histSubstituirDia_('api_meta', COL_AMETA, data, [[data, b.ate || '', b.reservas || 0, b.status || 0, b.cheio || 0, Utilities.formatDate(new Date(), 'America/Sao_Paulo', 'yyyy-MM-dd HH:mm')]]);
  return { ok: true, api: 'eventos', data: data, ocup: (b.ocup || []).length, tpa: (b.tpa || []).length, tma: (b.tma || []).length };
}
function apiSalvarOcup30_(b) {   // ocupação por meia hora, enviada pelo n8n junto da rodada da API
  var data = String(b.data || '').slice(0, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return { ok: false, erro: 'data inválida' };
  var L = (b.linhas || []).map(function (r) { return COL_AOC30.map(function (c) { return c === 'data' ? data : (r[c] === undefined ? '' : r[c]); }); });
  histSubstituirDia_('api_ocup30', COL_AOC30, data, L);
  return { ok: true, api: 'ocup30', data: data, linhas: L.length };
}

// 28/12/2026 : ocupação de SLOTS do Receptivo. Por agente e hora, no tempo em Disponível ou Pós com slots no Receptivo:
// cap_s = slots × segundos (concierge + WhatsApp, os que o agente tinha em cada momento, pelo evento worker.capacity.update),
// uso_s = conversas abertas × segundos (limitado aos slots), n0..n3 = segundos com 0, 1, 2 e 3 ou mais conversas ao mesmo tempo.
var COL_ASLOT = ['data','agente','hr','disp','cap_s','uso_s','cap_c','uso_c','cap_w','uso_w','n0','n1','n2','n3','blk','n0p'];   // blk = meia hora do dia; n0p = segundos sem conversa em Pós
function apiSalvarSlots_(b) {
  var data = String(b.data || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return { ok: false, erro: 'data inválida' };
  var L = (b.linhas || []).map(function (r) { return COL_ASLOT.map(function (c) { return c === 'data' ? data : (r[c] === undefined ? '' : r[c]); }); });
  histSubstituirDia_('api_slots_v2', COL_ASLOT, data, L);
  try { CacheService.getScriptCache().remove('slots_v2_' + data); } catch (e) {}
  return { ok: true, api: 'slots', data: data, linhas: L.length };
}
function getSlotsDia(data) {
  data = String(data || '').slice(0, 10);
  var c = CacheService.getScriptCache(), k = 'slots_v2_' + data, hit = null;
  try { hit = c.get(k); } catch (e) {}
  if (hit) return hit;
  var s = JSON.stringify({ data: data, linhas: lerHist_('api_slots_v2', COL_ASLOT, function (d) { return d === data; }) });
  try { if (s.length < 95000) c.put(k, s, 300); } catch (e) {}
  return s;
}
function getApiEventos(data) { data = String(data || '').slice(0, 10); var f = function (d) { return d === data; }; return JSON.stringify({ ocup: lerHist_('api_ocup', COL_AOC, f), ocup30: lerHist_('api_ocup30', COL_AOC30, f), tpa: lerHist_('api_tpa', COL_ATPA, f), tma: lerHist_('api_tma', COL_ATMA, f), ret: lerHist_('api_ret', COL_ARET, f), meta: (lerHist_('api_meta', COL_AMETA, f)[0] || null) }); }

// Homologação: CSAT do 0800 (pesquisa de voz cruzada com a tarefa da fila PRODUTO A - 0800) e TPA/CSAT por dia para o Histórico
var COL_ACSAT = ['data','fila_key','blk','csat_n','csat_soma','csat_sat','csat_res_sim','csat_res_n'];
function apiSalvarCsat_(b) {
  var porData = {};
  (b.linhas || []).forEach(function (r) { var d = String(r.data || '').slice(0, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return; (porData[d] = porData[d] || []).push(COL_ACSAT.map(function (c) { return c === 'data' ? d : (c === 'fila_key' ? 'PRODUTO A - 0800' : (r[c] === undefined ? 0 : r[c])); })); });
  (b.datas || []).forEach(function (d) { if (!porData[d]) porData[d] = []; });
  Object.keys(porData).forEach(function (d) { histSubstituirDia_('api_csat', COL_ACSAT, d, porData[d]); });
  return { ok: true, api: 'csat', dias: Object.keys(porData).length, linhas: (b.linhas || []).length };
}
function getApiCsat(data) { data = String(data || '').slice(0, 10); return JSON.stringify(lerHist_('api_csat', COL_ACSAT, function (d) { return d === data; })); }
function getApiHistExtra() {
  var f = function (d) { return d >= '2026-11-01'; }, tpa = {}, cs = {}, oc = {};
  lerHist_('api_ocup', COL_AOC, f).forEach(function (r) { var x = oc[r.data] || (oc[r.data] = { data: r.data, v_disp: 0, v_oc: 0, v_dp: 0, v_op: 0, r_disp: 0, r_oc: 0, r_dp: 0, r_op: 0 }); var d = Number(r.disp) || 0, c = Math.min(Number(r.oc) || 0, d); var dp = Number(r.dp) || 0, op = Number(r.op) || 0; if (Number(r.v)) { x.v_disp += d; x.v_oc += c; x.v_dp += dp; x.v_op += op; } else if (Number(r.r)) { x.r_disp += d; x.r_oc += c; x.r_dp += dp; x.r_op += op; } });   // ocupação por dia (0800 e Receptivo) para o Histórico
  lerHist_('api_tpa', COL_ATPA, f).forEach(function (r) { var x = tpa[r.data] || (tpa[r.data] = { data: r.data, n: 0, s: 0, sr: 0 }); x.n += Number(r.n) || 0; x.s += Number(r.s) || 0; x.sr += Number(r.sr) || 0; });
  lerHist_('api_csat', COL_ACSAT, f).forEach(function (r) { var x = cs[r.data] || (cs[r.data] = { data: r.data, csat_n: 0, csat_soma: 0, csat_sat: 0, csat_res_sim: 0, csat_res_n: 0 }); ['csat_n','csat_soma','csat_sat','csat_res_sim','csat_res_n'].forEach(function (c) { x[c] += Number(r[c]) || 0; }); });
  return JSON.stringify({ tpa: Object.keys(tpa).map(function (k) { return tpa[k]; }), csat: Object.keys(cs).map(function (k) { return cs[k]; }), ocup: Object.keys(oc).map(function (k) { return oc[k]; }) });
}


/* ===== v100: dados de um agente para o modo agente do painel (abas do dia e Histórico) ===== */
function getPainelAgente(email, de, ate) {
  email = String(email || '').toLowerCase().trim(); de = String(de); ate = String(ate);
  var f = function (d) { return d >= de && d <= ate; }, out = { dias: [], fx: [], tpa: [], ocup: [], ret: [] };
  if (!email) return JSON.stringify(out);
  try { out.dias = JSON.parse(getHistoricoAgente(email, de, ate)); } catch (e) { out.dias = []; }
  /* faixas de espera dos atendimentos do agente, pelas conversas gravadas (por dia, fila e hora de entrada) */
  var sh = SpreadsheetApp.getActiveSpreadsheet().getSheetByName('conversas'), fx = {};
  if (sh && sh.getLastRow() > 1) {
    var ix = {}; COL_CONV.forEach(function (c, i) { ix[c] = i; });
    var tz = Session.getScriptTimeZone(), v = sh.getRange(2, 1, sh.getLastRow() - 1, COL_CONV.length).getValues();
    v.forEach(function (r) {
      var d = isoData_(r[0]); if (!f(d) || Number(r[ix.atendida]) !== 1) return;
      var ags = String(r[ix.agentes] || '').toLowerCase().split(',').map(function (x) { return x.trim(); });
      if (ags.indexOf(email) < 0) return;
      var en = r[ix.entrada], hr = null;
      if (en instanceof Date) hr = Number(Utilities.formatDate(en, tz, 'H'));
      else { var m = /(?:^|[ T])(\d{1,2}):\d{2}/.exec(String(en)); if (m) hr = Number(m[1]); }
      if (hr == null || isNaN(hr)) return;
      var esp = Number(r[ix.espera]) || 0, k = d + '|' + r[ix.fila_key] + '|' + hr;
      var o = fx[k] || (fx[k] = { data: d, fila_key: String(r[ix.fila_key]), hr: hr, n: 0, a20: 0, a5: 0, m5: 0 });
      o.n++; if (esp <= 20) o.a20++; else if (esp <= 300) o.a5++; else o.m5++;
    });
  }
  out.fx = Object.keys(fx).map(function (k) { return fx[k]; });
  var meu = function (r) { return String(r.agente || '').toLowerCase() === email; };
  try { out.tpa = lerHist_('api_tpa', COL_ATPA, f).filter(meu); } catch (e) {}
  try { out.ocup = lerHist_('api_ocup', COL_AOC, f).filter(meu); } catch (e) {}
  try { out.ret = lerHist_('api_ret', COL_ARET, f).filter(meu); } catch (e) {}
  return JSON.stringify(out);
}



/* ===== v102: CSAT do 0800 por agente, pela pesquisa de voz (workerName da Twilio ligado ao e-mail) ===== */
var COL_ACSAG = ['data', 'fila_key', 'agente', 'hora', 'csat_n', 'csat_soma', 'csat_sat', 'csat_res_sim', 'csat_res_n'];
function apiSalvarCsatAg_(b) {
  var porData = {};
  (b.linhas || []).forEach(function (r) { var d = String(r.data || '').slice(0, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) return;
    (porData[d] = porData[d] || []).push(COL_ACSAG.map(function (c) { return c === 'data' ? d : (c === 'fila_key' ? 'PRODUTO A - 0800' : (c === 'agente' ? String(r.agente || '').toLowerCase() : (r[c] === undefined ? 0 : r[c]))); })); });
  (b.datas || []).forEach(function (d) { if (!porData[d]) porData[d] = []; });
  Object.keys(porData).forEach(function (d) { histSubstituirDia_('api_csat_ag', COL_ACSAG, d, porData[d]); });
  return { ok: true, api: 'csat_ag', dias: Object.keys(porData).length, linhas: (b.linhas || []).length };
}
function getApiCsatAg(data) { data = String(data || '').slice(0, 10); return JSON.stringify(lerHist_('api_csat_ag', COL_ACSAG, function (d) { return d === data; })); }
/* soma o CSAT de voz nas linhas do 0800 do agente (mesma hora; se não houver, a primeira linha do agente no dia) */
function csatVozJuntar_(rows, de, ate, filtroAg) {
  var cs = [], C = ['csat_n', 'csat_soma', 'csat_sat', 'csat_res_sim', 'csat_res_n'];
  try { cs = lerHist_('api_csat_ag', COL_ACSAG, function (d) { return d >= de && d <= ate; }); } catch (e) { return rows; }
  if (!cs.length) return rows;
  var dias = {}; cs.forEach(function (c) { dias[c.data] = 1; });
  var ix = {}, porDia = {};
  rows.forEach(function (r) { if (String(r.fila_key) !== 'PRODUTO A - 0800' || !dias[r.data]) return; var k = r.data + '|' + String(r.agente).toLowerCase();
    ix[k + '|' + Number(r.hora)] = r; if (!porDia[k]) porDia[k] = r; C.forEach(function (f) { r[f] = 0; }); });
  cs.forEach(function (c) { var ag = String(c.agente).toLowerCase(); if (filtroAg && ag !== String(filtroAg).toLowerCase()) return;
    var k = c.data + '|' + ag, alvo = ix[k + '|' + Number(c.hora)] || porDia[k]; if (!alvo) return;
    C.forEach(function (f) { alvo[f] = (Number(alvo[f]) || 0) + (Number(c[f]) || 0); }); });
  return rows;
}



/* ===== Por Que o Nível de Serviço Caiu (0800 · homologação) — fatos do dia por hora e por agente =====
   Fontes: escala, presenças e exceções do Painel de Escalas (só leitura); status da Twilio (diag_eventos no dia corrente,
   TwilioTempos nos dias fechados); fila, NS, TMA e TPA das abas da API do Painel Twilio; previsão versionada (prev_demanda).
   A aderência usa a mesma regra da tela de Aderência do Painel de Escalas (dayAdherence / apAdEsc / apPosJan). */
var COL_PREV = ['data', 'hora', 'volume', 'versao', 'gerada_em', 'descricao', 'registrado_em'];
var DNS_FILA = 'PRODUTO A - 0800', DNS_FILA_REC = 'SERVICE - RECEPTIVO - POS VENDA - GERAL', DNS_GRUPOS = { 'Disponível': 'available', 'Assíncrono': 'available', 'Pós': 'operational', 'Treinamento': 'operational', 'Feedback': 'operational', 'Almoço': 'personal', 'Banheiro': 'personal', 'Lanche': 'personal', 'Offline': 'offline' };
function dnsHhmm_(m) { if (m == null) return null; m = Math.min(Math.floor(m), 1439); return ('0' + Math.floor(m / 60)).slice(-2) + ':' + ('0' + m % 60).slice(-2); }   // fila e status chegam na mesma rodada da API
function dnsHm_(x) { if (!x) return null; var p = String(x).split(':'); var h = +p[0], m = +p[1] || 0; return isNaN(h) ? null : h * 60 + m; }
function dnsIso_(v) { var s = String(v || '').trim(); var m = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/); if (m) return m[3] + '-' + m[2] + '-' + m[1]; return s.slice(0, 10); }
function dnsTab_(rows) { if (!rows || !rows.length) return []; var cab = rows[0].map(function (c) { return String(c).trim(); }); return rows.slice(1).map(function (r) { var o = {}; cab.forEach(function (c, i) { o[c] = r[i]; }); return o; }); }
function dnsEventos_(txt) { var out = []; String(txt || '').split(';').forEach(function (x) { var p = x.split('|'); if (p.length >= 3) { var m = dnsHm_(p[0]); if (m != null) out.push({ startMin: m, durationMin: (+p[2] || 0) / 60, status: p[1], v: p[3] === 'v' }); } }); return out; }
function dnsPosJan_(esc, alm) {           // = apPosJan do Painel de Escalas
  var J = []; J.lanche = []; if (alm != null) J.push([alm - 10, alm]);
  (esc.pz || []).forEach(function (h) { var m = dnsHm_(h); if (m != null) { J.push([m - 10, m]); J.lanche.push([m, m + 10]); } });
  var b = (esc.b || []).map(function (q) { return { a: q[0], i: dnsHm_(q[1]), f: dnsHm_(q[2]) }; }).filter(function (q) { return q.i != null && q.f != null; }).sort(function (p, q) { return p.i - q.i; });
  var at = function (a) { return a === '0800' || a === 'Chat'; };
  for (var k = 0; k + 1 < b.length; k++) { var p = b[k], q = b[k + 1]; if (p.a !== q.a && at(p.a) && at(q.a) && p.f === q.i && p.f !== alm) J.push([p.f - 10, p.f]); }
  return J;
}
function dnsAdEsc_(st, m, J) {            // = apAdEsc do Painel de Escalas
  if (st === 'Disponível' || st === 'Assíncrono') return true;
  if (st === 'Lanche') { for (var k = 0; k < J.lanche.length; k++) if (m >= J.lanche[k][0] && m < J.lanche[k][1]) return true; return false; }
  if (st !== 'Pós') return false; for (var j = 0; j < J.length; j++) if (m >= J[j][0] && m < J[j][1]) return true; return false;
}
function dnsDia_(ev, ent, sai, alm, J) {   // = dayAdherence do Painel de Escalas, devolvendo também a classe de cada minuto
  var i = { sched: Math.max(sai - ent, 0), adh: 0, lost: { atraso: 0, saida: 0, offline: 0, almoco: 0, pausa: 0 }, firstIn: null, lastOut: null }, cls = {};
  if (!i.sched) return { r: i, cls: cls };
  var l = new Array(1440).fill(null);
  ev.slice().sort(function (a, b) { return a.startMin - b.startMin; }).forEach(function (a) { var e = Math.max(0, Math.floor(a.startMin)), t = Math.min(1440, Math.ceil(a.startMin + (a.durationMin || 0))); for (var n = e; n < t; n++) l[n] = a.status; });
  var log = function (s) { return s != null && (DNS_GRUPOS[s] || 'unknown') !== 'offline'; };
  for (var a = 0; a < 1440; a++) { if (!log(l[a])) continue; if (i.firstIn == null) i.firstIn = a; i.lastOut = a + 1; }
  var d = alm, c = d != null ? d + 60 : null, u = 60;
  for (var m = ent; m < sai; m++) {
    var e = l[m], t = log(e), n = d != null && m >= d && m < c, k;
    var perda = function () { if (t) return 'pausa'; if (i.firstIn == null || m < i.firstIn) return 'atraso'; if (m >= i.lastOut) return 'saida'; return 'offline'; };
    if (d != null) { if (n) k = e === 'Almoço' ? 'adh' : 'almoco'; else if (e === 'Almoço') k = 'almoco'; else if (dnsAdEsc_(e, m, J)) k = 'adh'; else k = perda(); }
    else { if (e === 'Almoço') { if (u > 0) { u--; k = 'adh'; } else k = 'almoco'; } else if (dnsAdEsc_(e, m, J)) k = 'adh'; else k = perda(); }
    if (k === 'adh') i.adh++; else i.lost[k]++;
    cls[m] = [k, e];
  }
  return { r: i, cls: cls };
}
function diagNsDia(data, area) {
  area = area === 'rec' ? 'rec' : '0800';   // '0800' (padrão) ou 'rec' (Receptivo · Pós-venda)
  data = dnsIso_(data);
  var hoje = Utilities.formatDate(new Date(), 'America/Sao_Paulo', 'yyyy-MM-dd'), fechado = data < hoje, cache = CacheService.getScriptCache(), ck = 'dns7_' + (area === 'rec' ? 'rec_' : '') + data;
  if (fechado) { var g = cache.get(ck); if (g) return JSON.parse(g); }
  var ess = SpreadsheetApp.openById(DIAG_ESC_ID), mes = data.slice(0, 7), dia = String(+data.slice(8, 10));
  var res = dnsCalcular_(data, mes, dia, fechado,
    { escalas: diagLer_(ess, 'Escalas'), pessoas: diagLer_(ess, 'Pessoas'), presencas: diagLer_(ess, 'Presencas'), afast: diagLer_(ess, 'Afastamentos'), atest: diagLer_(ess, 'AtestadosPeriodos'), feriados: diagLer_(ess, 'Feriados'), tempos: fechado ? diagLer_(ess, 'TwilioTempos_' + mes) : [] },
    { eventos: lerHist_('diag_eventos', COL_DIAGEV, function (d) { return d === data; }), blocos: lerHist_('api_blocos', COL_APIB, function (d) { return d === data; }), tma: lerHist_('api_tma', COL_ATMA, function (d) { return d === data; }),
      tpa: lerHist_('api_tpa', COL_ATPA, function (d) { return d === data; }), o30: lerHist_('api_ocup30', COL_AOC30, function (d) { return d === data; }), prev: lerHist_(area === 'rec' ? 'prev_demanda_rec' : 'prev_demanda', COL_PREV, function (d) { return d === data; }), area: area, prod: (function () { try { return lerLinhas_('producao_agente', COL_PROD, data); } catch (e) { return []; } })() });
  try { var ems = res.agentes.map(function (a) { return a.email; }); res.pessoas = {}; var pc = classificarPessoas_(ems, data) || {}; Object.keys(pc).forEach(function (em) { var p = pc[em] || {}; res.pessoas[em] = { nome: p.nome || '', foto: p.foto || '', coord: p.coord || '', cargo: p.funcao || '', adm: p.adm instanceof Date ? Utilities.formatDate(p.adm, 'America/Sao_Paulo', 'yyyy-MM-dd') : String(p.adm || '') }; }); } catch (e) { res.pessoas = {}; }
  try { var rk = 'dnsrec1_' + (area === 'rec' ? 'rec_' : '') + data, rc = cache.get(rk); res.recorrencia = rc ? JSON.parse(rc) : dnsRecorrencia_(data, ess, res.agentes); if (!rc) cache.put(rk, JSON.stringify(res.recorrencia), 3600); } catch (e) { res.recorrencia = { erro: String(e && e.message || e) }; }   // atrasos dos últimos dias de escala   // nome, foto e coordenação do Headcount para todos os agentes do dia
  res.gerado_em = Utilities.formatDate(new Date(), 'America/Sao_Paulo', "yyyy-MM-dd'T'HH:mm");
  if (fechado) { try { cache.put(ck, JSON.stringify(res), 1800); } catch (e) {} }
  return res;
}
function dnsCalcular_(data, mes, dia, fechado, E, P) {
  var REC = P.area === 'rec', ATU = REC ? 'chat' : '0800', FILA = REC ? DNS_FILA_REC : DNS_FILA;   // 25/12/2026: mesma régua para o Receptivo (atuação Chat, fila Pós-venda)
  var low = function (s) { return String(s || '').trim().toLowerCase(); };
  var AREA = { '0800': '0800', chat: 'Chat', ass: 'Assíncrono', ges: 'Trabalho' };
  var pes = {}; dnsTab_(E.pessoas).forEach(function (r) { pes[low(r.email)] = r; });
  var pres = {}; dnsTab_(E.presencas).forEach(function (r) { if (dnsIso_(r.data) === data) pres[low(r.email)] = String(r.status || ''); });
  // fora da conta só quem não era esperado no dia: férias, licença, folga, compensação e feriado; atestado e falta contam como absenteísmo
  var exc = {}, atest = {}; dnsTab_(E.afast).forEach(function (r) { if (String(r.ativo) === 'SIM' && dnsIso_(r.inicio) <= data && data <= dnsIso_(r.fim)) { var t = String(r.tipo || '').toUpperCase(); if (/ATEST/.test(t)) atest[low(r.email)] = 1; else exc[low(r.email)] = t || 'AFASTAMENTO'; } });
  dnsTab_(E.atest).forEach(function (r) { if (dnsIso_(r.inicio) <= data && data <= dnsIso_(r.fim)) atest[low(r.email)] = 1; });
  var feriado = dnsTab_(E.feriados).some(function (r) { return String(r.ativo) === 'SIM' && dnsIso_(r.data) === data && String(r.trabalhado || '').toUpperCase() !== 'SIM'; });
  // status: dia fechado = consolidados (os mesmos do Painel de Escalas); dia corrente = enviados pelo n8n a cada rodada
  // status: dia fechado usa os consolidados (os mesmos do Painel de Escalas) só se estiverem completos; senão, os da API da Twilio
  var evC = {}, evA = {}, ate = null;
  dnsTab_(E.tempos).forEach(function (r) { if (dnsIso_(r.data) === data) evC[low(r.email)] = dnsEventos_(r.eventos); });
  P.eventos.forEach(function (r) { var e = evA[low(r.email)] = dnsEventos_(r.eventos); e.forEach(function (x) { var f = x.startMin + (x.durationMin || 0); if (ate == null || f > ate) ate = f; }); });
  var nC = Object.keys(evC).length, nA = Object.keys(evA).length, fonte = nC && nC >= nA ? 'consolidado' : 'api', ev = fonte === 'consolidado' ? evC : evA;
  if (fonte === 'consolidado' && !fechado) fonte = 'api';
  var semStatus = !Object.keys(ev).length;   // os status do dia ainda não chegaram: ninguém vira ausente por falta de dado
  var atu30 = {}; P.o30.forEach(function (r) { if ((+r.disp || 0) > 0) atu30[low(r.agente) + '|' + (+r.blk)] = +r.v === 1 ? '0800' : (+r.r === 1 ? 'chat' : null); });
  var tpaH = {}; (REC ? [] : P.tpa).forEach(function (r) { var k = low(r.agente) + '|' + (+r.hr); var x = tpaH[k] || (tpaH[k] = [0, 0]); x[0] += +r.n || 0; x[1] += +r.s || 0; });
  var H = {}, hh = function (h) { return H[h] || (H[h] = { h: h, esc: 0, cats: {}, agEsc: {}, agLog: {}, agDisp: {} }); };
  var add = function (h, cat, em) { var x = hh(h); x.esc++; x.cats[cat] = (x.cats[cat] || 0) + 1; x.agEsc[em] = 1; };
  var agentes = [], limites = { sem_horario: 0 };
  dnsTab_(E.escalas).forEach(function (r) {
    if (dnsIso_(r.mes).slice(0, 7) !== mes || String(r.status).trim() !== 'PUBLICADA' || !r.atuacao_publicada) return;
    var em = low(r.email), cod = String(r.dias_publicados || '').charAt(+dia - 1); if (cod !== 'T') return;
    var atu; try { atu = JSON.parse(r.atuacao_publicada); } catch (e) { return; }
    var x = (atu.d || {})[dia]; if (!x) { limites.sem_horario++; return; }
    var blocos = x[3] || []; if (!blocos.some(function (b) { return b[0] === ATU; })) return;
    var p = pes[em] || {}, ex = exc[em] || (/^(FOLGA|FERIAS|LICENCA|COMPENSA)$/.test(pres[em] || '') ? pres[em] : null) || (feriado ? 'FERIADO' : null);
    var motivo = atest[em] || pres[em] === 'ATESTADO' ? 'Atestado' : 'Falta injustificada';   // vale o login na Twilio: sem nenhum tempo no dia é ausência, mesmo com presença marcada no painel
    var ag = { email: em, nome: p.nome || em, entrada: x[0], saida: x[2], almoco: x[1], trechos: blocos.filter(function (b) { return b[0] === ATU; }).map(function (b) { return b[1] + '–' + b[2]; }), presenca: pres[em] || '', excecao: ex };
    if (ex) { agentes.push(ag); return; }
    var esc = { b: blocos.map(function (q) { return [AREA[q[0]] || q[0], q[1], q[2]]; }), pz: (atu.pz || {})[dia] || [] }, alm = dnsHm_(x[1]), J = dnsPosJan_(esc, alm);
    var evs = ev[em] || [], o = dnsDia_(evs, dnsHm_(x[0]), dnsHm_(x[2]), alm, J), cls = o.cls, ausente = o.r.firstIn == null;
    var vaga = false, orc = {}, cont = {}, ent = dnsHm_(x[0]);
    var disp1 = null; evs.forEach(function (q) { if (q.status === 'Disponível' && (q.durationMin || 0) > 0 && (disp1 == null || q.startMin < disp1)) disp1 = Math.floor(q.startMin); });   // atraso: até o primeiro Disponível (é quando o agente começa a receber atendimento)
    var lancheCota = (esc.pz || []).length * 10, fora = [], ultF = null;   // cada pausa de 10 min da escala dá 10 min de Lanche previstos no dia, em qualquer horário
    blocos.forEach(function (b) {
      if (b[0] !== ATU) return;
      for (var m = dnsHm_(b[1]); m < dnsHm_(b[2]); m++) {
        var c = cls[m] || ['fora', null], k = c[0], st = c[1], h = Math.floor(m / 60), cat;
        if (semStatus) cat = 'sem_status';
        else if (!ausente && disp1 != null && m >= ent && m < disp1 && !(k === 'adh' && st === 'Almoço')) cat = 'atraso';
        else if (k === 'adh') {
          if (st === 'Almoço') cat = 'almoco_previsto'; else if (st === 'Pós' || st === 'Lanche') { cat = 'pausa_prevista'; if (st === 'Lanche' && lancheCota > 0) lancheCota--; } else if (st === 'Assíncrono') cat = 'desvio_assincrono';
          else { var a = atu30[em + '|' + Math.floor(m / 30)]; cat = a === ATU ? 'disponivel' : (a ? (REC ? 'desvio_0800' : 'desvio_chat') : 'disponivel_sem_atuacao'); }
        } else if (k === 'atraso') cat = !ausente ? 'atraso' : 'ausente';
        else if (k === 'saida') cat = 'saida'; else if (k === 'offline') cat = 'offline'; else if (k === 'almoco') cat = 'almoco_fora';
        else if (k === 'pausa') {
          if (st === 'Pos' || st === 'Pós') {   // pós ligado às ligações da hora (pelo tempo de pós das ligações do agente na hora)
            var tk = em + '|' + h; if (orc[tk] == null) orc[tk] = ((tpaH[tk] || [0, 0])[1]) / 60;
            if (orc[tk] >= 1) { orc[tk] -= 1; cat = 'pos_ligacao'; } else cat = 'pos_sem_vinculo';
          } else if (st === 'Lanche' && lancheCota > 0) { lancheCota--; cat = 'pausa_prevista'; } else if (!DNS_GRUPOS[st]) cat = 'nao_mapeado'; else cat = 'pausa_fora';
        } else cat = 'fora';
        add(h, cat, em); cont[cat] = (cont[cat] || 0) + 1; ag.horas = ag.horas || {}; var ah = ag.horas[h] || (ag.horas[h] = {}); ah[cat] = (ah[cat] || 0) + 1;
        if (cat !== 'ausente' && cat !== 'vaga' && cat !== 'presente_sem_registro' && cat !== 'atraso' && cat !== 'saida' && cat !== 'offline' && cat !== 'sem_status') hh(h).agLog[em] = 1;
        if (cat === 'disponivel') hh(h).agDisp[em] = 1;
        if (k === 'pausa' && cat === 'pausa_fora') { ag.pausas = ag.pausas || {}; ag.pausas[st] = (ag.pausas[st] || 0) + 1; ag.pausasH = ag.pausasH || {}; var ph = ag.pausasH[h] || (ag.pausasH[h] = {}); ph[st] = (ph[st] || 0) + 1; }   // tipos de pausa por hora (para o detalhe filtrado pela hora)
        if (cat === 'pausa_fora' || cat === 'almoco_fora') { var nmF = cat === 'almoco_fora' ? 'Almoço' : st; if (ultF && ultF.st === nmF && ultF.f === m) ultF.f = m + 1; else fora.push(ultF = { st: nmF, i: m, f: m + 1 }); }   // horários reais das pausas fora do previsto
      }
    });
    ag.login = o.r.firstIn == null ? null : dnsHhmm_(o.r.firstIn); ag.primeiro = disp1 == null ? null : dnsHhmm_(disp1);
    ag.atrasoDia = ausente || disp1 == null ? null : Math.max(0, disp1 - ent); ag.semDisp = !ausente && disp1 == null; ag.motivo = motivo;
    ag.fora = fora.map(function (q) { return { st: q.st, i: dnsHhmm_(q.i), f: dnsHhmm_(q.f) }; }); ag.prev = { alm: x[1] || '', pz: esc.pz || [] };
    ag.min = cont; ag.ader = { escala: o.r.sched, aderente: o.r.adh, perdas: o.r.lost };
    ag.situacao = semStatus ? 'Sem status' : ausente ? 'Ausente' : (ag.semDisp ? 'Sem Disponível' : ag.atrasoDia > 0 ? 'Atraso' : 'No horário');
    agentes.push(ag);
  });
  // demanda real, NS, TMA e TPA (as mesmas abas e regras do painel)
  var dem = {};
  P.blocos.forEach(function (r) { if (r.fila_key !== FILA) return; var h = Math.floor(+r.blk / 2), x = dem[h] || (dem[h] = { entradas: 0, base: 0, ate20: 0, ate5: 0, atendidas: 0, desist: 0, tma_s: 0, tma_n: 0, tpa_s: 0, tpa_n: 0 });
    x.entradas += +r.entradas || 0; x.base += (+r.entradas || 0) - (+r.ab_curto || 0); x.ate20 += +(REC ? r.ate3min : r.ate20) || 0; x.ate5 += +(REC ? r.ate10min : r.ate5min) || 0; x.atendidas += +r.atendidas || 0; x.desist += (+r.abandonos || 0) - (+r.ab_curto || 0); });
  P.tma.forEach(function (r) { if (r.fila_key !== FILA) return; var x = dem[Math.floor(+r.blk / 2)]; if (x) { x.tma_s += +r.tma_soma || 0; x.tma_n += +r.tma_n || 0; } });
  (REC ? [] : P.tpa).forEach(function (r) { var x = dem[+r.hr]; if (x) { x.tpa_s += +r.s || 0; x.tpa_n += +r.n || 0; } });
  var agT = {}; (P.prod || []).forEach(function (r) { if (r.fila_key !== FILA) return; var em = low(r.agente), x = agT[em] || (agT[em] = { email: em, lig: 0, tma_s: 0, tma_n: 0, tpa_s: 0, tpa_n: 0 }); x.lig += +r.atendidas || 0; x.tma_s += +r.tma_soma || 0; x.tma_n += +(r.tma_n || r.atendidas) || 0; });
  (REC ? [] : P.tpa).forEach(function (r) { var em = low(r.agente), x = agT[em] || (agT[em] = { email: em, lig: 0, tma_s: 0, tma_n: 0, tpa_s: 0, tpa_n: 0 }); x.tpa_s += +r.s || 0; x.tpa_n += +r.n || 0; });   // TMA (produção por agente) e TPA (eventos) por agente no 0800
  // previsão: todas as versões; a de referência é a última gerada ANTES do início do dia (data desconhecida = anterior a todas)
  var vers = {}; P.prev.forEach(function (r) { var v = String(r.versao); var x = vers[v] || (vers[v] = { versao: v, gerada_em: String(r.gerada_em || ''), descricao: String(r.descricao || ''), horas: {} }); x.horas[+r.hora] = +r.volume || 0; });
  var lista = Object.keys(vers).map(function (k) { return vers[k]; }).sort(function (a, b) { return (a.gerada_em || '0').localeCompare(b.gerada_em || '0'); });
  var ref = null; lista.forEach(function (v) { if (!v.gerada_em || v.gerada_em < data + 'T08:00') ref = v.versao; });
  // agentes na fila do 0800 pela API (eventos marcados com |v = skill do 0800 naquele trecho): minutos em Disponível ou Pós
  var LOGV = {}, temV = false;
  Object.keys(evA).forEach(function (em) { (evA[em] || []).forEach(function (x) {
    if (x.v) { temV = true; if (REC) return; } else if (!REC) return;   /* Receptivo: no chat = Disponível ou Pós sem a skill do 0800 */
    if (x.status !== 'Disponível' && x.status !== 'Pós') return;
    var a = x.startMin, b = x.startMin + (x.durationMin || 0);
    for (var hh = Math.floor(a / 60); hh * 60 < b; hh++) { var mm = Math.min(b, hh * 60 + 60) - Math.max(a, hh * 60); if (mm <= 0) continue; var lo = LOGV[hh] || (LOGV[hh] = { min: 0, ag: {} }); lo.min += mm; lo.ag[em] = (lo.ag[em] || 0) + mm; }
  }); });
  var horas = [];
  for (var h = 8; h <= 19; h++) {
    var x = H[h] || { esc: 0, cats: {}, agEsc: {}, agLog: {}, agDisp: {} }, d = dem[h] || null;
    horas.push({ h: h, escala_min: x.esc, cats: x.cats, pessoas_escala: x.esc / 60, pessoas_logadas: (x.esc - ['ausente', 'vaga', 'presente_sem_registro', 'atraso', 'saida', 'offline', 'sem_status'].reduce(function (s, c) { return s + (x.cats[c] || 0); }, 0)) / 60,
      pessoas_disponiveis: (x.cats.disponivel || 0) / 60, agentes_escalados: Object.keys(x.agEsc).length, demanda: d, previsto: ref && vers[ref] ? vers[ref].horas[h] : null,
      ag_esc: Object.keys(x.agEsc).length,
      ag_log_med: (!temV || ate == null || h * 60 >= ate) ? null : Math.round(((LOGV[h] || {}).min || 0) / Math.max(1, Math.min(60, ate - h * 60)) * 10) / 10,
      ag_log_qtd: (!temV || ate == null || h * 60 >= ate) ? null : Object.keys((LOGV[h] || {}).ag || {}).filter(function (e) { return LOGV[h].ag[e] >= 1; }).length });
  }
  return { data: data, area: REC ? 'rec' : '0800', fila: FILA, fonte_status: fonte, status_ate: dnsHhmm_(ate), demanda_ate: dnsHhmm_(ate), sem_status: semStatus, previsao: { referencia: ref, versoes: lista }, horas: horas, agentes: agentes, limites: limites, tempos_agente: Object.keys(agT).map(function (k) { return agT[k]; }), fonte_detalhe: { consolidado: nC, api: nA } };
}
/* versões da previsão: cada linha (data, hora, versão) entra uma vez só; uma versão nova nunca sobrescreve a anterior */
function dnsSalvarPrevisao_(b) {
  var sh = histAba_(b.area === 'rec' ? 'prev_demanda_rec' : 'prev_demanda', COL_PREV), ex = {}, n = sh.getLastRow();
  if (n > 1) sh.getRange(2, 1, n - 1, 4).getValues().forEach(function (r) { ex[(r[0] instanceof Date ? isoData_(r[0]) : String(r[0])) + '|' + (+r[1]) + '|' + String(r[3])] = 1; });
  var agora = Utilities.formatDate(new Date(), 'America/Sao_Paulo', "yyyy-MM-dd'T'HH:mm"), v = String(b.versao || '');
  if (!v) return { ok: false, erro: 'versão obrigatória' };
  var L = (b.linhas || []).filter(function (r) { return !ex[String(r.data) + '|' + (+r.hora) + '|' + v]; }).map(function (r) { return [String(r.data), +r.hora, +r.volume, v, String(b.gerada_em || ''), String(b.descricao || ''), agora]; });
  if (L.length) sh.getRange(sh.getLastRow() + 1, 1, L.length, COL_PREV.length).setNumberFormat('@').setValues(L);
  return { ok: true, versao: v, novas: L.length, ja_existiam: (b.linhas || []).length - L.length };
}




function dnsRecorrencia_(data, ess, agentes) {   // atrasos dos últimos 7 dias com escala (olhando até 14 dias para trás), pelo primeiro Disponível
  var low = function (s) { return String(s || '').toLowerCase().trim(); }, alvo = {};
  agentes.forEach(function (a) { if (!a.excecao) alvo[low(a.email)] = 1; });
  var dias = [], d0 = new Date(data + 'T12:00:00-03:00');
  for (var k = 1; k <= 14; k++) dias.push(Utilities.formatDate(new Date(d0.getTime() - k * 864e5), 'America/Sao_Paulo', 'yyyy-MM-dd'));
  var meses = {}; dias.forEach(function (d) { meses[d.slice(0, 7)] = 1; });
  var esc = dnsTab_(diagLer_(ess, 'Escalas')), tempos = {}, api = {};
  Object.keys(meses).forEach(function (m) { try { dnsTab_(diagLer_(ess, 'TwilioTempos_' + m)).forEach(function (r) { var d = dnsIso_(r.data); (tempos[d] = tempos[d] || {})[low(r.email)] = r.eventos; }); } catch (e) {} });
  lerHist_('diag_eventos', COL_DIAGEV, function (d) { return dias.indexOf(d) >= 0; }).forEach(function (r) { var d = dnsIso_(r.data); (api[d] = api[d] || {})[low(r.email)] = r.eventos; });
  var out = {}, usados = [];
  dias.forEach(function (d) {
    if (usados.length >= 7) return;
    var mes = d.slice(0, 7), dia = String(+d.slice(8, 10)), tc = tempos[d] || {}, ta = api[d] || {}, fonte = Object.keys(tc).length >= Object.keys(ta).length ? tc : ta;
    if (!Object.keys(fonte).length) return;   // dia sem status: fica fora da janela
    var teve = false;
    esc.forEach(function (r) {
      if (dnsIso_(r.mes).slice(0, 7) !== mes || String(r.status).trim() !== 'PUBLICADA' || !r.atuacao_publicada) return;
      var em = low(r.email); if (!alvo[em] || String(r.dias_publicados || '').charAt(+dia - 1) !== 'T') return;
      var atu; try { atu = JSON.parse(r.atuacao_publicada); } catch (e) { return; }
      var x = (atu.d || {})[dia]; if (!x) return; teve = true;
      var o = out[em] || (out[em] = { dias: 0, atrasos: 0, min: 0, lista: [] }); o.dias++;
      var ent = dnsHm_(x[0]), d1 = null;
      dnsEventos_(fonte[em] || '').forEach(function (q) { if (q.status === 'Disponível' && (q.durationMin || 0) > 0 && (d1 == null || q.startMin < d1)) d1 = Math.floor(q.startMin); });
      if (d1 != null && ent != null && d1 > ent) { o.atrasos++; o.min += d1 - ent; o.lista.push({ d: d.slice(8, 10) + '/' + d.slice(5, 7), m: d1 - ent }); }
    });
    if (teve) usados.push(d);
  });
  return { dias: usados, agentes: out };
}










// Receptivo: faixas de espera até 3 min, 3 a 10 min e mais de 10 min (o 0800 continua com 20 s e 5 min).
// Entrega os dados já com ate20 = ate3min e ate5min = ate10min, para todas as contas do painel valerem sem mudança;
// __r3 marca a linha (e vai junto nas somas) para o painel mostrar os rótulos certos; sem_faixa3 marca dia antigo ainda sem os cortes novos.
function recepAbas_() { var o = {}; try { var m = getMapa_(); if (typeof m === 'string') m = JSON.parse(m); (m || []).forEach(function (x) { var k = Array.isArray(x) ? x[0] : x.fila_key, a = Array.isArray(x) ? x[2] : x.aba; if (k) o[k] = a; }); } catch (e) {} return o; }
var RECEP_FX_ON = true;   // faixas do Receptivo (3 e 10 min): liga depois do retroativo
function recepFaixas_(rows, abas) {
  if (!RECEP_FX_ON || !rows || !rows.length) return rows; abas = abas || recepAbas_();
  rows.forEach(function (r) {
    if (!r || r.__r3 || r.sem_faixa3) return; var a = r.aba || abas[r.fila_key]; if (a !== 'Receptivo') return;
    if (r.ate3min === '' || r.ate3min === null || r.ate3min === undefined) { r.sem_faixa3 = 1; return; }
    r.ate3min = num_(r.ate3min); r.ate10min = num_(r.ate10min); r.__r3 = 1;   // só marca; o painel monta as faixas de 3 e 10 min
  });
  return rows;
}






function ocupDiaApi_(data, f) {   // ocupação por agente e hora da API, no formato de hist_ocupacao_v3
  var api = lerHist_('api_ocup', COL_AOC, f);
  if (!api.length) return lerHist_('hist_ocupacao_v3', COL_HOC, f);
  api = api.filter(horaOperacao_(data));   // só as horas de operação do dia (agente logado depois do fechamento não vira linha)
  return api.map(function (r) { var disp = Number(r.disp) || 0; return { data: r.data, agente: r.agente, hora: r.hr, atendeu_0800: Number(r.v) ? 1 : 0, atendeu_receptivo: Number(r.r) ? 1 : 0, seg_disponivel: disp, seg_com_cliente: Math.min(Number(r.oc) || 0, disp), seg_em_ligacao: Number(r.ov) || 0, seg_pos: Number(r.dp) || 0, seg_com_cliente_pos: Number(r.op) || 0 }; });
}
function tpaDiaApi_(data, f) {   // TPA por agente e hora da API, no formato de hist_tpa
  var api = lerHist_('api_tpa', COL_ATPA, f);
  if (!api.length) return lerHist_('hist_tpa', COL_HTPA, f);
  api = api.filter(horaOperacao_(data));
  return api.map(function (r) { return { data: r.data, agente: r.agente, hora: r.hr, ligacoes: Number(r.n) || 0, tpa_soma_s: Number(r.s) || 0 }; });
}




function consultaBr_(rows) {   // consultado_em vira texto 'yyyy-MM-dd HH:mm:ss' no horário de Brasília (o selo da Twilio lê a hora dele; a planilha às vezes devolve como data, que chega ao painel em UTC)
  (rows || []).forEach(function (r) { var c = r && r.consultado_em; if (c instanceof Date) r.consultado_em = Utilities.formatDate(c, 'America/Sao_Paulo', 'yyyy-MM-dd HH:mm:ss'); else if (typeof c === 'string' && /T\d{2}:\d{2}.*Z$/.test(c)) { var dt = new Date(c); if (!isNaN(dt)) r.consultado_em = Utilities.formatDate(dt, 'America/Sao_Paulo', 'yyyy-MM-dd HH:mm:ss'); } });
  return rows;
}





function horaOperacao_(data) {   // filtro das horas de operação do dia (abertura até o fechamento configurado), para os dados por hora da API
  var c = {}; try { c = getConfig_(); if (typeof c === 'string') c = JSON.parse(c); } catch (e) {}
  var hm = function (s, pad) { var m = String(s || pad).match(/(\d{1,2}):(\d{2})/); return m ? [+m[1], +m[2]] : null; };
  var ab = hm(c.abertura, '08:00') || [8, 0], fe = hm(fechamentoDe_(c, data), '20:00') || [20, 0];
  var ini = ab[0], fim = fe[1] > 0 ? fe[0] + 1 : fe[0];   // 20:00 → até 19h; 19:50 → até 19h
  return function (r) { var h = Number(r.hr); return !isNaN(h) && h >= ini && h < fim; };
}


function fechTexto_(rows) {   // fechamento sempre como texto 'HH:mm' (a planilha guarda como horário e ele chegava ao painel em UTC, ex.: 23:06, abrindo linhas até 23h no Dia Completo)
  (rows || []).forEach(function (r) { if (r && r.fechamento instanceof Date) r.fechamento = Utilities.formatDate(r.fechamento, 'America/Sao_Paulo', 'HH:mm'); });
  return rows;
}




// ===== Motivos de contato (21/12/2026) =====
// O n8n (HUB - Painel Twilio, ramo "Q · Motivos") envia { tipo:'motivos', linhas:[{tipo:'h'|'d', data, fila_key, hora, motivo, n}] }:
// 'h' = hoje por hora; 'd' = por dia (últimos 35 dias). Guarda em motivos_hora (só os últimos 3 dias) e motivos_dia (histórico).
var COL_MHORA = ['data', 'fila_key', 'hora', 'motivo', 'n'];
var COL_MDIA = ['data', 'fila_key', 'motivo', 'n'];
function motAba_(nome, cols) {
  var ss = SpreadsheetApp.openById(HIST_SS_ID), sh = ss.getSheetByName(nome);
  if (!sh) { sh = ss.insertSheet(nome); sh.getRange(1, 1, 1, cols.length).setValues([cols]); sh.getRange('A:A').setNumberFormat('@'); }
  return sh;
}
// 29/12/2026: PARKING do Receptivo (conversas estacionadas aguardando o cliente responder; inclui o estacionamento automático por ociosidade).
// Fonte: gold.twilio_parking_interactions (Databricks), mandada pelo n8n a cada hora: últimos 35 dias por dia e por hora.
// Desfecho: respondeu (o cliente voltou), sem_resposta (encerrada sem o cliente responder), fora_horario, aguardando (ainda estacionada).
var COL_PKD = ['data','fila_key','parking','conversas','respondeu','sem_resposta','fora_horario','aguardando'];
var COL_PKH = ['data','fila_key','hora','parking','conversas','respondeu','sem_resposta','fora_horario','aguardando'];
function salvarParking_(b) {
  var n = function (v) { return Number(v) || 0; }, d = [], h = [], K = ['parking','conversas','respondeu','sem_resposta','fora_horario','aguardando'];
  (b.linhas || []).forEach(function (r) { if (!r || !r.data || !r.fila_key) return; var base = [String(r.data).slice(0, 10), String(r.fila_key)], nums = K.map(function (k) { return n(r[k]); });
    if (r.tipo === 'h') h.push(base.concat([n(r.hora)]).concat(nums)); else d.push(base.concat(nums)); });
  var lim = Utilities.formatDate(new Date(Date.now() - 400 * 864e5), 'America/Sao_Paulo', 'yyyy-MM-dd');
  if (d.length) motGravar_('parking_dia', COL_PKD, d, null);
  if (h.length) motGravar_('parking_hora', COL_PKH, h, function (x) { return x >= lim; });
  try { CacheService.getScriptCache().remove('parking_v1'); } catch (e) {}
  return { ok: true, api: 'parking', dias: d.length, horas: h.length };
}
// 30/12/2026: parking por agente. O n8n cruza cada parking (Databricks) com a reserva encerrada no mesmo segundo na API da Twilio:
// o agente da reserva é quem estacionou (ou, no automático por ociosidade, quem estava com a conversa).
var COL_PKA = ['data','agente','hora','fila_key','parking'];
function salvarParkingAgente_(b) {
  var n = function (v) { return Number(v) || 0; }, L = [], datas = {};
  (b.datas || []).forEach(function (d) { datas[String(d).slice(0, 10)] = 1; });
  (b.linhas || []).forEach(function (r) { if (!r || !r.data || !r.agente) return; var d = String(r.data).slice(0, 10); datas[d] = 1; L.push([d, String(r.agente).toLowerCase(), n(r.hora), String(r.fila_key || ''), n(r.parking)]); });
  var sh = motAba_('parking_agente', COL_PKA), V = sh.getDataRange().getValues();
  var fica = V.slice(1).filter(function (r) { var d = r[0] instanceof Date ? Utilities.formatDate(r[0], 'America/Sao_Paulo', 'yyyy-MM-dd') : String(r[0]).slice(0, 10); r[0] = d; return d && !datas[d]; });
  var tudo = fica.concat(L); sh.getRange(2, 1, Math.max(1, sh.getMaxRows() - 1), COL_PKA.length).clearContent();
  if (tudo.length) { if (sh.getMaxRows() < tudo.length + 1) sh.insertRowsAfter(sh.getMaxRows(), tudo.length + 1 - sh.getMaxRows()); sh.getRange(2, 1, tudo.length, 1).setNumberFormat('@'); sh.getRange(2, 1, tudo.length, COL_PKA.length).setValues(tudo); }
  try { CacheService.getScriptCache().remove('parking_v1'); } catch (e) {}
  return { ok: true, api: 'parking_agente', dias: Object.keys(datas).length, linhas: L.length };
}
function getParking() {
  var c = CacheService.getScriptCache(), hit = null; try { hit = c.get('parking_v1'); } catch (e) {} if (hit) return hit;
  var ler = function (nome, cols) { var sh = motAba_(nome, cols), V = sh.getDataRange().getValues(); return V.slice(1).filter(function (r) { return r[0]; }).map(function (r) { var o = {}; cols.forEach(function (k, i) { o[k] = (k === 'data') ? (r[i] instanceof Date ? Utilities.formatDate(r[i], 'America/Sao_Paulo', 'yyyy-MM-dd') : String(r[i]).slice(0, 10)) : ((k === 'fila_key' || k === 'agente') ? String(r[i]) : (Number(r[i]) || 0)); }); return o; }); };
  var ag = []; try { ag = ler('parking_agente', COL_PKA); } catch (e) {}
  var s = JSON.stringify({ dia: ler('parking_dia', COL_PKD), hora: ler('parking_hora', COL_PKH), agente: ag });
  try { if (s.length < 95000) c.put('parking_v1', s, 300); } catch (e) {}
  return s;
}
function motGravar_(nome, cols, novas, manter) {
  var sh = motAba_(nome, cols), V = sh.getDataRange().getValues(), datas = {};
  novas.forEach(function (r) { datas[r[0]] = 1; });
  var fica = V.slice(1).filter(function (r) { var d = r[0] instanceof Date ? Utilities.formatDate(r[0], 'America/Sao_Paulo', 'yyyy-MM-dd') : String(r[0]).slice(0, 10); r[0] = d; return d && !datas[d] && (!manter || manter(d)); });
  var tudo = fica.concat(novas);
  sh.getRange(2, 1, Math.max(1, sh.getMaxRows() - 1), cols.length).clearContent();
  if (tudo.length) { if (sh.getMaxRows() < tudo.length + 1) sh.insertRowsAfter(sh.getMaxRows(), tudo.length + 1 - sh.getMaxRows()); sh.getRange(2, 1, tudo.length, 1).setNumberFormat('@'); sh.getRange(2, 1, tudo.length, cols.length).setValues(tudo); }
  return tudo.length;
}
function salvarMotivos_(body) {
  var L = body.linhas || [], H = [], D = [], hoje = Utilities.formatDate(new Date(), 'America/Sao_Paulo', 'yyyy-MM-dd');
  L.forEach(function (r) {
    var d = String(r.data || '').slice(0, 10), m = String(r.motivo || '(sem motivo)').trim() || '(sem motivo)', n = Number(r.n) || 0;
    if (!d || !n) return;
    if (r.tipo === 'h') H.push([d, String(r.fila_key || ''), Number(r.hora), m, n]); else D.push([d, String(r.fila_key || ''), m, n]);
  });
  var lim = Utilities.formatDate(new Date(Date.now() - 3 * 864e5), 'America/Sao_Paulo', 'yyyy-MM-dd');
  var nh = H.length ? motGravar_('motivos_hora', COL_MHORA, H, function (d) { return d >= lim; }) : 0;
  var nd = D.length ? motGravar_('motivos_dia', COL_MDIA, D, null) : 0;
  return { ok: true, hora: H.length, dia: D.length, linhas_hora: nh, linhas_dia: nd };
}
// Tela: motivos do dia (por hora) e por dia no período [de, data]
function getMotivos(data, de) {
  data = String(data || Utilities.formatDate(new Date(), 'America/Sao_Paulo', 'yyyy-MM-dd'));
  de = String(de || data);
  var ler = function (nome, cols, f) {
    var sh = SpreadsheetApp.openById(HIST_SS_ID).getSheetByName(nome); if (!sh || sh.getLastRow() < 2) return [];
    return sh.getRange(2, 1, sh.getLastRow() - 1, cols.length).getValues().map(function (r) { var o = {}; cols.forEach(function (c, i) { o[c] = r[i]; }); o.data = o.data instanceof Date ? Utilities.formatDate(o.data, 'America/Sao_Paulo', 'yyyy-MM-dd') : String(o.data).slice(0, 10); return o; }).filter(f);
  };
  return JSON.stringify({
    hora: ler('motivos_hora', COL_MHORA, function (o) { return o.data === data; }),
    dia: ler('motivos_dia', COL_MDIA, function (o) { return o.data >= de && o.data <= data; })
  });
}


// ===== Produção no assíncrono durante o Idle do 0800 (22/12/2026) =====
// api_idle  : { data, linhas:[{agente, iv:[[ini,fim],...]}] }  segundos desde a meia-noite, Disponível ou Pós sem ligação, nas meias horas em que o agente estava no 0800
// prod_async: { data, linhas:[{agente, ticket, hora:'HH:mm:ss', transf, enc}] }  mesma régua de produção de agentes do Painel Backlog (Query 10)
var COL_IDLE = ['data', 'agente', 'iv'];
var COL_PRODA = ['data', 'agente', 'horas'];
function idpEmail_(e) { return String(e || '').trim().toLowerCase().replace(/\+[^@]*/, '').replace(/@empresa(\.[a-z]+)*$/, '@exemplo.com'); }
function idpManter_(d) { return d >= Utilities.formatDate(new Date(Date.now() - 60 * 864e5), 'America/Sao_Paulo', 'yyyy-MM-dd'); }
function salvarIdle_(body) {
  var d = String(body.data || '').slice(0, 10); if (!d) return { ok: false, erro: 'sem data' };
  var L = (body.linhas || []).filter(function (r) { return r && r.agente && r.iv && r.iv.length; }).map(function (r) { return [d, idpEmail_(r.agente), JSON.stringify(r.iv)]; });
  if (!L.length) return { ok: true, linhas: 0 };
  var lk = LockService.getScriptLock(); lk.waitLock(120000);   // uma gravação por vez: envios simultâneos regravando a aba apagavam dias
  try { var n = motGravar_('idle_iv', COL_IDLE, L, idpManter_); SpreadsheetApp.flush(); return { ok: true, linhas: L.length, total: n }; } finally { lk.releaseLock(); }
}
function salvarProdAsync_(body) {
  var d = String(body.data || '').slice(0, 10); if (!d) return { ok: false, erro: 'sem data' };
  var A = {};
  (body.linhas || []).forEach(function (r) {
    if (!r || !r.agente || !r.hora) return; var p = String(r.hora).split(':'); var s = (+p[0] || 0) * 3600 + (+p[1] || 0) * 60 + (+p[2] || 0);
    var q = (Number(r.transf) || 0) + (Number(r.enc) || 0); if (!q) return; var k = idpEmail_(r.agente); var a = A[k] || (A[k] = []); for (var i = 0; i < q; i++) a.push(s);
  });
  var L = Object.keys(A).map(function (k) { return [d, k, JSON.stringify(A[k].sort(function (x, y) { return x - y; }))]; });
  if (!L.length) return { ok: true, linhas: 0 };
  var lk = LockService.getScriptLock(); lk.waitLock(120000);   // uma gravação por vez: envios simultâneos regravando a aba apagavam dias
  try { var n = motGravar_('prod_async', COL_PRODA, L, idpManter_); SpreadsheetApp.flush(); return { ok: true, linhas: L.length, total: n }; } finally { lk.releaseLock(); }
}
// Tela: por agente no dia, segundos de Idle no 0800, produções feitas dentro do Idle e total de produções do dia
function getIdleProd(data) {
  data = String(data || '').slice(0, 10);
  var ler = function (nome, cols) { var sh = SpreadsheetApp.openById(HIST_SS_ID).getSheetByName(nome); if (!sh || sh.getLastRow() < 2) return []; return sh.getRange(2, 1, sh.getLastRow() - 1, cols.length).getValues().filter(function (r) { var d = r[0] instanceof Date ? Utilities.formatDate(r[0], 'America/Sao_Paulo', 'yyyy-MM-dd') : String(r[0]).slice(0, 10); return d === data; }); };
  var IV = {}, R = {}, prodAte = -1, idleAte = -1;
  ler('idle_iv', COL_IDLE).forEach(function (r) { try { IV[String(r[1])] = JSON.parse(r[2]); IV[String(r[1])].forEach(function (x) { if (x[1] > idleAte) idleAte = x[1]; }); } catch (e) {} });
  ler('prod_async', COL_PRODA).forEach(function (r) {
    var ag = String(r[1]), hs = []; try { hs = JSON.parse(r[2]); } catch (e) {}
    var iv = IV[ag] || [], n = 0, m = {};
    hs.forEach(function (s) { if (s > prodAte) prodAte = s; for (var i = 0; i < iv.length; i++) { if (s >= iv[i][0] && s < iv[i][1]) { n++; var k = Math.floor(s / 1800); m[k] = (m[k] || 0) + 1; break; } } });   // m: tickets no Idle por meia hora (a mesma regra da coluna No Assíncrono)
    R[ag] = { n: n, tot: hs.length, m: m };
  });
  Object.keys(IV).forEach(function (ag) { var s = 0; IV[ag].forEach(function (x) { s += Math.max(0, x[1] - x[0]); }); var o = R[ag] || (R[ag] = { n: 0, tot: 0 }); o.idle_s = s; });
  return JSON.stringify({ data: data, ag: R, temIdle: Object.keys(IV).length > 0, prodAte: prodAte, idleAte: idleAte,   /* segundos do dia: até onde vão os tickets (Databricks) e o Idle (API) */ temProd: Object.keys(R).some(function (k) { return R[k].tot > 0; }) });
}






/* ===== Fila ao fechamento pela API da Twilio (25/12/2026) =====
   Regra: na fila às 20h00 em ponto = tarefa que entrou na fila até 20h00 e não tinha sido aceita nem cancelada nesse horário.
   Desfecho de cada uma: atendida antes das 8h do dia seguinte (agentes terminando), atendida a partir das 8h (ficou para o dia
   seguinte), cancelada sem atendimento (desistiu) ou ainda sem desfecho na consulta (aguardando). Calculado no n8n pelos eventos. */
var COL_FECH = ['data', 'fila_key', 'na_fila', 'atend_noite', 'desistiram', 'ficaram', 'aguardando', 'consultado_em'];
function salvarFechApi_(b) {
  var data = String(b.data || '').slice(0, 10); if (!/^\d{4}-\d{2}-\d{2}$/.test(data)) return { ok: false, erro: 'data inválida' };
  var agora = Utilities.formatDate(new Date(), 'America/Sao_Paulo', "yyyy-MM-dd'T'HH:mm");
  var L = (b.linhas || []).map(function (r) { return [data, String(r.fila_key), +r.na_fila || 0, +r.atend_noite || 0, +r.desistiram || 0, +r.ficaram || 0, +r.aguardando || 0, agora]; });
  histSubstituirDia_('fech_api', COL_FECH, data, L);
  return { ok: true, data: data, filas: L.length };
}
function fechApi_(rows) {
  try {
    var ds = {}; rows.forEach(function (r) { ds[String(r.data).slice(0, 10)] = 1; });
    var F = {}; lerHist_('fech_api', COL_FECH, function (d) { return !!ds[d]; }).forEach(function (r) { F[String(r.data).slice(0, 10) + '|' + r.fila_key] = r; });
    rows.forEach(function (r) { var f = F[String(r.data).slice(0, 10) + '|' + r.fila_key]; if (!f) return;
      r.fila_fechamento = +f.na_fila || 0; r.fech_atend_noite = +f.atend_noite || 0; r.fech_aband_madrugada = +f.desistiram || 0; r.fech_ainda_abertura = +f.ficaram || 0; r.fech_aguardando = +f.aguardando || 0; r.fech_fonte = 'api'; });
  } catch (e) {}
  return rows;
}



/* ===== Mês por agente e por dia (26/12/2026): Ocupação, Idle, TPA/TMO e produção no assíncrono durante o Idle =====
   Mesmas fontes e regras do histórico do dia: ocupação e Idle da API (api_ocup; Databricks só nos dias sem API), TPA da API
   (api_tpa; hist_tpa nos dias sem API), produção no assíncrono dentro dos intervalos de Idle do 0800 (idle_iv × prod_async).
   Saída: ag[email][data] = [disp0800, comCliente0800, dispReceptivo, comClienteReceptivo, ligacoesTpa, somaTpa_s, ticketsNoIdle, idle_s] */
function getMesExtra(de, ate) {
  de = String(de || '').slice(0, 10); ate = String(ate || '').slice(0, 10);
  var ck = 'mex2|' + de + '|' + ate, cache = CacheService.getScriptCache();
  try { var nc = Number(cache.get(ck + '|n') || 0); if (nc) { var ps = cache.getAll(Array.apply(null, Array(nc)).map(function (_, i) { return ck + '|' + i; })), hit = ''; for (var i = 0; i < nc; i++) { if (ps[ck + '|' + i] == null) { hit = null; break; } hit += ps[ck + '|' + i]; } if (hit) return hit; } } catch (eC) {}
  var f = function (d) { return d >= de && d <= ate; }, A = {}, temApi = {}, temTpa = {}, IV = {};
  var nk = function (e) { return String(e || '').trim().toLowerCase(); };
  var pega = function (e, d) { var k = nk(e); if (!k || !d) return null; var a = A[k] || (A[k] = {}); return a[d] || (a[d] = [0, 0, 0, 0, 0, 0, 0, 0]); };
  lerHist_('api_ocup', COL_AOC, f).forEach(function (r) { temApi[r.data] = 1; var x = pega(r.agente, r.data); if (!x) return; var disp = Number(r.disp) || 0, oc = Math.min(Number(r.oc) || 0, disp); if (Number(r.v)) { x[0] += disp; x[1] += oc; } else if (Number(r.r)) { x[2] += disp; x[3] += oc; } });
  lerHist_('hist_ocupacao_v3', COL_HOC, f).forEach(function (r) { if (temApi[r.data]) return; var x = pega(r.agente, r.data); if (!x) return; var disp = Number(r.seg_disponivel) || 0, oc = Math.min(Number(r.seg_com_cliente) || 0, disp); if (Number(r.atendeu_0800) === 1) { x[0] += disp; x[1] += oc; } else if (Number(r.atendeu_receptivo) === 1) { x[2] += disp; x[3] += oc; } });
  lerHist_('api_tpa', COL_ATPA, f).forEach(function (r) { temTpa[r.data] = 1; var x = pega(r.agente, r.data); if (!x) return; x[4] += Number(r.n) || 0; x[5] += Number(r.s) || 0; });
  lerHist_('hist_tpa', COL_HTPA, f).forEach(function (r) { if (temTpa[r.data]) return; var x = pega(r.agente, r.data); if (!x) return; x[4] += Number(r.ligacoes) || 0; x[5] += Number(r.tpa_soma_s) || 0; });
  lerHist_('idle_iv', COL_IDLE, f).forEach(function (r) { var iv = []; try { iv = JSON.parse(r.iv) || []; } catch (e) {} IV[r.data + '|' + nk(r.agente)] = iv; var x = pega(r.agente, r.data); if (!x) return; iv.forEach(function (z) { x[7] += Math.max(0, z[1] - z[0]); }); });
  lerHist_('prod_async', COL_PRODA, f).forEach(function (r) { var iv = IV[r.data + '|' + nk(r.agente)]; if (!iv || !iv.length) return; var hs = []; try { hs = JSON.parse(r.horas) || []; } catch (e) {} var x = pega(r.agente, r.data); if (!x) return; hs.forEach(function (s) { for (var i = 0; i < iv.length; i++) { if (s >= iv[i][0] && s < iv[i][1]) { x[6]++; break; } } }); });
  Object.keys(A).forEach(function (k) { Object.keys(A[k]).forEach(function (d) { A[k][d] = A[k][d].map(function (v) { return Math.round(v); }); }); });
  var out = JSON.stringify({ de: de, ate: ate, ag: A });
  try { var parts = {}, N = 90000, k = 0; for (var p = 0; p < out.length; p += N) parts[ck + '|' + (k++)] = out.slice(p, p + N); parts[ck + '|n'] = String(k); cache.putAll(parts, 1800); } catch (eP) {}
  return out;
}
