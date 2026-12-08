export const IPCR_MENSAL = Object.freeze([
  ['1994-07', '6.08'],
  ['1994-08', '5.46'],
  ['1994-09', '1.51'],
  ['1994-10', '1.86'],
  ['1994-11', '3.27'],
  ['1994-12', '2.19'],
  ['1995-01', '1.67'],
  ['1995-02', '0.99'],
  ['1995-03', '1.41'],
  ['1995-04', '1.92'],
  ['1995-05', '2.57'],
  ['1995-06', '1.82']
].map(([competencia, taxa]) => Object.freeze({ competencia, taxa })));

export const IPCR_FONTE = 'IBGE — API de Serviços v3, agregado 86 (Índice de Preços ao Consumidor em Real), variável 103 (Percentual no mês), unidade %, classificação 72 categoria 2640 (Índice geral), localidade N1 Brasil, períodos 199407–199506. Corpo bruto em data/ipcr-ibge-86-20261102.json, SHA-256 5CEFB1CABA2B0046A83848161E27A0D8C2F12B3AE3E3BE19B3846B2DBC025B98, coletado em 2026-11-02T07:35:23Z.';
