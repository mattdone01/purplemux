'use strict';
// Wave-7 acceptance checks: the Mission Control page through the candidate's production build. A
// signed-in human gets the Needs you answer list as the default view (MC-1, owner 1 Dec 2026; story 12
// AC 1 made the owner board the default before), the GitHub board one tap away at ?view=board, the
// previous owner board at ?view=legacy-board, and the snapshot route the answer list reads answers.
//
// `wave7(inst, helpers)` returns results in checks.cjs's shape: { status, id, what, measured?, expected? }.

const NEEDS_YOU = 'id="needs-you-heading"';
const BOARD = 'data-github-board';
const LEGACY_BOARD = 'data-owner-board';

/** Which view the served HTML renders: exactly one of the three markers, else unknown; -1 when absent. */
const pageView = (html) => {
  const text = String(html);
  const needsYou = text.indexOf(NEEDS_YOU);
  const board = text.indexOf(BOARD);
  const legacyBoard = text.indexOf(LEGACY_BOARD);
  const found = [['answers', needsYou], ['board', board], ['legacy-board', legacyBoard]].filter(([, at]) => at >= 0);
  return { needsYou, board, legacyBoard, view: found.length === 1 ? found[0][0] : 'unknown' };
};

const wave7 = async (inst) => {
  const results = [];
  try {
    await checks(inst, results);
  } catch (e) {
    results.push({ status: 'fail', id: 'wave7-error', what: 'the Mission Control page checks ran to the end', measured: e instanceof Error ? e.stack : String(e), expected: 'no exception' });
  }
  return results;
};

const checks = async (inst, results) => {
  const check = (id, what, ok, measured, expected) => results.push(ok
    ? { status: 'pass', id, what }
    : { status: 'fail', id, what, measured, expected });

  const page = await inst.human('GET', '/mission-control');
  const shown = pageView(page.body);
  check('mission-control-answers-default', 'the default Mission Control page is the Needs you answer list, with no board beside it',
    page.status === 200 && shown.view === 'answers',
    `status ${page.status}; ${NEEDS_YOU} at ${shown.needsYou}, ${BOARD} at ${shown.board}, ${LEGACY_BOARD} at ${shown.legacyBoard}`,
    `200 with ${NEEDS_YOU} and no board`);

  const board = await inst.human('GET', '/mission-control?view=board');
  const listed = pageView(board.body);
  check('mission-control-github-board-view', 'the GitHub board is one tap away at ?view=board',
    board.status === 200 && listed.view === 'board',
    `status ${board.status}; ${BOARD} at ${listed.board}, ${NEEDS_YOU} at ${listed.needsYou}, ${LEGACY_BOARD} at ${listed.legacyBoard}`,
    `200 with ${BOARD} alone`);

  const legacy = await inst.human('GET', '/mission-control?view=legacy-board');
  const previous = pageView(legacy.body);
  check('mission-control-legacy-board-view', 'the previous owner board stays at ?view=legacy-board',
    legacy.status === 200 && previous.view === 'legacy-board',
    `status ${legacy.status}; ${LEGACY_BOARD} at ${previous.legacyBoard}, ${BOARD} at ${previous.board}, ${NEEDS_YOU} at ${previous.needsYou}`,
    `200 with ${LEGACY_BOARD} alone`);

  const snapshot = await inst.human('GET', '/api/mission-control');
  check('mission-control-needs-you-snapshot', 'the snapshot route the Needs you section reads serves items to a signed-in human',
    snapshot.status === 200 && Array.isArray(snapshot.json?.items) && Array.isArray(snapshot.json?.workspaces),
    `status ${snapshot.status}; body ${String(snapshot.body).slice(0, 200)}`,
    '200 with items[] and workspaces[]');
};

module.exports = { wave7, pageView };
