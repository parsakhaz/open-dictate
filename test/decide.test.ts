// Decision sheets and approval cards (L1): the agents' arguments checked, a spoken sentence matched onto the
// questions, and the card's answers as they go back.
import { describe, expect, it } from 'vitest';
import { ToolInputError } from '../src/core/agenttools';
import { answeredCount, answersOut, applyVoice, complete, newDecide, pick, setOther } from '../src/core/decidecard';
import { isApproval, isFiller, matchAnswers } from '../src/core/decidematch';
import { approve, parseApprove } from '../src/core/tools/approve';
import { cleanPreview, decide, parseDecide } from '../src/core/tools/decide';

const opts = (...labels: string[]) => labels.map((label) => ({ label }));
const three = () =>
  parseDecide({
    title: 'Three calls before I ship the retry fix',
    questions: [
      { id: 'env', header: 'Target', question: 'Where should the fix go first?', options: opts('Staging', 'Production') },
      { header: 'Policy', question: 'How should failed charges retry?', options: opts('Backoff ×3', 'Once + email', "Don't retry") },
      { header: 'Notify', question: 'Who gets an apology email?', options: opts('Charged twice', 'Charge failed', 'Nobody'), multi: true },
    ],
  });

describe('decide arguments', () => {
  it('is turned on, as is approve', () => {
    expect(decide.enabled).toBe(true);
    expect(approve.enabled).toBe(true);
  });

  it('cleans every field, gives questions ids, and defaults to 300 s, at most 600', () => {
    const a = three();
    expect(a.questions.map((q) => q.id)).toEqual(['env', 'q2', 'q3']);
    expect(a.questions[2]).toMatchObject({ multi: true, other: true });
    expect(a.timeoutS).toBe(300);
    expect(a.previews).toBe(false);
    expect(parseDecide({ title: 't', questions: [{ header: 'h', question: 'q', options: opts('a', 'b') }], timeout_s: 9999 }).timeoutS).toBe(600);
    const dirty = parseDecide({ title: '<b>Ship</b>\u001b[31m it', questions: [{ header: 'A very long header', question: 'q', options: [{ label: 'x', description: 'd'.repeat(200) }, { label: 'y' }], other: false }] });
    expect(dirty.title).toBe('Ship it');
    expect(dirty.questions[0].header.length).toBeLessThanOrEqual(12);
    expect(dirty.questions[0].options[0].description.length).toBe(80);
    expect(dirty.questions[0].other).toBe(false);
    expect(dirty.truncated).toBe(true);
  });

  it('refuses no title, no questions, more than four, and fewer than two different options', () => {
    const q = { header: 'h', question: 'q', options: opts('a', 'b') };
    expect(() => parseDecide({ questions: [q] })).toThrow(ToolInputError);
    expect(() => parseDecide({ title: 't', questions: [] })).toThrow(/one to four/);
    expect(() => parseDecide({ title: 't', questions: [q, q, q, q, q] })).toThrow(/at most four/);
    expect(() => parseDecide({ title: 't', questions: [{ ...q, options: opts('Same', 'same') }] })).toThrow(/two to four/);
    expect(() => parseDecide({ title: 't', questions: [{ ...q, options: opts('a', 'b', 'c', 'd', 'e') }] })).toThrow(/more than four/);
  });

  it('refuses two questions with the same id, and gives a missing id a default no question took (#27)', () => {
    const q = { header: 'h', question: 'q', options: opts('a', 'b') };
    expect(() => parseDecide({ title: 't', questions: [{ ...q, id: 'same' }, { ...q, id: 'same' }] })).toThrow(/questions 1 and 2 share the id "same"/);
    expect(() => parseDecide({ title: 't', questions: [{ ...q, id: ' same ' }, { ...q, id: 'same' }] })).toThrow(ToolInputError);
    expect(parseDecide({ title: 't', questions: [q, { ...q, id: 'q1' }] }).questions.map((x) => x.id)).toEqual(['q1_', 'q1']);
  });

  it('keeps a preview as text with its lines and indentation, without escape codes, cut at 1,200 characters', () => {
    expect(cleanPreview({ kind: 'code', content: '\n- a = 1;\n+ a = {\n\tb: 2,\u001b[0m\n};\n\n' })).toEqual({ kind: 'code', content: '- a = 1;\n+ a = {\n  b: 2,\n};' });
    expect(cleanPreview({ kind: 'html', content: '<b>x</b>' })).toEqual({ kind: 'text', content: '<b>x</b>' });
    expect(cleanPreview({ kind: 'text', content: 'x'.repeat(2000) })?.content.length).toBe(1200);
    expect(cleanPreview({ kind: 'code' })).toBeNull();
    const a = parseDecide({ title: 't', questions: [{ header: 'h', question: 'q', options: [{ label: 'a', preview: { kind: 'code', content: 'x' } }, { label: 'b' }] }] });
    expect(a.previews).toBe(true);
  });
});

