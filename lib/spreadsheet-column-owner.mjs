/**
 * De quem é cada coluna de documento, telefone, e-mail e cidade da planilha. "Autor;CPF;Réu;CPF" tem duas pessoas por
 * linha, e o CPF do réu nunca pode entrar no cadastro do cliente, nem quando o do cliente está vazio.
 */

/** Dados que identificam ou localizam uma pessoa. */
export const PERSONAL_FIELDS = Object.freeze(['document', 'mobile', 'email', 'city']);

/** Início de palavra que indica outra pessoa, e não quem é atendido. */
const SOMEONE_ELSE = new RegExp(`^(?:${[
  're$', 'reus?$', 'requerid', 'reclamad', 'demandad', 'executad', 'acusad', 'denunciad', 'querelad', 'embargad', 'impetrad', 'advers', 'contrari', 'devedor', 'terceir',
  'conjuge', 'espos', 'marido', 'mulher$', 'companheir', 'convivente', 'noiv', 'namorad', 'maes?$', 'pai$', 'genitor', 'filh', 'filiacao', 'irma(?:o|os|s)?$', 'avos?$', 'ti[ao]s?$', 'sogr', 'parente', 'familiar',
  'herdeir', 'inventariante', 'curador', 'tutor', 'dependente', 'responsave', 'representante', 'procurador', 'preposto', 'advogad', 'adv$', 'patron[oa]', 'soci[oa]s?$', 'administrador', 'gerente', 'diretor',
  'contador', 'corretor', 'fiador', 'avalista', 'testemunha', 'vizinh', 'amig[oa]', 'emergencia', 'recado', 'indica', 'juiz(?:a|es)?$', 'perit[oa]', 'secretari[oa]', 'atendente', 'funcionari', 'colaborador', 'parceir'
].join('|')})`);
/** Pode ser a própria pessoa atendida ou outra: o título não impede a leitura, mas os dados depois dele são de outro cadastro. */
const MAYBE_SOMEONE = /^(?:empresas?$|empregador|titular|segurad|beneficiari|paciente|vitima|falecid|reclamante|requerente|exequente|impetrante|credor|locador|locatari|inquilin|proprietari|comprador|vendedor|coautor|usuari[oa]s?$|interessad)/;
/** A coluna traz um dado, e não o nome de alguém: "Telefone da mãe", "OAB do advogado". */
const DATA_WORD = /^(?:cpf|cnpj|rg$|doc|tel|fone|cel|whats|e?mail|data|dt$|nasc|endere|cidade|municip|profiss|valor|honorar|prazo|venc|oab|num|uf$|cep$|bairro|idade)/;

/** Entre esses dados, os que costumam vir juntos ao lado de um nome. */
const PERSONAL_WORD = /^(?:cpf|cnpj|rg$|doc|tel|fone|cel|whats|e?mail|cidade|municip)/;

/** O título fala de outra pessoa? */
export const mentionsSomeoneElse = words => words.some(word => SOMEONE_ELSE.test(word));

const isContact = clean => /contato/.test(clean);
const rolesOf = clean => ['cliente', 'autor(?!iz)'].filter(role => new RegExp(role).test(clean));
/** "CPF do cliente" repete "CPF". */
const baseTitle = clean => clean.replace(/(?:d[oa]s?)?(?:clientes?|autor(?:a|es)?)$/, '');
const share = (left, right) => left.some(role => right.includes(role));

/**
 * `columns` são as colunas com título, na ordem da planilha: `{ name, clean, words, text }`. `resolved` são os nomes das
 * colunas aceitas por dado, em ordem de preferência. A função devolvida recebe a coluna de onde saiu o nome da linha e a
 * lista de colunas de nome, e responde quais colunas de cada dado são da mesma pessoa.
 *
 * Os dados pertencem ao nome mais próximo antes deles, ou depois, quando a planilha começa pelos dados. Uma coluna só,
 * sem outra igual, continua valendo mesmo depois do nome de outra pessoa: "Nome;Nome da mãe;Telefone". `doubtful` traz
 * as que vêm logo depois da parte contrária.
 */
