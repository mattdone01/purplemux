import { describe, expect, it } from 'vitest';
import { sessionEndStep } from '@/lib/session-end';

const tabs = [
  { id: 'tab-c', sessionName: 'pt-c', order: 2 },
  { id: 'tab-a', sessionName: 'pt-a', order: 0 },
  { id: 'tab-web', sessionName: 'pt-web', order: 1 },
];

describe('sessionEndStep', () => {
  it.each([
    ['the shown tab: the pane moves to the next one', 'tab-a', 'pt-a', { closeTabId: 'tab-a', showTabId: 'tab-web' }],
    ['a shown tab with one on each side: the next one', 'tab-web', 'pt-web', { closeTabId: 'tab-web', showTabId: 'tab-c' }],
    ['the shown last tab: the pane moves to the one before', 'tab-c', 'pt-c', { closeTabId: 'tab-c', showTabId: 'tab-web' }],
    ['a terminal behind a browser tab: the browser tab stays', 'tab-web', 'pt-a', { closeTabId: 'tab-a', showTabId: null }],
    ['a terminal while no tab shows', null, 'pt-a', { closeTabId: 'tab-a', showTabId: null }],
    ['a session of no tab (it is closed already)', 'tab-web', 'pt-gone', null],
  ])('%s', (_name, active, session, step) => {
    expect(sessionEndStep(tabs, active, session)).toEqual(step);
  });

  it('an only tab closes, and there is no other to show', () => {
    expect(sessionEndStep([tabs[0]], 'tab-c', 'pt-c')).toEqual({ closeTabId: 'tab-c', showTabId: null });
  });
});
