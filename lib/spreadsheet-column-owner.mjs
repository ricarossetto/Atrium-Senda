/**
 * De quem é cada coluna de documento, telefone, e-mail e cidade da planilha. "Autor;CPF;Réu;CPF" tem duas pessoas por
 * linha, e o CPF do réu nunca pode entrar no cadastro do cliente, nem quando o do cliente está vazio.
 */

/** Dados que identificam ou localizam uma pessoa. */
export const PERSONAL_FIELDS = Object.freeze(['document', 'mobile', 'email', 'city']);
/** Campos de contato que seguem o dono da linha sem mudar a separação de dados pessoais. */
const CONTACT_EXTRA_FIELDS = Object.freeze(['state', 'profession']);

const startsWith = terms => new RegExp(`^(?:${terms.join('|')})`);
/** Início de palavra que indica a parte contrária. */
const ADVERSE = startsWith([
  're$', 'reus?$', 'requerid', 'reclamad', 'demandad', 'executad', 'acusad', 'denunciad', 'querelad', 'embargad', 'impetrad', 'apelad', 'recorrid', 'agravad', 'reconvind', 'advers', 'contrari', 'contrapartes?$', 'passiv', 'devedor', 'promovid', 'suplicad', 'acionad', 'investigad', 'interpelad'
]);
const SPOUSE = startsWith(['conjuge', 'espos', 'marido', 'mulher$', 'companheir', 'convivente']);
/** Outra pessoa, e não quem é atendido. */
const SOMEONE_ELSE = startsWith([
  'terceir', 'noiv', 'namorad', 'maes?$', 'pai$', 'genitor', 'filh', 'filiacao', 'irma(?:o|os|s)?$', 'avos?$', 'ti[ao]s?$', 'sogr', 'parente', 'familiar',
  'herdeir', 'inventariante', 'curador', 'tutor', 'dependente', 'responsave', 'representante', 'procurador', 'preposto', 'advogad', 'adv$', 'patron[oa]', 'soci[oa]s?$', 'administrador', 'gerente', 'diretor',
  'contador', 'corretor', 'fiador', 'avalista', 'testemunha', 'vizinh', 'amig[oa]', 'emergencia', 'recado', 'indica', 'juiz(?:a|es)?$', 'perit[oa]', 'secretari[oa]', 'atendente', 'funcionari', 'colaborador', 'parceir'
]);
/** Pode ser a própria pessoa atendida ou outra: só é outra com certeza quando um dado se repete ao lado dela. */
const MAYBE_SOMEONE = /^(?:empresas?$|empregador|titular|segurad|beneficiari|paciente|vitima|falecid|reclamante|requerente|exequente|impetrante|credor|locador|locatari|inquilin|proprietari|comprador|vendedor|coautor|usuari[oa]s?$|interessad|destinatari)/;
/** Destes, os que costumam ser o próprio cliente: "Telefone da empresa" é lido, com aviso; "Telefone do titular", não. */
const USUALLY_CLIENT = /^(?:empresas?$|reclamante|requerente|exequente|impetrante|paciente|usuari|interessad)/;
/** Títulos que são dado do cadastro do próprio cliente ou do atendimento: a coluna única depois deles é dele, sem aviso. */
const OWN_RECORD = /^(?:maes?$|pai$|genitor|filiacao|responsave|indica|atendente|secretari|empresas?$|usuari|destinatari)/;