describe('approve arguments', () => {
  it('keeps six lines of plan, the risk, an https link, and waits 600 s by default', () => {
    const a = parseApprove({ title: 'Approve the plan', summary: ['one', '', 'two', 'three', 'four', 'five', 'six', 'seven'], risk: 'high', link: 'https://example.com/plan' });
    expect(a.summary).toEqual(['one', 'two', 'three', 'four', 'five', 'six']);
    expect(a).toMatchObject({ risk: 'high', link: { host: 'example.com' }, timeoutS: 600, truncated: true });
    expect(parseApprove({ title: 'x', risk: 'extreme' }).risk).toBeNull();
    expect(() => parseApprove({ title: 'x', link: 'http://example.com' })).toThrow(/https/);
    expect(() => parseApprove({ summary: ['x'] })).toThrow(/title/);
  });
});

describe('matching one sentence onto the questions', () => {
  const qs = three().questions;
  const none = [false, false, false];

  it('fills two questions from "staging, and once then email", leaving the third open', () => {
    expect(matchAnswers('Staging, and once, then email.', qs, none)).toEqual({ fills: [{ q: 0, picked: ['Staging'] }, { q: 1, picked: ['Once + email'] }] });
  });

  it('takes ordinals and numbers for the next unanswered question, in the order said', () => {
    expect(matchAnswers('the second one, then 3', qs, none).fills).toEqual([{ q: 0, picked: ['Production'] }, { q: 1, picked: ["Don't retry"] }]);
    expect(matchAnswers('option two', qs, [true, false, false]).fills).toEqual([{ q: 1, picked: ['Once + email'] }]);
    // "first" on its own is just a word ("staging first"), not the first option.
    expect(matchAnswers('staging first', qs, none).fills).toEqual([{ q: 0, picked: ['Staging'] }]);
  });

  it('collects several labels for a pick-any question, and number words in labels', () => {
    expect(matchAnswers('email the ones charged twice and the charge failed ones', qs, none).fills).toEqual([{ q: 2, picked: ['Charged twice', 'Charge failed'] }]);
    expect(matchAnswers('backoff three times', qs, none).fills).toEqual([{ q: 1, picked: ['Backoff ×3'] }]);
  });

  it('tells options apart by their numbers when the rest of the label is the same', () => {
    const ask = (...labels: string[]) => parseDecide({ title: 't', questions: [{ header: 'Q', question: 'Which?', options: opts(...labels) }] }).questions;
    for (const [said, labels, picked] of [
      ['Node 22', ['Node 20', 'Node 22'], 'Node 22'],
      ['Keep them for 90 days', ['Keep 30 days', 'Keep 90 days'], 'Keep 90 days'],
      ['Python 3.12, please', ['Python 3.11', 'Python 3.12'], 'Python 3.12'],
      ['phase three', ['Phase 1', 'Phase 2', 'Phase 3'], 'Phase 3'],
      ['the second one', ['Node 20', 'Node 22'], 'Node 22'],
      ['22', ['Node 20', 'Node 22'], 'Node 22'],
      ['3 days', ['Keep 1 day', 'Keep 3 days', 'Keep 7 days'], 'Keep 3 days'],
      ['option 3', ['Keep 1 day', 'Keep 3 days', 'Keep 7 days'], 'Keep 7 days'],
      ['the second one', ['Keep 1 day', 'Keep 3 days'], 'Keep 3 days'],
      ['3.12', ['Python 3.10', 'Python 3.12', 'Python 3.13'], 'Python 3.12'],
    ] as const) expect(matchAnswers(said, ask(...labels), [false]).fills, said).toEqual([{ q: 0, picked: [picked] }]);
    // Neither, both, or a number no label has: nothing is guessed, and the agent gets the words.
    for (const said of ['Node', 'Node 22 rather than 20', 'Go to node 22 from 20', 'Upgrade node 20 to 22', 'Node 2']) expect(matchAnswers(said, ask('Node 20', 'Node 22'), [false]), said).toEqual({ fills: [], other: { q: 0, text: said } });
    expect(matchAnswers('3 days', ask('Keep 1 day', 'Keep 5 days', 'Keep 7 days'), [false]).fills).toEqual([]);
  });

  it('maps yes and no onto options that start with them', () => {
    const yn = parseDecide({ title: 't', questions: [{ header: 'Run', question: 'Run it?', options: opts('Yes, now', 'No') }, { header: 'Tell', question: 'Tell them?', options: opts('Yes', 'No') }] }).questions;
    expect(matchAnswers('yeah, and no', yn, [false, false]).fills).toEqual([{ q: 0, picked: ['Yes, now'] }, { q: 1, picked: ['No'] }]);
  });

  it('gives words that match nothing to the first open question that takes other', () => {
    expect(matchAnswers('ask legal first', qs, [true, false, false])).toEqual({ fills: [], other: { q: 1, text: 'ask legal first' } });
    const closed = qs.map((q) => ({ ...q, other: false }));
    expect(matchAnswers('ask legal first', closed, none)).toEqual({ fills: [] });
  });
});