export function columnOwners(columns, resolved) {
  const position = new Map(columns.map(({ name }, index) => [name, index]));
  const people = new Set([...resolved.person, ...resolved.caseParty]);
  const defendants = new Set(resolved.defendant);
  const recognized = new Set(Object.values(resolved).flat());
  const personal = new Set(PERSONAL_FIELDS.flatMap(field => resolved[field]));
  // O título do dado também diz de quem ele é: "CPF do cliente", "Telefone do contato".
  const about = new Map([...personal].map(name => {
    const { clean, text } = columns[position.get(name)];
    const ofContact = isContact(clean) && (/\bd[oa]s?\s+contatos?\b/.test(text) || (resolved.document.includes(name) && !rolesOf(clean).length));
    return [name, { contact: isContact(clean) && (ofContact || !rolesOf(clean).length), ofContact, roles: ofContact ? [] : rolesOf(clean) }];
  }));
  const namesPerson = clean => isContact(clean) && !/cliente|autor/.test(clean.replace(/contatos?d[oa]s?(?:cliente|autor).*/, 'contato'));
  const names = [...people].map(name => ({ name, clean: columns[position.get(name)].clean })).map(({ name, clean }) => ({ name, clean, contact: namesPerson(clean), roles: namesPerson(clean) ? [] : rolesOf(clean) }));
  const nameOf = new Map(names.map(item => [item.name, item]));
  const hasContactName = names.some(item => item.contact);
  const hasPlainName = names.some(item => !item.contact);
  const rolesNamed = new Set(names.flatMap(item => item.roles));
  const servesClients = rolesNamed.size > 0 || [...about.values()].some(({ roles }) => roles.length);

  /** 'name' (quem pode ser atendido), 'other' (outra pessoa), 'maybe', 'unknown' ou vazio. */
  const kinds = columns.map(({ name, words }) => {
    if (defendants.has(name)) return 'other';
    if (people.has(name)) return 'name';
    // "Telefone do contato" muda de pessoa; "Telefone de contato" é outro telefone da mesma.
    if (personal.has(name)) return about.get(name).ofContact && (hasContactName || servesClients) ? 'maybe' : '';
    if (mentionsSomeoneElse(words)) return words.some(word => DATA_WORD.test(word)) ? 'maybe' : 'other';
    if (recognized.has(name)) return '';
    const numbered = words.length > 1 && words.some(word => /^\d+o?$/.test(word)) && words.every(word => /^(?:\d+o?|cliente|autora?|parte|contato)$/.test(word));
    return words[0] === 'nome' || numbered || words.some(word => MAYBE_SOMEONE.test(word)) ? 'maybe' : 'unknown';
  });
  const isPerson = kind => kind !== '' && kind !== 'unknown';
  // `unknowns` e `others` contam, até cada posição, as colunas desconhecidas e as que não são dado pessoal.
  const [before, after, unknowns, others] = [[], [], [0], [0]];
  for (let i = 0, last = -1; i < columns.length; i += 1) {
    before.push(last);
    if (isPerson(kinds[i])) last = i;
    unknowns.push(unknowns[i] + (kinds[i] === 'unknown' ? 1 : 0));
    others.push(others[i] + (personal.has(columns[i].name) ? 0 : 1));
  }
  for (let i = columns.length - 1, last = -1; i >= 0; i -= 1) {
    after[i] = last;
    if (isPerson(kinds[i])) last = i;
  }

  // "CPF;Autor;CPF;Réu": a planilha que começa pelos dados e termina no nome de alguém tem os dados antes de cada nome.
  const isData = columns.map(({ name, words }) => personal.has(name) || words.some(word => PERSONAL_WORD.test(word)));
  const named = columns.flatMap((_, index) => (isPerson(kinds[index]) && !isData[index] ? [index] : []));
  const startsWithData = named.length > 1 && isData.indexOf(true) < named[0] && isData.lastIndexOf(true) < named.at(-1);

  /** O título do dado: `true` diz que é da pessoa da linha, `false` que é de outra e `null` não diz. */
  const titledFor = (field, column, person) => {
    const { contact, ofContact, roles } = about.get(column);
    if (roles.length) {
      if (person.contact) return !hasPlainName;
      return share(roles, person.roles) || !person.roles.length || !roles.some(role => rolesNamed.has(role));
    }
    if (!contact) return null;
    if (person.contact) return true;
    // "Telefone de contato" e "Telefone/Contato", sem coluna com o nome do contato, são da própria pessoa.
    const ownToo = resolved[field].some(other => about.get(other).roles.length);
    return hasContactName || (servesClients && ofContact) || ownToo ? false : null;
  };

  const cached = new Map();
  return (nameColumn, preferredName = nameColumn) => {
    const everything = Object.fromEntries(PERSONAL_FIELDS.map(field => [field, resolved[field]]));
    const person = nameOf.get(nameColumn);
    if (!person) return { ...everything, doubtful: new Map() };
    const key = `${position.get(nameColumn)}|${nameColumn === preferredName}`;
    if (cached.has(key)) return cached.get(key);
    const self = position.get(nameColumn);
    /** Outra pessoa com certeza, e não outro título da mesma ("Razão social" e "Nome fantasia"). */
    const isSomeoneElse = index => {
      if (index < 0 || index === self || kinds[index] === 'maybe') return false;
      if (kinds[index] === 'other') return true;
      const other = nameOf.get(columns[index].name);
      return other.contact !== person.contact || other.clean === person.clean || (other.roles.length > 0 && person.roles.length > 0 && !share(other.roles, person.roles));
    };
    const isAlias = index => index >= 0 && kinds[index] === 'name' && !isSomeoneElse(index);

    const fields = PERSONAL_FIELDS.map(field => {
      const kept = resolved[field].map(name => ({ name, index: position.get(name), clean: columns[position.get(name)].clean, mine: titledFor(field, name, person) })).filter(({ mine }) => mine !== false);
      return { field, kept };
    });
    const dataFirst = startsWithData || fields.some(({ kept }) => {
      const first = kept.reduce((found, item) => (!found || item.index < found.index ? item : found), null);
      return first && before[first.index] < 0 && kept.some(item => item !== first && item.clean === first.clean);
    });
    const [near, far] = dataFirst ? [after, before] : [before, after];
    for (const { kept } of fields) for (const item of kept) item.owner = near[item.index] >= 0 ? near[item.index] : far[item.index];
    // O mesmo título ao lado de dois nomes ("Autor;Telefone;Réu;CPF;Telefone"): aí todo dado é do nome ao lado, mesmo o
    // que não se repete. Com títulos diferentes, só o dado repetido é separado ("Nome;Celular;Nome da mãe;Telefone;E-mail"),
    // salvo ao lado da parte contrária.
    const inBlocks = isSomeoneElse(position.get(preferredName)) || fields.some(({ kept }) => {
      const ownersOf = new Map();
      const mixed = kept.some(({ owner }) => owner !== kept[0].owner);
      for (const { clean, owner } of kept) ownersOf.set(baseTitle(clean), (ownersOf.get(baseTitle(clean)) || new Set()).add(owner));
      return kept.some(({ clean, owner, mine }) => !mine && isSomeoneElse(owner) && (ownersOf.get(baseTitle(clean)).size > 1 || (defendants.has(columns[owner].name) && mixed)));
    });

    const doubtful = new Map();
    const result = Object.fromEntries(fields.map(({ field, kept }) => {
      const separated = inBlocks || kept.some(({ owner }) => owner !== kept[0].owner);
      const usable = kept.filter(({ owner, mine }) => mine || !separated || !isSomeoneElse(owner) || (field === 'city' && kept.length === 1 && !isSomeoneElse(position.get(preferredName))));
      const besideName = new Set(usable.filter(({ owner }) => owner === self).map(({ clean }) => clean));
      const isOwn = ({ owner, mine, clean }) => mine || owner === self || (isAlias(owner) && !besideName.has(clean));
      const main = usable.find(isOwn) || usable[0];
      const sameTitle = new Map();
      const list = main ? [main, ...usable.filter(item => item !== main && (isOwn(item) || item.owner === main.owner))].filter(({ index, clean }) => {
        // Entre duas colunas de mesmo título, uma que o ATRIUM não reconhece pode ser o nome de alguém.
        if (!sameTitle.has(clean)) { sameTitle.set(clean, index); return true; }
        const other = sameTitle.get(clean);
        return unknowns[Math.max(index, other)] === unknowns[Math.min(index, other)];
      }) : [];
      if (field !== 'city') {
        for (const { name, index, owner, mine } of list) {
          if (mine || owner < 0 || owner > index || !defendants.has(columns[owner].name)) continue;
          if (others[owner + 1] === others[index]) doubtful.set(name, columns[owner].name);
        }
      }
      return [field, list.map(({ name }) => name)];
    }));
    cached.set(key, { ...result, doubtful });
    return cached.get(key);
  };
}
