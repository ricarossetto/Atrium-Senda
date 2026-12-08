import assert from 'node:assert/strict';
import { TransicoesError, buildTransicoes, pontosExigidos, idadeExigidaMeses } from '../lib/calc/transicoes.mjs';

assert.equal(pontosExigidos('masculino', 2019), 96);
assert.equal(pontosExigidos('feminino', 2026), 93);
assert.equal(pontosExigidos('masculino', 2035), 105, 'Pontos têm teto de 105 para homens.');
assert.equal(pontosExigidos('feminino', 2040), 100, 'Pontos têm teto de 100 para mulheres.');
assert.equal(idadeExigidaMeses('feminino', 2019), 56 * 12);
assert.equal(idadeExigidaMeses('feminino', 2031), 62 * 12);
assert.equal(idadeExigidaMeses('feminino', 2040), 62 * 12, 'Idade progressiva para no teto.');
assert.equal(idadeExigidaMeses('masculino', 2027), 65 * 12);
assert.throws(() => pontosExigidos('outro', 2026), TransicoesError);

const homem = buildTransicoes({
  sexo: 'masculino',
  dataNascimento: '1964-05-10',
  mesesAteReforma: 397,
  mesesAposReforma: 47,
  dataReferencia: '2026-09-18'
});
assert.equal(homem.idadeAnos, 62);
assert.equal(homem.tempoTotalAnos, 37);
assert.equal(homem.regras.find(regra => regra.id === 'direito-adquirido').elegivel, false);
assert.equal(homem.regras.find(regra => regra.id === 'pontos').elegivel, false);
assert.equal(homem.regras.find(regra => regra.id === 'pontos').faltas.pontos, 4, '99 pontos contra 103 exigidos em 2026.');
assert.equal(homem.regras.find(regra => regra.id === 'idade-progressiva').elegivel, false);
assert.equal(homem.regras.find(regra => regra.id === 'pedagio-50').elegivel, true);
assert.equal(homem.regras.find(regra => regra.id === 'pedagio-50').rmi, 'fator-previdenciario');
assert.match(homem.regras.find(regra => regra.id === 'pedagio-50').observacao, /fator previdenciário/);
assert.equal(homem.regras.find(regra => regra.id === 'pedagio-100').elegivel, true);
assert.equal(homem.regras.find(regra => regra.id === 'pedagio-100').rmi, '100%-media');
assert.equal(homem.regras.find(regra => regra.id === 'idade-permanente').elegivel, false);
assert.equal(homem.observacoes.length, 3);

const mulher = buildTransicoes({
  sexo: 'feminino',
  dataNascimento: '1970-10-01',
  mesesAteReforma: 240,
  mesesAposReforma: 90,
  dataReferencia: '2026-09-18'
});
assert.equal(mulher.idadeAnos, 55);
assert.equal(mulher.regras.find(regra => regra.id === 'pedagio-50').faltas.aplicavel, false);
assert.match(mulher.regras.find(regra => regra.id === 'pedagio-50').observacao, /não aplicável/);
assert.equal(mulher.regras.find(regra => regra.id === 'pedagio-100').faltas.tempoMeses, 150);
assert.equal(mulher.regras.find(regra => regra.id === 'pedagio-100').faltas.idadeMeses, 13);

const mulherElegivel = buildTransicoes({
  sexo: 'feminino',
  dataNascimento: '1966-03-01',
  mesesAteReforma: 360,
  mesesAposReforma: 60,
  dataReferencia: '2026-09-18'
});
assert.equal(mulherElegivel.regras.find(regra => regra.id === 'direito-adquirido').elegivel, true);
assert.equal(mulherElegivel.regras.find(regra => regra.id === 'pontos').elegivel, true, '95 pontos ≥ 93 exigidos em 2026.');
assert.equal(mulherElegivel.regras.find(regra => regra.id === 'idade-progressiva').elegivel, true);
assert.equal(mulherElegivel.regras.find(regra => regra.id === 'pedagio-100').faltas.aplicavel, false);
assert.equal(mulherElegivel.regras.find(regra => regra.id === 'idade-permanente').faltas.idadeMeses, 18);

