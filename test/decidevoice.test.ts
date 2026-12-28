// The decide and approve cards answered by voice, through the real feature and hub: only the windows are stand-ins.
import { describe, expect, it, vi } from 'vitest';
import { AgentHub, type HubDeps, type HubSession } from '../src/core/agenthub';
import { HistoryStore } from '../src/core/history';

vi.mock('electron', () => ({ screen: {}, shell: {} }));
vi.mock('../src/main/windows', () => ({ PILL_STATUS_H: 0, SHEET_MARGIN: 0, placeSheet: vi.fn() }));

const { decide } = await import('../src/main/features/decide');

const session: HubSession = { id: 's', client: { name: 'codex-mcp-client', title: 'Codex' }, pane: null, cwd: '/home/me/shop' };
const settle = () => new Promise((r) => setTimeout(r, 0));

function setup() {
  const deps: HubDeps = {
    now: () => Date.now(),
    setTimer: () => ({}),
    clearTimer: () => undefined,
    changed: () => undefined,
    chime: () => undefined,
    log: () => undefined,
    status: () => ({}),
    pane: { tab: async () => null, lastMessage: async () => null, inFront: () => false, send: async () => ({ delivered: true }) },
    history: { enabled: () => false, store: () => new HistoryStore([]), record: () => undefined },
    vocab: { approved: () => [], pending: () => [], add: () => undefined },
  } as unknown as HubDeps;
  const hub = new AgentHub(deps);
  const host = {
    hub,
    log: () => undefined,
    agents: { render: () => undefined, coverTop: () => undefined },
    sheet: { onClosed: () => undefined, update: () => undefined, close: () => undefined },
    ipc: { handle: () => undefined },
    replyTarget: () => undefined,
    qa: () => undefined,
  };
  decide.setup(host as unknown as Parameters<typeof decide.setup>[0]);
  /** Raises a card and answers it with each sentence in turn; `open` says whether it still waits. */
  const raise = async (tool: 'decide' | 'approve', args: unknown) => {
    const result = hub.call(session, tool, args, new AbortController().signal);
    await settle();
    const id = hub.queue.view(Date.now()).top!.id;
    return { result, say: (words: string) => hub.reply(id, words, words), open: () => hub.waiting(id) };
  };
  return { hub, raise };
}

it('reserves each kind during tab lookup and saves only the admitted questions', async () => {
  const { hub } = setup();
  const ac = new AbortController();
  const plan = { title: 'Review the plan' };
  const choice = { title: 'Pick a day', questions: [{ header: 'Day', question: 'Which day?', options: [{ label: 'Monday' }, { label: 'Friday' }] }] };
  const pending = [
    hub.call(session, 'approve', plan, ac.signal),
    hub.call(session, 'approve', { title: 'Other plan' }, ac.signal),
    hub.call(session, 'decide', choice, ac.signal),
    hub.call(session, 'decide', { ...choice, title: 'Other day' }, ac.signal),
  ];
  await settle();
  const calls = hub.saved().calls;
  ac.abort();
  const results = await Promise.all(pending);
  expect(results[1]).toEqual({ answered: false, reason: 'busy' });
  expect(results[3]).toEqual({ answered: false, reason: 'busy' });
  expect(calls).toHaveLength(2);
  expect(calls).toEqual(expect.arrayContaining([
    expect.objectContaining({ tool: 'approve', args: plan }),
    expect.objectContaining({ tool: 'decide', args: choice }),
  ]));
});

describe('an approval card', () => {
  it('stays open on a lone "um" or "so" and asks again, then takes the yes', async () => {
    const card = await setup().raise('approve', { title: 'Approve the plan', summary: ['Ship it'] });
    for (const words of ['Um.', 'So', 'Uh', 'Hmm.']) {
      expect(await card.say(words), words).toEqual({ ok: true, message: 'Say “approve”, or what to change' });
      expect(card.open(), words).toBe(true);
    }
    await card.say('Um, yes');
    expect(await card.result).toMatchObject({ approved: true });
  });

  it('never asks for a spoken "approve" at high risk, where only a click approves', async () => {
    const card = await setup().raise('approve', { title: 'Drop the table', risk: 'high' });
    expect(await card.say('Um.')).toEqual({ ok: true, message: 'Click Approve, or say what to change' });
    expect(card.open()).toBe(true);
  });

  it('still approves on a plain yes and still sends a change', async () => {
    const yes = await setup().raise('approve', { title: 'Approve the plan' });
    await yes.say('Yes');
    expect(await yes.result).toMatchObject({ approved: true });
    const lgtm = await setup().raise('approve', { title: 'Approve the plan' });
    await lgtm.say('Looks good to me, ship it.');
    expect(await lgtm.result).toMatchObject({ approved: true });
    const change = await setup().raise('approve', { title: 'Approve the plan' });
    await change.say('Um, skip the email');
    expect(await change.result).toMatchObject({ approved: false, changes: 'Um, skip the email' });
  });
});

describe('a decision card', () => {
  const ask = (...labels: string[]) => ({ title: 'Before I ship', questions: [{ header: 'Q', question: 'Which?', options: labels.map((label) => ({ label })) }] });

  it('gives the agent the words of a spoken no, and picks nothing', async () => {
    for (const [words, labels] of [['Not production', ['Staging', 'Production']], ["Don't delete them", ['Delete', 'Keep']], ['Delete, nevermind', ['Delete', 'Keep']]] as const) {
      const card = await setup().raise('decide', ask(...labels));
      await card.say(words);
      expect(await card.result).toMatchObject({ answered: true, raw: words, answers: [{ picked: [], other: words }] });
    }
  });

  it('takes "No, keep them" for Keep', async () => {
    const card = await setup().raise('decide', ask('Delete', 'Keep'));
    await card.say('No, keep them');
    expect(await card.result).toMatchObject({ answered: true, answers: [{ picked: ['Keep'] }] });
  });

  it('still takes a plain "production"', async () => {
    const card = await setup().raise('decide', ask('Staging', 'Production'));
    await card.say('production');
    expect(await card.result).toMatchObject({ answered: true, answers: [{ picked: ['Production'] }] });
  });
});
