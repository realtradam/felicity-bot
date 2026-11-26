/** Board/team/client id grammars of the Minah board contract (A2.5, A4). */
export const BOARD_ID = /^n_[0-9a-f]{12}$/;
export const TEAM_ID = /^t_[0-9a-f]{16}$/;
export const CLIENT_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export interface BoardRef {
  /** The reference as typed, lowercased and without surrounding backticks. */
  ref: string;
  boardId: string;
  teamId?: string;
  clientId?: string;
}

/**
 * A2.5: parse a user-typed board reference. Lowercase, strip one pair of surrounding
 * backticks, then accept `n_…`, `t_…/n_…` or `<clientId>/t_…/n_…`. Anything else is not
 * a reference (`undefined`), so the caller answers "no board with that id".
 */
export function parseBoardRef(input: string): BoardRef | undefined {
  let ref = input.trim();
  if (ref.length >= 2 && ref.startsWith('`') && ref.endsWith('`'))
    ref = ref.slice(1, -1);
  ref = ref.trim().toLowerCase();
  if (!ref) return undefined;
  const parts = ref.split('/');
  if (parts.length === 1) {
    const boardId = parts[0]!;
    return BOARD_ID.test(boardId) ? { ref, boardId } : undefined;
  }
  if (parts.length === 2) {
    const [teamId, boardId] = parts as [string, string];
    return TEAM_ID.test(teamId) && BOARD_ID.test(boardId)
      ? { ref, boardId, teamId }
      : undefined;
  }
  if (parts.length === 3) {
    const [clientId, teamId, boardId] = parts as [string, string, string];
    return CLIENT_ID.test(clientId) &&
      TEAM_ID.test(teamId) &&
      BOARD_ID.test(boardId)
      ? { ref, boardId, teamId, clientId }
      : undefined;
  }
  return undefined;
}

/** A2.1's disambiguated form. */
export function qualifiedRef(row: {
  clientId: string;
  teamId: string;
  boardId: string;
}): string {
  return `${row.clientId}/${row.teamId}/${row.boardId}`;
}