assert.throws(() => buildTransicoes({ sexo: 'feminino' }), TransicoesError);
assert.throws(() => buildTransicoes({ sexo: 'outro', dataNascimento: '1970-01-01' }), TransicoesError);
assert.throws(() => buildTransicoes({ sexo: 'feminino', dataNascimento: '1970-01-01', mesesAteReforma: -1 }), TransicoesError);
assert.throws(() => buildTransicoes({ sexo: 'feminino', dataNascimento: '1970-13-01' }), Error);

// Fronteiras do art. 17: exige mais de 28 anos (mulher) e mais de 33 (homem).
const mulher28 = buildTransicoes({
  sexo: 'feminino',
  dataNascimento: '1970-10-01',
  mesesAteReforma: 336,
  mesesAposReforma: 36,
  dataReferencia: '2026-09-18'
});
assert.equal(mulher28.regras.find(regra => regra.id === 'pedagio-50').elegivel, false, '28 anos exatos não atendem ao art. 17.');

const mulher28mais = buildTransicoes({
  sexo: 'feminino',
  dataNascimento: '1970-10-01',
  mesesAteReforma: 337,
  mesesAposReforma: 35,
  dataReferencia: '2026-09-18'
});
assert.equal(mulher28mais.regras.find(regra => regra.id === 'pedagio-50').elegivel, true, '28 anos e 1 mês atendem ao art. 17.');

const homem33 = buildTransicoes({
  sexo: 'masculino',
  dataNascimento: '1964-05-10',
  mesesAteReforma: 396,
  mesesAposReforma: 48,
  dataReferencia: '2026-09-18'
});
assert.equal(homem33.regras.find(regra => regra.id === 'pedagio-50').elegivel, false, '33 anos exatos não atendem ao art. 17.');

const homem33mais = buildTransicoes({
  sexo: 'masculino',
  dataNascimento: '1964-05-10',
  mesesAteReforma: 397,
  mesesAposReforma: 47,
  dataReferencia: '2026-09-18'
});
assert.equal(homem33mais.regras.find(regra => regra.id === 'pedagio-50').elegivel, true, '33 anos e 1 mês atendem ao art. 17.');
assert.equal(homem33mais.regras.find(regra => regra.id === 'pedagio-50').requisitos[0], 'Faltavam menos de 2 anos em 13/11/2019');

// Art. 18 (filiado até a reforma) x art. 19 (filiado após a reforma).
const homemPos15 = buildTransicoes({
  sexo: 'masculino',
  dataNascimento: '1961-12-05',
  mesesAteReforma: 0,
  mesesAposReforma: 180,
  dataReferencia: '2026-12-05'
});
const regraPos15 = homemPos15.regras.find(regra => regra.id === 'idade-permanente');
assert.equal(regraPos15.fundamento, 'EC 103/2019, art. 19');
assert.equal(regraPos15.elegivel, false, 'Homem filiado após a reforma precisa de 20 anos.');
assert.equal(regraPos15.faltas.tempoMeses, 60, 'Faltam 60 meses para os 20 anos.');
assert.equal(regraPos15.faltas.carenciaMeses, undefined, 'A carência de 180 contribuições está cumprida.');

const homemPos20 = buildTransicoes({
  sexo: 'masculino',
  dataNascimento: '1961-12-05',
  mesesAteReforma: 0,
  mesesAposReforma: 240,
  dataReferencia: '2026-12-05'
});
assert.equal(homemPos20.regras.find(regra => regra.id === 'idade-permanente').elegivel, true, '20 anos atendem ao art. 19.');