/** Dado que identifica ou localiza alguém, pelo começo da palavra. */
const FIELD_WORDS = Object.freeze({ document: /^(?:cpf|cnpj|doc)/, mobile: /^(?:tel|fone|cel|whats)/, email: /^e?mail/, city: /^(?:cidade|municip)/ });
/** Dado pessoal que o ATRIUM não importa, mas que diz de quem é o trecho da linha: "Réu;RG;Telefone". */
const ATTRIBUTE = /^(?:rg$|identidade|ctps|pis$|pasep|nit$|cnh|passaporte|nasc|idade$|endere|logradouro|rua$|bairro|cep$|profiss|ocupac|cargo|civil$|nacionalid|naturalid|sexo|genero|escolar|renda|salario|end$|especialid|aposentad|maes?$|pai$|genitor|filiacao)/;
/** O que pode vir entre a instituição e os dados dela: "Banco;Compl.;CNPJ". */
const BESIDE_DATA = new RegExp(`${ATTRIBUTE.source}|^(?:compl|num|contrato|obs)`);
/** "Número" e "Contrato" também podem ser do processo, mas ao lado do banco são dados dele; "Número do processo", não. */
const isPlainNumber = words => words.length > 0 && words.every(word => /^(?:n|num|numero|contratos?)$/.test(word));
/** Dado de alguém, no título: "OAB do advogado", "Valor do réu". */
const SOME_DATA = new RegExp(`${ATTRIBUTE.source}|^(?:oab|data|dt$|valor|honorar|prazo|venc|num|numero|uf$)`);
/** O juízo e o cartório têm telefone e e-mail próprios. */
const COURT = /^(?:varas?$|comarca|tribunal|orgao|juizo|juizado|foro$|forum|cartorio|secretaria$|gabinete)/;
/** Instituição que pode ter cadastro próprio na linha: "Banco;CNPJ;Telefone". */
const INSTITUTION = /^(?:banco|orgao|unidade|setor|servico)/;
/** "Banco;Agência;Conta" são dados de pagamento, "Órgão julgador" é o juízo, e "RG;Órgão emissor", dado do documento. */
const ACCOUNT = /^(?:agencia|conta$|pix)/;
const NOT_INSTITUTION = new RegExp(`${ACCOUNT.source}|^(?:hora|cod|federa|julgador|judicia|jurisdic|emissor|exped|exp$|consumidor|habitaciona|classe$|clientes?$|autor(?:a|es)?$)`);
const IDENTITY = /^(?:rg$|identidade|cnh|ctps)/;
const isInstitution = words => (INSTITUTION.test(words[0] || '') || words.includes('pagadora')) && !matching(NOT_INSTITUTION, words);
/** O título traz um dado, uma anotação ou uma classificação, e não o nome de alguém. */
const NOT_A_NAME = new RegExp(`${SOME_DATA.source}|${COURT.source}|^(?:hora|estado|pais$|emiss|exped|validade|compl|ddd|ramal|obs|observ|nota|anota|coment|descri|histor|detalh|informac|status|situac|condic|origem|fonte|canal|campanha|tipo|categoria|grupo|etiqueta|tag|classific|prioridade|area$|setor|banco|agencia|conta$|pix|forma|pagament|parcela|plano|contrato|pasta|codigo|cod$|id$|matricula|inscric|registro|protocolo|beneficio|religi|raca|cor$|site|link|url|insta|face|linkedin|rede$|secao|unidade|audiencia|fase|etapa|servico|assunto|ativo|sim$|qtd|quantidade|total|ordem|item$|apelido|sobrenome|alcunha|tratamento|resumo|motivo|pedido|objeto|vinculo|sistema|periodo|horario|dia$|mes$|ano$|desde|rito|instancia|sentenca|acordo|recurso|parecer|senha|login)`);

const matching = (pattern, words) => words.some(word => pattern.test(word));
/** O título fala de outra pessoa? */
export const mentionsSomeoneElse = words => words.some(word => ADVERSE.test(word) || SPOUSE.test(word) || SOMEONE_ELSE.test(word));
const fieldOf = words => PERSONAL_FIELDS.find(field => matching(FIELD_WORDS[field], words)) || '';
/** "CPF do réu" e "CPF" têm a mesma palavra de dado; "CNPJ" é outra. */
const dataWord = (field, words) => `=${words.find(word => FIELD_WORDS[field]?.test(word)) || ''}`;
const holdsData = (words, pattern = NOT_A_NAME) => Boolean(fieldOf(words)) || matching(pattern, words);
const CLIENT_ROLE = /^(?:clientes?$|autor(?:a|es)?$)/;
/** "Telefone da testemunha", "E-mail do cartório", "Telefone do titular": o título diz que o dado não é do cliente. "Telefone do cliente titular" é dele. */
export const isDataOfAnother = words => mentionsSomeoneElse(words) || matching(COURT, words)
  || words.some(word => /^(?:banco|pagador)/.test(word) || (MAYBE_SOMEONE.test(word) && !USUALLY_CLIENT.test(word) && !(/^titular/.test(word) && matching(CLIENT_ROLE, words))));
/** Depois de "do" ou "da", o que continua sendo da própria pessoa: "Telefone do cliente", "Telefone da residência", "Número do CPF". */
const OWN_PLACE = /^(?:clientes?$|autor(?:a|es)?$|contatos?$|residenc|casa$|lar$|trabalho|servico|emprego|telefone|celular|whats|cpf$|cnpj$|docs?$|documentos?$|rg$|e-?mails?$|partes?$|domicil|local$|\d)/;
/** "Telefone do cuidador": o título fala de alguém que o ATRIUM não conhece. `text` é o título sem acento. */
export const isDataOfUnknown = text => [...text.matchAll(/\bd[oa]s?(?:\([a-z]+\))?\s+(e-?mails?|[a-z0-9]+)/g)].some(([, word]) => !OWN_PLACE.test(word));
/** De quem o título fala: "CPF do requerido" e "Réu" são a mesma parte; "Advogado do réu" é o advogado. */
function roleIn(words) {
  for (const word of words) {
    if (ADVERSE.test(word)) return 'parte contrária';
    if (SPOUSE.test(word)) return 'cônjuge';
    const [found] = word.match(SOMEONE_ELSE) || word.match(MAYBE_SOMEONE) || [];
    if (found) return found;
  }
  return '';
}