describe('a spoken no is never the option it names', () => {
  const one = (...labels: string[]) => parseDecide({ title: 't', questions: [{ header: 'Q', question: 'Which?', options: opts(...labels) }] }).questions;
  const closed = (qs: ReturnType<typeof one>) => qs.map((q) => ({ ...q, other: false }));
  const target = one('Staging', 'Production');
  const data = one('Delete', 'Keep');

  it('picks nothing: the words answer that question, or the card stays open when it takes none', () => {
    for (const t of ['Not production', 'Not production.', "Don't use production", 'Don’t use production', 'Dont use production', 'Never production', 'Anything but production', 'Production, no wait, staging', 'Not the second one']) {
      expect(matchAnswers(t, target, [false]), t).toEqual({ fills: [], other: { q: 0, text: t } });
      expect(matchAnswers(t, closed(target), [false]), t).toEqual({ fills: [] });
    }
    for (const t of ["Don't delete them", 'Don’t delete them.', 'Do not delete them', "No, don't delete them"]) {
      expect(matchAnswers(t, data, [false]), t).toEqual({ fills: [], other: { q: 0, text: t } });
      expect(matchAnswers(t, closed(data), [false]), t).toEqual({ fills: [] });
    }
  });

  it('still picks an option that is simply named', () => {
    for (const t of ['production', 'Production.', 'Um, production', 'production please', 'Use production instead']) expect(matchAnswers(t, target, [false]).fills, t).toEqual([{ q: 0, picked: ['Production'] }]);
    expect(matchAnswers('Delete them', data, [false]).fills).toEqual([{ q: 0, picked: ['Delete'] }]);
  });

  it('still picks an option that is itself a no', () => {
    const qs = three().questions;
    expect(matchAnswers("staging, and don't retry", qs, [false, false, false]).fills).toEqual([{ q: 0, picked: ['Staging'] }, { q: 1, picked: ["Don't retry"] }]);
    expect(matchAnswers("No, don't delete it", one('Yes, delete', 'No, keep it'), [false]).fills).toEqual([{ q: 0, picked: ['No, keep it'] }]);
    expect(matchAnswers("No, don't keep it", one('Yes, delete', 'No, keep it'), [false]).fills).toEqual([]);
  });

  it('hears a "not" between the words of a label', () => {
    expect(matchAnswers('Merge, but not now', one('Merge now', 'Later'), [false]).fills).toEqual([]);
  });

  it('hears a no that has no "not" in it', () => {
    for (const t of ['Skip production', 'Avoid production.', 'Forget about production', 'Hold off on production.', 'Stay away from production', 'Skip the second one', 'Production, hold on', 'Production, scratch that']) expect(matchAnswers(t, target, [false]), t).toEqual({ fills: [], other: { q: 0, text: t } });
    // The same words about something else leave the answer alone.
    expect(matchAnswers('Yes, skip the tests', one('Yes', 'No'), [false]).fills).toEqual([{ q: 0, picked: ['Yes'] }]);
    expect(matchAnswers('No, skip it', one('Yes', 'No'), [false]).fills).toEqual([{ q: 0, picked: ['No'] }]);
    expect(matchAnswers('Hold off, keep them', data, [false]).fills).toEqual([{ q: 0, picked: ['Keep'] }]);
  });

  it('hears an answer taken back or turned down without a "no" or a "not"', () => {
    const picks = (t: string, qs: ReturnType<typeof one>) => matchAnswers(t, qs, [false]).fills.flatMap((f) => f.picked);
    for (const t of ['Delete, nevermind', 'Delete, forget it.', 'Delete, cancel that', 'Delete, stop', 'Delete, hold off', 'Delete nothing', 'Delete none of them', 'Stop the delete', 'Nothing to delete']) {
      expect(matchAnswers(t, data, [false]), t).toEqual({ fills: [], other: { q: 0, text: t } });
      expect(matchAnswers(t, closed(data), [false]), t).toEqual({ fills: [] });
    }
    for (const t of ['Anything other than production', 'Rather than production', 'Skip deploying to production', 'Hold off on deploying to production', 'Production, I take that back', 'Production, on second thought, leave it', 'Leave production alone', 'Skip the whole production thing', 'Production, just kidding', 'Stop deploying to production', 'Production, I changed my mind', 'Production is off the table']) expect(picks(t, target), t).toEqual([]);
    for (const t of ['Yeah, stop', 'Yeah, cancel that', "Yeah, let's hold off"]) expect(picks(t, one('Yes', 'No')), t).toEqual([]);
    // The same words about something else, before the answer, or beside an answer that agrees with them.
    for (const t of ['Yes, nothing wrong with that', 'Yes, stop the old server first', 'Yes, but hold off on the email']) expect(picks(t, one('Yes', 'No')), t).toEqual(['Yes']);
    for (const t of ['No, stop', 'No, forget it', 'Nope, nothing']) expect(picks(t, one('Yes', 'No')), t).toEqual(['No']);
    for (const t of ['Production, nothing else', 'On second thought, production']) expect(picks(t, target), t).toEqual(['Production']);
    expect(picks('Stop, cancel', one('Go ahead', 'Cancel'))).toEqual(['Cancel']);
    const two = [...one('Go ahead', 'Cancel'), ...target];
    expect(matchAnswers('Cancel, production', two, [false, false]).fills).toEqual([{ q: 0, picked: ['Cancel'] }, { q: 1, picked: ['Production'] }]);
  });

  it('leaves a yes alone when those words are about something else, or are what was asked', () => {
    const picks = (t: string, qs: ReturnType<typeof one>) => matchAnswers(t, qs, [false]).fills.flatMap((f) => f.picked);
    for (const t of ['Run it against staging', 'Staging, and stop there', 'Staging, the hotfix is out already']) expect(picks(t, target), t).toEqual(['Staging']);
    for (const t of ['Delete, nothing is using it', 'Delete, nothing important in there']) expect(picks(t, data), t).toEqual(['Delete']);
    for (const t of ['Yes, none of those matter', 'Yes, then stop', 'Yes, stop that server', 'Yes, cancel that order']) expect(picks(t, one('Yes', 'No')), t).toEqual(['Yes']);
    const asked = (question: string, ...labels: string[]) => parseDecide({ title: 't', questions: [{ header: 'Q', question, options: opts(...labels) }] }).questions;
    expect(picks('Yes, stop it', asked('Should the server be stopped?', 'Yes', 'No'))).toEqual(['Yes']);
    expect(picks('Stop the old server', asked('Which server should I stop?', 'Old server', 'New server'))).toEqual(['Old server']);
    expect(picks('Stop the old server', asked('Which server should I update?', 'Old server', 'New server'))).toEqual([]);
  });

  it('takes a leading no as agreeing with an option that is itself the refusal', () => {
    const picks = (t: string, ...labels: string[]) => matchAnswers(t, one(...labels), [false]).fills.flatMap((f) => f.picked);
    for (const t of ['No, keep them', 'Nope, keep them.', 'Nah, just keep them', 'No thanks, keep them', 'Nevermind, keep them']) expect(picks(t, 'Delete', 'Keep'), t).toEqual(['Keep']);
    expect(picks('No, leave it', 'Fix it', 'Leave it')).toEqual(['Leave it']);
    expect(picks('No, wait', 'Merge now', 'Wait')).toEqual(['Wait']);
    for (const label of ['Cancel', 'Reject', 'Stop', 'Skip', 'Decline']) expect(picks(`No, ${label.toLowerCase()} it`, 'Go ahead', label), label).toEqual([label]);
    // Any other option may be a misheard "no production", and a second no still turns the refusal down.
    expect(picks('No, production', 'Staging', 'Production')).toEqual([]);
    expect(picks('No, delete them', 'Delete', 'Keep')).toEqual([]);
    expect(picks('No, cancel subscription', 'Cancel subscription', 'Pause')).toEqual([]);
    for (const t of ["No, don't keep them", 'No, keep nothing', 'No need to keep them', 'No one needs to keep them', 'No good reason to keep them', 'Keep them? No']) expect(picks(t, 'Delete', 'Keep'), t).toEqual([]);
  });

  it('picks nothing when one question hears two different answers', () => {
    for (const t of ['Yeah, no.', 'Yes. Actually, no.', 'Yeah no, leave it']) expect(matchAnswers(t, one('Yes', 'No'), [false]), t).toEqual({ fills: [], other: { q: 0, text: t } });
    expect(matchAnswers('Production, actually staging', target, [false]).fills).toEqual([]);
    expect(matchAnswers('Production, yes, production', target, [false]).fills).toEqual([{ q: 0, picked: ['Production'] }]);
  });

  it('takes "no problem", "no worries" and "why not" at the end as part of a yes', () => {
    for (const t of ['Production, no problem.', 'Production, no worries', 'Production, why not?']) expect(matchAnswers(t, target, [false]).fills, t).toEqual([{ q: 0, picked: ['Production'] }]);
    for (const t of ['Yes, no problem', 'Sure, why not']) expect(matchAnswers(t, one('Yes', 'No'), [false]).fills, t).toEqual([{ q: 0, picked: ['Yes'] }]);
    expect(matchAnswers('Not production, no worries', target, [false]).fills).toEqual([]);
  });

  it('never answers another question with those words', () => {
    const qs = three().questions.slice(0, 2);
    expect(matchAnswers('Not production', qs, [true, false])).toEqual({ fills: [] });
    expect(matchAnswers('Not production', qs, [false, false])).toEqual({ fills: [], other: { q: 0, text: 'Not production' } });
  });
});

