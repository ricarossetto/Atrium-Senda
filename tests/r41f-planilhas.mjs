/**
 * Planilhas sorteadas da rodada 41F: em cada linha há o cliente e outra pessoa, cada um com as suas próprias colunas
 * (REV41E-OBS-05). O sorteio sabe de quem é cada célula, e `checkSheet` compara com o contato lido.
 */
const CLIENT = ['Autor', 'Cliente', 'Nome', 'Nome completo', 'Cliente/Autor', 'Razão social', 'Nome do cliente', 'Autor(es)'];
export const OTHERS = Object.freeze({
  contraria: ['Réu', 'Ré', 'Réus', 'Requerido', 'Reclamada', 'Executado', 'Parte contrária', 'Parte adversa', 'Contraparte', 'Polo passivo', 'Parte passiva', 'Apelado', 'Recorrido', 'Agravada', 'Reconvindo', 'Demandado', 'Embargado'],
  ligada: ['Cônjuge', 'Esposa', 'Representante', 'Advogado', 'Procurador', 'Testemunha', 'Sócio', 'Contato', 'Fiador', 'Representante legal', 'Filho'],
  incerta: ['Titular', 'Empresa', 'Empregador', 'Locatário', 'Coautor', 'Nome 2', 'Segurado', 'Vendedor'],
  desconhecida: ['Enteado', 'Neto', 'Cuidador', 'Curatelado', 'Menor', 'Motorista', 'Afilhado', 'Zelador']
});
const TITLES = { document: ['CPF', 'CNPJ', 'Documento', 'CPF/CNPJ'], mobile: ['Telefone', 'Celular', 'WhatsApp', 'Fone'], email: ['E-mail', 'Email'], city: ['Cidade', 'Município'] };
const FIELDS = Object.keys(TITLES);
const ATTRIBUTES = ['RG', 'Endereço', 'Profissão', 'Estado civil', 'Data de nascimento', 'Nacionalidade', 'CEP', 'Bairro'];
const CASE_DATA = ['Processo', 'Classe', 'Valor da causa', 'Assunto'];
const FEMININE = /^(?:Ré|Reclamada|Agravada|Parte|Contraparte|Esposa|Testemunha|Empresa)/;
const VALUES = {
  document: (own, index) => `${own ? 1 : 2}00.000.0${String(index).padStart(2, '0')}-00`, mobile: (own, index) => `5${own ? 1 : 2}9000${String(index).padStart(2, '0')}`,
  email: (own, index) => `${own ? 'ana' : 'bia'}${index}@example.test`, city: (own, index) => `${own ? 'Esteio' : 'Canoas'}${index}`
};

/** Os mesmos números para a mesma semente: uma falha se repete. */
function randomFrom(seed) {
  let state = seed;
  return limit => {
    state = (state + 0x6D2B79F5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) % limit;
  };
}

/** "CPF" do réu também pode vir como "CPF do réu". Alguns nomes não têm essa forma. */
function possessive(title) {
  if (['Nome', 'Nome completo', 'Razão social', 'Nome 2'].includes(title)) return '';
  if (title === 'Autor(es)') return ' do autor';
  if (['Cliente/Autor', 'Nome do cliente'].includes(title)) return ' do cliente';
  return ` ${FEMININE.test(title) ? 'da' : 'do'} ${title === 'Réus' ? 'réu' : title.toLowerCase()}`;
}

export function* drawSheets({ seed, count, others }) {
  const random = randomFrom(seed);
  const pick = list => list[random(list.length)];
  const some = (list, odds) => list.filter(() => random(odds) === 0);
  let serial = 0;
  const person = (own, title) => {
    const fields = some(FIELDS, 2);
    if (!fields.length && !own) fields.push(pick(FIELDS.slice(0, 3)));
    // Títulos sempre com o nome da pessoa, às vezes ou nunca.
    const naming = random(3);
    const data = fields.map(field => {
      const suffix = naming === 0 || (naming === 1 && random(3) === 0) ? possessive(title) : '';
      return { title: `${suffix ? pick(TITLES[field]).replace('/CNPJ', '') : pick(TITLES[field])}${suffix}`, value: own && random(4) === 0 ? '' : VALUES[field](own, serial += 1), field, own };
    });
    for (const attribute of some(ATTRIBUTES, 6)) data.splice(random(data.length + 1), 0, { title: attribute, value: 'x', own });
    return { name: { title, value: own ? 'Ana Teste' : 'Bia Teste', own }, data };
  };
  for (let drawn = 0; drawn < count; drawn += 1) {
    serial = 0;
    const both = [person(true, pick(CLIENT)), person(false, pick(others))];
    if (random(3) === 0) both.reverse();
    // Dados antes de cada nome só quando a planilha começa por um dado: sem isso, "Autor;Celular;Réu" é o celular do autor.
    const dataFirst = random(5) === 0 && both[0].data.length > 0;
    const columns = both.flatMap(({ name, data }) => (dataFirst ? [...data, name] : [name, ...data]));
    const extra = some(CASE_DATA, 3).map(title => ({ title, value: title === 'Processo' ? '5001111-12.2099.8.21.0001' : '10' }));
    if (random(2)) columns.push(...extra); else columns.unshift(...extra);
    const copies = new Map();
    for (const column of columns) {
      const copy = (copies.get(column.title) || 0) + 1;
      copies.set(column.title, copy);
      column.name = copy > 1 ? `${column.title} (${copy})` : column.title;
    }
    yield { columns, content: `${columns.map(({ title }) => title).join(';')}\n${columns.map(({ value }) => value).join(';')}` };
  }
}

/** O que a leitura errou: `leaked` são dados da outra pessoa no cliente, com ou sem aviso, e `lost`, os dele que não entraram. */
export async function checkSheet(parse, { columns, content }) {
  const { contacts, notices, unusedColumns } = await parse({ filename: 'sorteio.csv', content });
  const found = { read: 0, leaked: [], lost: [] };
  const client = contacts.find(({ name }) => name === 'Ana Teste');
  if (!client) return found;
  found.read = 1;
  for (const field of FIELDS) {
    const cells = columns.filter(column => column.field === field && column.value);
    const other = cells.find(({ own, value }) => !own && value === client[field]);
    // A cidade única da planilha costuma ser a do processo, e é lida sempre (`specs/import-policy.md`).
    const onlyCity = field === 'city' && columns.filter(column => column.field === 'city').length === 1;
    if (other) found.leaked.push({ column: other.name, onlyCity, told: notices.some(notice => notice.includes(`“${other.name}”`)), content });
    const own = cells.filter(cell => cell.own);
    if (own.length && !own.some(({ value }) => value === client[field])) found.lost.push({ column: own[0].name, told: own.some(({ name }) => unusedColumns.includes(name)), content });
  }
  return found;
}