const isContact = clean => /contato/.test(clean);
/** "Pessoa de contato" é outra pessoa, como "Contato". */
const isContactPerson = words => words.some(word => /^pessoas?$/.test(word)) && words.some(word => /^contatos?$/.test(word));
const isCompanyDocument = clean => clean.includes('cnpj') && !clean.includes('cpf');
/** "Coautor" é outra pessoa. */
const rolesOf = clean => ['cliente', '(?<!co)autor(?!iz)'].filter(role => new RegExp(role).test(clean));
/** "CPF do cliente" repete "CPF". */
const baseTitle = clean => clean.replace(/(?:d[oa]s?)?(?:clientes?|autor(?:a|es)?)$/, '');
const share = (left, right) => left.some(role => right.includes(role));
/** Quantas colunas que passam no teste existem antes de cada posição. */
const countUntil = (columns, test) => columns.reduce((counts, _, index) => { counts.push(counts[index] + (test(index) ? 1 : 0)); return counts; }, [0]);
/** Há alguma entre as duas posições, sem contar as próprias? */
const anyBetween = (counts, a, b) => counts[Math.max(a, b)] > counts[Math.min(a, b) + 1];

/**
 * Posições das instituições que têm dados próprios na linha: CNPJ, dado com o nome delas no título ("CNPJ do banco") ou
 * dado do cliente que se repete ao lado. Setor e serviço costumam ser anotação: neles, só conta o mesmo título repetido.
 */
function institutionsWithData({ columns, kinds, personal, about }) {
  const isNamed = kind => kind === 'name' || kind === 'other';
  const isPersonal = ({ name }) => personal.has(name);
  const besideIs = (pattern, index) => matching(pattern, columns[index]?.words || []);
  const isOwnNote = index => besideIs(ACCOUNT, index + 1) || besideIs(ACCOUNT, index - 1) || (columns[index].words.includes('orgao') && besideIs(IDENTITY, index - 1));
  const [firstName, firstData] = [kinds.findIndex(isNamed), columns.findIndex(isPersonal)];
  /** Entre o RG e o órgão cabe outra anotação ou o CPF, mas não um telefone, um e-mail nem um nome. */
  const isBetween = index => kinds[index] === 'note' || (kinds[index] === '' && fieldOf(columns[index].words) === 'document');
  /** "RG;UF;Órgão" e "Órgão;RG", depois do nome, também são o emissor, se não houver ao lado CNPJ, outro documento nem o mesmo título repetido. */
  const mayIssueIdentity = index => columns[index].words.includes('orgao') && ((besideIs(IDENTITY, index - 2) && isBetween(index - 1)) || (besideIs(IDENTITY, index + 1) && firstName >= 0 && firstName < index));
  const candidates = columns.flatMap(({ words }, index) => (['', 'note'].includes(kinds[index]) && isInstitution(words) && !isOwnNote(index) ? [index] : []));
  if (!candidates.length) return [];
  const institutions = new Set(candidates);
  const isLinked = index => Boolean(fieldOf(columns[index].words)) && ['', 'note'].includes(kinds[index]) && !about.get(columns[index].name)?.roles.length;
  /** As colunas de dado pessoal ao lado da instituição, até a primeira que fala de outra coisa ou de outra instituição. */
  const dataBeside = (index, step) => {
    const found = [];
    for (let at = index + step; at >= 0 && at < columns.length; at += step) {
      if (isLinked(at)) found.push(at);
      else if (kinds[at] === 'note' ? !matching(BESIDE_DATA, columns[at].words) : kinds[at] !== '' || !isPlainNumber(columns[at].words)) break;
      if (institutions.has(at)) break;
    }
    return found;
  };
  // Os dados que, sem a instituição, seriam de quem dá nome à linha.
  const clientData = new Set();
  let owner = '';
  columns.forEach((column, index) => {
    // "Nome;Nome da mãe;CPF": o dado do cadastro não muda de quem é o que vem depois.
    if (isNamed(kinds[index]) && !matching(OWN_RECORD, column.words)) owner = kinds[index];
    if (owner !== 'other' && isPersonal(column) && kinds[index] === '') clientData.add(index);
  });
  const tally = indexes => {
    const found = new Map();
    for (const index of indexes) for (const key of [fieldOf(columns[index].words), `=${baseTitle(columns[index].clean)}`]) found.set(key, (found.get(key) || 0) + 1);
    return found;
  };
  const everywhere = tally(clientData);
  const [lastName, lastData] = [kinds.findLastIndex(isNamed), columns.findLastIndex(isPersonal)];
  return candidates.filter(index => {
    const { clean, words } = columns[index];
    // Na planilha que começa por um dado e termina em um nome, os dados vêm antes de cada nome, e os da instituição também.
    // Sem nenhum depois dela, só podem ser os de antes.
    const after = dataBeside(index, 1);
    const dataFirst = lastData < Math.max(lastName, index) && (!after.length || (firstData < firstName && firstData < index));
    const beside = dataFirst ? dataBeside(index, -1) : after;
    const here = tally(beside.filter(at => clientData.has(at)));
    const repeated = key => (everywhere.get(key) || 0) > (here.get(key) || 0);
    const isDepartment = /^(?:unidade|setor|servico)/.test(words[0]);
    const sameTitleOnly = dataFirst || /^(?:setor|servico)/.test(words[0]) || mayIssueIdentity(index);
    return beside.some(at => {
      const column = columns[at];
      const field = fieldOf(column.words);
      if (column.clean.endsWith(clean) || (field === 'document' && isCompanyDocument(column.clean) && !isDepartment)) return true;
      // Instituição não tem CPF: ao lado dela, só o mesmo título repetido conta.
      const anyTitle = field === 'document' ? !/^cpf(?!.*cnpj)/.test(column.clean) : !sameTitleOnly;
      return field !== 'city' && repeated(anyTitle ? field : `=${baseTitle(column.clean)}`);
    });
  });
}