describe('approval words', () => {
  it('approves only on words that do nothing but approve', () => {
    for (const t of ['Approve.', 'go ahead', 'Yes, looks good, thanks', 'OK', 'ship it please', 'LGTM']) expect(isApproval(t)).toBe(true);
    for (const t of ['Keep it to two retries and skip the email.', 'approve but skip the backfill', 'no', 'wait']) expect(isApproval(t)).toBe(false);
  });

  it('hears an approval said as people say it, and still hears the change after one', () => {
    for (const t of ['Looks good to me.', 'Sounds good to me', 'Looks good. Ship it.', 'Yes, go ahead and ship it', "Let's do it", 'Approve the plan', "Yeah, that's fine", 'Perfect', 'Yes, please go ahead', 'Lets do it', 'That is fine']) expect(isApproval(t), t).toBe(true);
    for (const t of ['Looks good to me, but skip the email', 'Go ahead and delete the backups too', 'Ship it to staging', 'Looks good and', 'Yes and', "That's fine for staging", 'Not perfect', "Don't ship it", 'Please', 'Please skip the email']) expect(isApproval(t), t).toBe(false);
  });

  it('takes a lone "um" or "so" for no yes, and still hears the yes after one', () => {
    for (const t of ['Um.', 'Um', 'Uh', 'So', 'So…', 'Um, so', 'OK, so', 'Yes, um']) expect(isApproval(t), t).toBe(false);
    for (const t of ['Yes', 'yes please', 'Um, yes', 'So, yes', 'okay', 'Right.', 'Um, go ahead', 'so, approve it']) expect(isApproval(t), t).toBe(true);
  });

  it('knows words that say nothing yet from a yes and from a change', () => {
    for (const t of ['Um.', 'Uh', 'So', 'Hmm.', 'Er, um', 'OK, so', 'Um, so then']) expect(isFiller(t), t).toBe(true);
    for (const t of ['Yes', 'Um, yes', 'No', 'Wait', 'Um, skip the email', 'So skip the email', '']) expect(isFiller(t), t).toBe(false);
  });
});

