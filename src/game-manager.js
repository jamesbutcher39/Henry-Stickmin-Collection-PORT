/**
 * Static description of the six original games and the two runtime sessions.
 *
 * The hub SWF contains the four classic games and loads Fleeing the Complex
 * from HenryFtC.swf. Completing the Mission lives in HenryCtM.swf and loads
 * HenryCtM2.swf. All four SWFs together exceed Ruffle's wasm32 memory budget,
 * so the web port runs two sessions that share the same browser save store.
 */

export const GAME_CATALOG = [
  {
    id: 'btb',
    index: 0,
    title: 'Breaking the Bank',
    blurb: 'The first score: a bank, a vault and a plan that rarely survives contact.',
    accent: '#5aa7bd',
  },
  {
    id: 'etp',
    index: 1,
    title: 'Escaping the Prison',
    blurb: 'A botched heist, a prison cell and a bag of very questionable tools.',
    accent: '#d89552',
  },
  {
    id: 'std',
    index: 2,
    title: 'Stealing the Diamond',
    blurb: 'A museum job, one enormous diamond and very poor impulse control.',
    accent: '#7eae62',
  },
  {
    id: 'ita',
    index: 3,
    title: 'Infiltrating the Airship',
    blurb: 'Board the Toppat airship and decide where Henry’s loyalties really lie.',
    accent: '#cf625a',
  },
  {
    id: 'ftc',
    index: 4,
    title: 'Fleeing the Complex',
    blurb: 'Left behind at The Wall, Henry has to get out with a little help.',
    accent: '#9a87cf',
  },
  {
    id: 'ctm',
    index: 5,
    title: 'Completing the Mission',
    blurb: 'The final branching operation, where every route ends in a different mission.',
    accent: '#e2b04a',
  },
];

export const GAME_BY_ID = Object.fromEntries(GAME_CATALOG.map((game) => [game.id, game]));

export const SESSION_INFO = {
  hub: {
    id: 'hub',
    label: 'Collection hub · classic cases · FtC',
    shortLabel: 'Hub session',
    loadingTitle: 'The Henry Stickmin Collection',
    loadingDetail: 'Opening the original collection hub with the four classic cases and Fleeing the Complex.',
    kicker: 'Opening case file',
    swf: 'Henry.swf',
    base: 'hub-session/',
    assets: [
      'Henry.swf',
      'hub-session/HenryFtC.swf',
      'hub-session/HenryCtM.swf',
      'hub-session/HenryCtM2.swf',
    ],
    memoryTargetMB: 1810,
    loadingEstimateSeconds: 38,
    readyLabel: 'Collection ready',
  },
  ctm: {
    id: 'ctm',
    label: 'Completing the Mission · standalone session',
    shortLabel: 'CtM session',
    loadingTitle: 'Completing the Mission',
    loadingDetail: 'Opening the original Completing the Mission runtime and its second mission file.',
    kicker: 'Opening final case',
    swf: 'HenryCtM.swf',
    base: 'ctm-session/',
    assets: ['HenryCtM.swf', 'ctm-session/HenryCtM2.swf'],
    memoryTargetMB: 3300,
    loadingEstimateSeconds: 105,
    readyLabel: 'Completing the Mission ready',
  },
};

export function readRoute() {
  const params = new URLSearchParams(window.location.search);
  let session = params.get('session') === 'ctm' ? 'ctm' : 'hub';
  let play = params.get('play');
  if (play && !GAME_BY_ID[play]) play = null;
  let skip = params.get('skip') === '1';
  let menu = params.get('menu') === '1';

  // The two sessions have different playable rosters; normalize deep links.
  if (session === 'ctm' && play && play !== 'ctm') {
    session = 'hub';
  } else if (session === 'hub' && play === 'ctm') {
    session = 'ctm';
  }
  if (session === 'ctm') menu = false;

  return { session, play, skip, menu };
}

export function buildSessionUrl({ session, play = null, skip = false, menu = false } = {}) {
  const url = new URL(window.location.href);
  url.hash = '';
  const params = new URLSearchParams();
  params.set('session', session === 'ctm' ? 'ctm' : 'hub');
  if (play && GAME_BY_ID[play]) params.set('play', play);
  if (skip) params.set('skip', '1');
  if (menu) params.set('menu', '1');
  url.search = params.toString();
  return url.toString();
}

export function sessionForGame(gameId) {
  return gameId === 'ctm' ? 'ctm' : 'hub';
}
