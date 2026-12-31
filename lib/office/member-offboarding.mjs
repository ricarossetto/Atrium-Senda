/**
 * Transferência e limpeza de vínculos de um membro no acervo oficial.
 * Pura: recebe o estado mutável, o alvo, o substituto opcional e as equipes já
 * resolvidas. Usada pelo desligamento (`/api/office/members/:id/offboard`) e pela
 * exclusão de usuário (`/api/auth/users/delete`) para não deixar IDs órfãos.
 */
export function transferMemberWork(state, { target, replacement = null, teams = [], actorId = '', now = new Date() } = {}) {
  const targetIds = new Set(
    [target?.id, target?.username]
      .map(value => String(value || '').trim())
      .filter(Boolean)
  );
  const targetNames = new Set(
    [target?.displayName, target?.username]
      .map(name => String(name || '').trim().toLowerCase())
      .filter(Boolean)
  );
  const replacementId = replacement ? String(replacement.id || replacement.username || '').trim() : '';
  const replacementName = replacement ? String(replacement.displayName || replacement.username || '').trim() : '';
  const assignedAt = new Date(now).toISOString();

  const teamList = Array.isArray(teams) ? teams : [];
  const targetTeamIds = new Set(
    teamList
      .filter(team => (team?.memberIds || []).some(id => targetIds.has(String(id))))
      .map(team => String(team.id))
  );
  // Equipe que só tinha o alvo fica sem integrante algum depois do desligamento/exclusão:
  // a atribuição sai do processo para a equipe poder ser excluída e não ficar presa.
  const emptiedTeamIds = new Set(
    teamList
      .filter(team => targetTeamIds.has(String(team.id)))
      .filter(team => !(team.memberIds || []).some(id => !targetIds.has(String(id))))
      .map(team => String(team.id))
  );

  let processes = 0;
  let tasks = 0;
  let deactivatedPrivateTerms = 0;

  for (const process of Array.isArray(state?.processes) ? state.processes : []) {
    if (!process || process.scope === 'private') continue;
    const ids = Array.isArray(process.responsibleUserIds) ? process.responsibleUserIds.map(String) : [];
    const directTarget = ids.some(id => targetIds.has(id));
    const assignedTeams = Array.isArray(process.assignedTeamIds) ? process.assignedTeamIds.map(String) : [];
    const teamGrant = assignedTeams.some(id => targetTeamIds.has(id));
    const transferFromTeam = Boolean(replacementId) && teamGrant;
    const remainingTeams = assignedTeams.filter(id => !emptiedTeamIds.has(id));
    const teamsChanged = remainingTeams.length !== assignedTeams.length;
    // Concessão individual também é vínculo do membro: sai mesmo quando a atribuição não muda.
    const grants = Array.isArray(process.accessGrants) ? process.accessGrants : [];
    const remainingGrants = grants.filter(grant => !targetIds.has(String(grant?.userId ?? '')));
    if (remainingGrants.length !== grants.length) process.accessGrants = remainingGrants;
    if (!directTarget && !transferFromTeam && !teamsChanged) continue;

    if (directTarget || transferFromTeam) {
      const next = ids.filter(id => !targetIds.has(id));
      if (replacementId && !next.includes(replacementId)) next.push(replacementId);
      process.responsibleUserIds = next;
      const nextResponsibles = String(process.responsible || '')
        .split(',')
        .map(part => part.trim())
        .filter(Boolean)
        .filter(part => !targetNames.has(part.toLowerCase()));
      if (replacementName && !nextResponsibles.some(part => part.toLowerCase() === replacementName.toLowerCase())) {
        nextResponsibles.push(replacementName);
      }
      process.responsible = nextResponsibles.join(', ');
      process.assignedBy = String(actorId || '');
      process.assignedAt = assignedAt;
    }
    if (teamsChanged) process.assignedTeamIds = remainingTeams;
    processes += 1;
  }

  for (const task of Array.isArray(state?.tasks) ? state.tasks : []) {
    if (!task || task.scope === 'private') continue;
    if (targetIds.has(String(task.assigneeUserId || ''))) {
      task.assigneeUserId = replacementId;
      task.responsible = replacementName;
      tasks += 1;
    }
    if (Array.isArray(task.followerUserIds)) {
      task.followerUserIds = task.followerUserIds.filter(id => !targetIds.has(String(id)));
    }
  }

  for (const term of Array.isArray(state?.terms) ? state.terms : []) {
    if (!term || term.scope !== 'private') continue;
    const ownerId = String(term.privateOwnerUserId || term.ownerUserId || '').trim();
    if (!targetIds.has(ownerId)) continue;
    if (term.active !== false || term.captureSuppressed !== true) {
      term.active = false;
      term.captureSuppressed = true;
      term.updatedAt = assignedAt;
      deactivatedPrivateTerms += 1;
    }
  }

  return { processes, tasks, deactivatedPrivateTerms };
}