describe('the decision card', () => {
  it('picks one per question, toggles a pick-any one, and returns answers in order', () => {
    let d = newDecide(three().questions, false);
    d = pick(d, 0, 'Staging', 'click');
    d = pick(d, 0, 'Production', 'click');
    d = pick(d, 2, 'Nobody', 'click');
    d = pick(d, 2, 'Charged twice', 'click');
    d = pick(d, 2, 'Nobody', 'click');
    d = pick(d, 1, 'Not an option', 'click');
    expect(answeredCount(d)).toBe(2);
    expect(complete(d)).toBe(false);
    expect(answersOut(d)).toEqual([
      { id: 'env', header: 'Target', picked: ['Production'] },
      { id: 'q2', header: 'Policy', picked: [] },
      { id: 'q3', header: 'Notify', picked: ['Charged twice'] },
    ]);
    expect(answersOut(d, true).map((a) => a.id)).toEqual(['env', 'q3']);
  });

  it('fills by voice, flashes what it filled, keeps raw, and takes other words for a chosen question', () => {
    const d0 = newDecide(three().questions, false);
    const { data } = applyVoice(d0, 'staging, and once then email', 'uh staging and once then email', 1000);
    expect(data.answers.slice(0, 2)).toEqual([{ picked: ['Staging'], via: 'voice' }, { picked: ['Once + email'], via: 'voice' }]);
    expect(data.flash).toEqual({ qs: [0, 1], at: 1000 });
    expect(data.raw).toBe('uh staging and once then email');
    const other = applyVoice(data, 'only the enterprise ones', 'raw', 2000, 2).data;
    expect(answersOut(other)[2]).toEqual({ id: 'q3', header: 'Notify', picked: [], other: 'only the enterprise ones' });
    expect(complete(other)).toBe(true);
    expect(setOther(other, 0, '   ', 'click')).toBe(other);
  });
});