const mulherPos15 = buildTransicoes({
  sexo: 'feminino',
  dataNascimento: '1964-12-05',
  mesesAteReforma: 0,
  mesesAposReforma: 180,
  dataReferencia: '2026-12-05'
});
const regraMulherPos15 = mulherPos15.regras.find(regra => regra.id === 'idade-permanente');
assert.equal(regraMulherPos15.fundamento, 'EC 103/2019, art. 19');
assert.equal(regraMulherPos15.elegivel, true, 'Mulher filiada após a reforma precisa de 15 anos.');

const preReforma = buildTransicoes({
  sexo: 'masculino',
  dataNascimento: '1956-03-01',
  mesesAteReforma: 305,
  mesesAposReforma: 115,
  dataReferencia: '2026-09-18'
});
const regraPreReforma = preReforma.regras.find(regra => regra.id === 'idade-permanente');
assert.equal(regraPreReforma.fundamento, 'EC 103/2019, art. 18');
assert.equal(regraPreReforma.elegivel, true, 'Filiado até a reforma usa o art. 18.');

// Progressão da idade feminina do art. 18, § 1º: 60, 60,5, 61, 61,5 e 62.
const progressaoArt18 = [
  ['2019-11-13', '60'],
  ['2020-11-13', '60,5'],
  ['2021-11-13', '61'],
  ['2022-11-13', '61,5'],
  ['2023-11-13', '62'],
  ['2026-11-13', '62']
];
for (const [dataReferencia, idadeEsperada] of progressaoArt18) {
  const r = buildTransicoes({
    sexo: 'feminino',
    dataNascimento: '1959-11-13',
    mesesAteReforma: 300,
    mesesAposReforma: 0,
    dataReferencia
  });
  const regra = r.regras.find((x) => x.id === 'idade-permanente');
  assert.equal(regra.fundamento, 'EC 103/2019, art. 18');
  assert.ok(
    regra.requisitos[0].includes(`${idadeEsperada} anos`),
    `Em ${dataReferencia} a idade exigida deveria ser ${idadeEsperada}: ${regra.requisitos[0]}`
  );
}

// Arts. 15 e 16 não alcançam quem se filiou após a reforma.
const posReforma = buildTransicoes({
  sexo: 'masculino',
  dataNascimento: '1961-12-05',
  mesesAteReforma: 0,
  mesesAposReforma: 480,
  dataReferencia: '2026-12-05'
});
const pontosPos = posReforma.regras.find((x) => x.id === 'pontos');
const idadePos = posReforma.regras.find((x) => x.id === 'idade-progressiva');
assert.equal(pontosPos.elegivel, false, 'Pontos é regra de transição para filiado até a reforma.');
assert.deepEqual(pontosPos.faltas, { aplicavel: false });
assert.equal(idadePos.elegivel, false, 'Idade progressiva é regra de transição para filiado até a reforma.');
assert.deepEqual(idadePos.faltas, { aplicavel: false });
assert.match(
  posReforma.regras.find((x) => x.id === 'idade-permanente').observacao,
  /Enquadramento pós-reforma inferido/,
  'A ausência de contribuições até 13/11/2019 precisa ser declarada como inferência.'
);

const preReformaComFlag = buildTransicoes({
  sexo: 'masculino',
  dataNascimento: '1961-12-05',
  mesesAteReforma: 0,
  mesesAposReforma: 480,
  dataReferencia: '2026-12-05',
  filiadoAntesReforma: true
});
assert.equal(
  preReformaComFlag.regras.find((x) => x.id === 'pontos').elegivel,
  true,
  'O sinalizador explícito preserva a elegibilidade pré-reforma mesmo sem meses lançados até 13/11/2019.'
);
assert.equal(
  preReformaComFlag.regras.find((x) => x.id === 'idade-progressiva').elegivel,
  true,
  'Idade progressiva idem.'
);
assert.doesNotMatch(
  preReformaComFlag.regras.find((x) => x.id === 'idade-permanente').observacao,
  /Enquadramento pós-reforma inferido/
);

console.log('Comparador EC 103 aprovado: pontos, idade progressiva, pedágios, direito adquirido, art. 18 e art. 19 PASS.');
