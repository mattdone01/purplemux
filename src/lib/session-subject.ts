/**
 * The JWT subject of the owner's login session: the web app and the phone app sign in through the same route and get
 * the same session cookie, so every answer from a person's own session carries this actor (`requireMissionHuman`).
 * No agent token, no admin token, no curator and no rule answers under it: those reach no session route.
 */
export const SESSION_SUBJECT = 'user';