/**
 * `columns` são as colunas com título, na ordem da planilha: `{ name, clean, words, text }`. `resolved` são os nomes das
 * colunas aceitas por dado, em ordem de preferência. A função devolvida recebe a coluna de onde saiu o nome da linha e a
 * lista de colunas de nome, e responde quais colunas de cada dado são da mesma pessoa.
 *
 * Os dados pertencem ao nome mais próximo antes deles, ou depois, quando a planilha começa pelos dados. A coluna que não
 * se repete é lida mesmo ao lado de outra pessoa ("Autor;Réu;CPF"), porque a planilha não diz de quem é: `doubtful` traz
 * essas, para o aviso. `withheld` traz as que ficaram de fora por causa de um título que pode ser o nome de alguém.
 */
export function columnOwners(columns, resolved) {
  const position = new Map(columns.map(({ name }, index) => [name, index]));
  const people = new Set([...resolved.person, ...resolved.caseParty]);
  const defendants = new Set(resolved.defendant);
  const extraFieldsByName = new Set(CONTACT_EXTRA_FIELDS.flatMap(field => resolved[field] || []));
  const recognized = new Set(Object.values(resolved).flat().filter(name => !extraFieldsByName.has(name)));
  const personal = new Set(PERSONAL_FIELDS.flatMap(field => resolved[field] || []));
  // O título do dado também diz de quem ele é: "CPF do cliente", "Telefone do contato".
  const about = new Map([...new Set([...personal, ...extraFieldsByName])].map(name => {
    const { clean, text } = columns[position.get(name)];
    const ofContact = isContact(clean) && (/\bd[oa]s?\s+contatos?\b/.test(text) || ((resolved.document || []).includes(name) && !rolesOf(clean).length));
    return [name, { contact: isContact(clean) && (ofContact || !rolesOf(clean).length), ofContact, roles: ofContact ? [] : rolesOf(clean) }];
  }));
  const namesPerson = clean => isContact(clean) && !/cliente|autor/.test(clean.replace(/contatos?d[oa]s?(?:cliente|autor).*/, 'contato'));
  const names = [...people].map(name => ({ name, clean: columns[position.get(name)].clean })).map(({ name, clean }) => ({ name, clean, contact: namesPerson(clean), roles: namesPerson(clean) ? [] : rolesOf(clean) }));
  const nameOf = new Map(names.map(item => [item.name, item]));
  const hasContactName = names.some(item => item.contact) || columns.some(({ words }) => isContactPerson(words));
  const hasPlainName = names.some(item => !item.contact);
  const rolesNamed = new Set(names.flatMap(item => item.roles));
  const servesClients = rolesNamed.size > 0 || [...personal].some(name => about.get(name)?.roles.length);

  /**
   * 'name' (quem pode ser atendido), 'other' (outra pessoa), 'maybe' (pode ser outra), 'guess' (título que o ATRIUM não
   * conhece e que pode ser um nome), 'theirs' (dado de outra, pelo título), 'note' (outro dado que ele não conhece) ou vazio.
   */
  const kinds = columns.map(({ name, words }) => {
    if (defendants.has(name) || isContactPerson(words)) return 'other';
    if (people.has(name)) return 'name';
    // "Telefone do contato" muda de pessoa; "Telefone de contato" é outro telefone da mesma.
    if (personal.has(name)) return about.get(name).ofContact && (hasContactName || servesClients) ? 'theirs' : '';
    if (mentionsSomeoneElse(words)) return holdsData(words.filter(word => !roleIn([word])), SOME_DATA) ? 'theirs' : 'other';
    if (recognized.has(name) && !words.some(word => word.startsWith('destinatari'))) return '';
    const numbered = words.length > 1 && words.some(word => /^\d+o?$/.test(word)) && words.every(word => /^(?:\d+o?|cliente|autora?|parte|contato)$/.test(word));
    if (matching(MAYBE_SOMEONE, words)) return holdsData(words, SOME_DATA) ? 'theirs' : 'maybe';
    return words[0] === 'nome' || numbered ? 'maybe' : holdsData(words) ? 'note' : 'guess';
  });
  const roles = columns.map(({ name, words }, index) => {
    if (kinds[index] === 'name') return nameOf.get(name).contact ? 'contato' : '';
    return personal.has(name) ? (kinds[index] ? 'contato' : '') : isContactPerson(words) ? 'contato' : roleIn(words);
  });

  // "Cliente;CPF;Banco;CNPJ;Telefone": com dados próprios na linha, a instituição é outra pessoa, e não uma anotação.
  const institutions = new Set(institutionsWithData({ columns, kinds, personal, about }));
  for (const index of institutions) kinds[index] = 'maybe';
  // "Cuidador;Telefone do cuidador": o título do dado confirma que o outro título é o nome de alguém.
  const possibleNames = new Map(columns.flatMap(({ clean }, index) => (['maybe', 'guess'].includes(kinds[index]) ? [[clean, index]] : [])));
  if (possibleNames.size) {
    columns.forEach(({ name, clean, words }, index) => {
      if (!fieldOf(words) || !['', 'note'].includes(kinds[index]) || about.get(name)?.roles.length || about.get(name)?.contact) return;
      for (let start = 2; start <= clean.length - 4; start += 1) {
        const owner = possibleNames.get(clean.slice(start));
        if (owner === undefined) continue;
        kinds[owner] = 'maybe';
        roles[owner] ||= `título ${clean.slice(start)}`;
        kinds[index] = 'theirs';
        roles[index] = roles[owner];
        return;
      }
    });
  }

  // "Cliente;Telefone;Vara;Telefone": o título repetido depois do juízo mostra que o telefone é dele.
  const courts = new Set([...resolved.court.filter(name => !institutions.has(position.get(name))), ...columns.flatMap(({ name, words }, index) => (kinds[index] === 'note' && matching(COURT, words) ? [name] : []))]);
  const lastWith = new Map();
  let court = -1;
  columns.forEach(({ name, clean }, index) => {
    if (courts.has(name) && ['', 'note'].includes(kinds[index])) court = index;
    else if (['name', 'other', 'maybe'].includes(kinds[index])) court = -1;
    if (!personal.has(name)) return;
    if (court > (lastWith.get(clean) ?? Infinity)) kinds[court] = 'maybe';
    lastWith.set(clean, index);
  });

  const isPerson = index => ['name', 'other', 'maybe'].includes(kinds[index]);
  const isAdverse = index => defendants.has(columns[index].name) || (kinds[index] !== 'name' && !personal.has(columns[index].name) && matching(ADVERSE, columns[index].words));
  const named = columns.flatMap((_, index) => (isPerson(index) ? [index] : []));
  const rolesHere = new Set(named.map(index => roles[index]).filter(Boolean));
  // "Cliente;Empresa;Telefone" é o contato na empresa. Com coluna de CNPJ, a empresa tem cadastro próprio.
  const hasCompanyData = columns.some(({ clean }) => isCompanyDocument(clean));
  const isOwnRecord = words => matching(OWN_RECORD, words) && !(hasCompanyData && words.some(word => word.startsWith('empresa')));
  /** Os dados ao lado desta coluna merecem conferência? */
  const isLoud = index => isAdverse(index) || (['guess', 'note'].includes(kinds[index]) || courts.has(columns[index].name) ? false : kinds[index] === 'theirs' ? rolesHere.has(roles[index]) && !OWN_RECORD.test(roles[index]) : !isOwnRecord(columns[index].words));
  const isAttribute = index => ['note', 'other'].includes(kinds[index]) && matching(ATTRIBUTE, columns[index].words);
  // Entre títulos iguais, qualquer coluna que o ATRIUM não conhece separa: "Telefone;Endereço;Telefone".
  const breaks = countUntil(columns, index => ['note', 'guess'].includes(kinds[index]));
  // Dado do processo encerra o trecho da pessoa anterior: "Réu;Vara;Telefone". Dado pessoal não encerra.
  const caseData = countUntil(columns, index => kinds[index] === '' && !personal.has(columns[index].name));

  // "CPF;Autor;CPF;Réu": a planilha que começa pelos dados e termina no nome de alguém tem os dados antes de cada nome.
  const isData = columns.map(({ name, words }) => personal.has(name) || Boolean(fieldOf(words)) || words.includes('rg'));
  const startsWithData = named.length > 1 && isData.lastIndexOf(true) < named.at(-1) && columns.some((_, index) => index < named[0] && (isData[index] || isAttribute(index)));

  /** O título do dado: `true` diz que é da pessoa da linha, `false` que é de outra e `null` não diz. */
  const titledFor = (field, column, person) => {
    const { contact, ofContact, roles: owners } = about.get(column);
    if (owners.length) {
      if (person.contact) return !hasPlainName;
      return share(owners, person.roles) || !person.roles.length || !owners.some(role => rolesNamed.has(role));
    }
    if (!contact) return kinds[position.get(column)] === 'theirs' ? false : null;
    if (person.contact) return true;
    // "Telefone de contato" e "Telefone/Contato", sem coluna com o nome do contato, são da própria pessoa.
    const ownToo = (resolved[field] || []).some(other => about.get(other)?.roles.length);
    return hasContactName || (servesClients && ofContact) || ownToo ? false : null;
  };

  const cached = new Map();
  return (nameColumn, preferredName = nameColumn) => {
    const person = nameOf.get(nameColumn);
    if (!person) return { ...Object.fromEntries([...PERSONAL_FIELDS, ...CONTACT_EXTRA_FIELDS].map(field => [field, resolved[field] || []])), doubtful: new Map(), withheld: new Map() };
    const key = `${position.get(nameColumn)}|${nameColumn === preferredName}`;
    if (cached.has(key)) return cached.get(key);
    const self = position.get(nameColumn);
    /** Outro nome de quem pode ser atendido, e não outro título da mesma pessoa ("Razão social" e "Nome fantasia"). */
    const isOtherName = index => {
      const other = nameOf.get(columns[index].name);
      return other.contact !== person.contact || other.clean === person.clean || (other.roles.length > 0 && person.roles.length > 0 && !share(other.roles, person.roles));
    };
    const isMe = index => index === self || (index >= 0 && kinds[index] === 'name' && !isOtherName(index));
    const isLoudOther = index => index >= 0 && !isMe(index) && isLoud(index);

    /** "Nome;Nome da mãe;CPF": depois de um dado do cadastro, a linha continua sendo de quem veio antes dele. */
    const stillMine = new Set();
    /** Para cada posição, a pessoa mais próxima naquele sentido. */
    const nearest = order => {
      const found = [];
      let last = -1;
      for (const index of order) {
        found[index] = last;
        if (kinds[index] === '' || kinds[index] === 'note') continue;
        // "Réu;CPF do réu" continua no réu, e "Réu;Nome da mãe" também: é dado do cadastro dele.
        const goesOn = kinds[index] === 'theirs' ? last >= 0 && roles[index] === roles[last] : false;
        if (goesOn || (kinds[index] !== 'name' && !isLoud(index) && isLoudOther(last))) continue;
        if (isMe(index) || (!isLoud(index) && stillMine.has(last))) stillMine.add(index);
        last = index;
      }
      return found;
    };
    const forward = [...columns.keys()];
    const after = nearest([...forward].reverse());
    stillMine.clear();
    const before = nearest(forward);
    const fields = PERSONAL_FIELDS.map(field => {
      const kept = (resolved[field] || []).map(name => ({ name, index: position.get(name), clean: columns[position.get(name)].clean, mine: titledFor(field, name, person) })).filter(({ mine }) => mine !== false);
      return { field, kept };
    });
    const extraFields = CONTACT_EXTRA_FIELDS.map(field => {
      const kept = (resolved[field] || []).map(name => ({ name, index: position.get(name), clean: columns[position.get(name)].clean, mine: titledFor(field, name, person) })).filter(({ mine }) => mine !== false);
      return { field, kept };
    });
    const dataFirst = startsWithData || fields.some(({ kept }) => {
      const first = kept.reduce((found, item) => (!found || item.index < found.index ? item : found), null);
      if (!first || named[0] < first.index) return false;
      // "Zelador;Telefone;Nome;Telefone": sem outra pessoa depois, o título desconhecido do começo é quem tem o primeiro.
      return kept.some(item => item !== first && item.clean === first.clean && (before[first.index] < 0 || named.at(-1) > item.index));
    });
    const [near, far] = dataFirst ? [after, before] : [before, after];
    const ownerAt = index => (near[index] >= 0 ? near[index] : far[index]);
    for (const { field, kept } of fields) {
      for (const item of kept) {
        item.owner = ownerAt(item.index);
        // O juízo tem telefone e e-mail, mas não tem CPF: "Cliente;Telefone;Vara;Telefone;CPF".
        while (field === 'document' && item.owner >= 0 && courts.has(columns[item.owner].name)) item.owner = near[item.owner];
      }
    }
    for (const { kept } of extraFields) for (const item of kept) item.owner = ownerAt(item.index);

    // O que o título diz ser de outra pessoa também é dado dela: "Réu;CPF do réu;Telefone".
    const titled = new Map();
    const withAttribute = new Set();
    let ownData = false;
    const kept = new Set(fields.flatMap(item => item.kept.map(({ name }) => name)));
    columns.forEach(({ name, words }, index) => {
      const owner = kinds[index] === 'theirs' && near[index] >= 0 && roles[near[index]] !== roles[index] ? index : ownerAt(index);
      const field = fieldOf(words);
      if (kinds[index] === 'theirs' || (personal.has(name) && !kept.has(name))) {
        if (owner < 0 || isMe(owner)) return;
        if (!titled.has(owner)) titled.set(owner, new Map());
        const known = titled.get(owner);
        for (const about of [field, dataWord(field, words)]) if (!known.has(about)) known.set(about, index);
      } else if (stillMine.has(owner) && field !== 'city' && (kept.has(name) || isAttribute(index))) ownData = true;
      else if (isAttribute(index) && owner >= 0 && owner < index && !anyBetween(caseData, owner, index)) withAttribute.add(owner);
    });
    ownData ||= fields.some(item => item.field !== 'city' && item.kept.some(({ mine }) => mine));
    // "Autor;Réu;CPF do réu;CPF;Telefone": o CPF do réu já apareceu, então o seguinte volta a ser de quem dá nome à linha.
    if (!ownData && !dataFirst && titled.size) {
      const inOrder = fields.flatMap(({ field, kept: items }) => items.map(item => ({ item, field }))).sort((a, b) => a.item.index - b.item.index);
      const resumed = new Set();
      for (const { item, field } of inOrder) {
        if (titled.get(item.owner)?.get(dataWord(field, columns[item.index].words)) < item.index) resumed.add(item.owner);
        if (resumed.has(item.owner)) Object.assign(item, { owner: self, resumedFrom: item.owner });
      }
    }

    // Quem, na linha, tem dados próprios: aí todo dado ao lado do nome é dessa pessoa, mesmo o que não se repete.
    const repeats = new Set();
    const repeatsMine = new Set();
    const sameTitle = new Set();
    for (const { field, kept: items } of fields) {
      // "Empresa;CPF do cliente": o título diz que o CPF é de quem dá nome à linha, e não da empresa ao lado.
      const holders = new Set(items.map(({ owner, mine }) => (mine ? self : owner)));
      for (const [owner, others] of titled) if (others.has(field)) holders.add(owner);
      if (holders.size > 1) for (const owner of holders) repeats.add(owner);
      if (items.some(({ owner, mine }) => mine || isMe(owner) || (kinds[owner] === 'other' && stillMine.has(owner)))) for (const owner of holders) repeatsMine.add(owner);
      const byTitle = new Map();
      for (const { clean, owner, mine } of items) if (!mine || isMe(owner)) byTitle.set(baseTitle(clean), (byTitle.get(baseTitle(clean)) || new Set()).add(owner));
      for (const owners of byTitle.values()) {
        const withMe = [...owners].some(isMe);
        if (owners.size > 1) for (const owner of owners) if (withMe || !stillMine.has(owner)) sameTitle.add(owner);
      }
    }
    const hasOwnBlock = index => {
      if (index < 0 || isMe(index)) return false;
      if (kinds[index] === 'theirs') return isAdverse(index) && rolesHere.has(roles[index]);
      if (['maybe', 'guess'].includes(kinds[index])) return repeatsMine.has(index);
      if (kinds[index] === 'other' && !isLoud(index)) return sameTitle.has(index);
      return repeats.has(index) || (isAdverse(index) && (titled.has(index) || (withAttribute.has(index) && ownData)));
    };
    const owners = new Set([...fields.flatMap(item => item.kept.map(({ owner }) => owner)), ...titled.keys()]);
    const separate = new Set([...owners].filter(index => hasOwnBlock(index)));
    /** Outra pessoa com certeza. */
    const isSomeoneElse = index => index >= 0 && !isMe(index) && (separate.has(index) || kinds[index] === 'name' || (kinds[index] === 'other' && !stillMine.has(index)));
    const inBlocks = isSomeoneElse(position.get(preferredName)) || separate.size > 0;

    const doubtful = new Map();
    const withheld = new Map();
    const result = Object.fromEntries(fields.map(({ field, kept: items }) => {
      const separated = inBlocks || items.some(({ owner }) => owner !== items[0].owner);
      const usable = items.filter(({ owner, mine }) => mine || !separated || !isSomeoneElse(owner) || (field === 'city' && items.length === 1 && !isSomeoneElse(position.get(preferredName))));
      const besideName = new Set(usable.filter(({ owner }) => owner === self).map(({ clean }) => clean));
      const isOwn = ({ owner, mine, clean }) => mine || owner === self || (isMe(owner) && !besideName.has(clean));
      const main = usable.find(isOwn) || usable.reduce((found, item) => (!found || Math.abs(item.owner - self) < Math.abs(found.owner - self) ? item : found), null);
      const seen = new Map();
      const list = main ? [main, ...usable.filter(item => item !== main && (isOwn(item) || item.owner === main.owner))].filter(({ index, clean }) => {
        if (!seen.has(clean)) { seen.set(clean, index); return true; }
        return !anyBetween(breaks, seen.get(clean), index);
      }) : [];
      const listed = new Set(list);
      for (const item of items) if (!listed.has(item) && ['maybe', 'guess'].includes(kinds[item.owner]) && !courts.has(columns[item.owner].name)) withheld.set(item.name, { title: columns[item.owner].name, before: item.owner > item.index });
      if (field !== 'city') {
        for (const { name, index, owner, mine, resumedFrom } of list) {
          const beside = resumedFrom ?? owner;
          if (!mine && (resumedFrom !== undefined || (isLoudOther(owner) && !anyBetween(caseData, owner, index)))) doubtful.set(name, { title: columns[beside].name, before: beside > index });
        }
      }
      return [field, list.map(({ name }) => name)];
    }));
    const extrasResult = Object.fromEntries(extraFields.map(({ field, kept: items }) => {
      if (!items.length) return [field, []];
      const separated = inBlocks || items.some(({ owner }) => owner !== items[0].owner);
      const usable = items.filter(({ owner, mine }) => mine || !separated || !isSomeoneElse(owner));
      const besideName = new Set(usable.filter(({ owner }) => owner === self).map(({ clean }) => clean));
      const isOwn = ({ owner, mine, clean }) => mine || owner === self || (isMe(owner) && !besideName.has(clean));
      const main = usable.find(isOwn) || usable.reduce((found, item) => (!found || Math.abs(item.owner - self) < Math.abs(found.owner - self) ? item : found), null);
      const seen = new Map();
      const list = main ? [main, ...usable.filter(item => item !== main && (isOwn(item) || item.owner === main.owner))].filter(({ index, clean }) => {
        if (!seen.has(clean)) { seen.set(clean, index); return true; }
        return !anyBetween(breaks, seen.get(clean), index);
      }) : [];
      const listed = new Set(list);
      for (const item of items) if (!listed.has(item) && ['maybe', 'guess'].includes(kinds[item.owner]) && !courts.has(columns[item.owner].name)) withheld.set(item.name, { title: columns[item.owner].name, before: item.owner > item.index });
      for (const { name, index, owner, mine, resumedFrom } of list) {
        const beside = resumedFrom ?? owner;
        if (!mine && (resumedFrom !== undefined || (isLoudOther(owner) && !anyBetween(caseData, owner, index)))) doubtful.set(name, { title: columns[beside].name, before: beside > index });
      }
      return [field, list.map(({ name }) => name)];
    }));
    cached.set(key, { ...result, ...extrasResult, doubtful, withheld });
    return cached.get(key);
  };
}
