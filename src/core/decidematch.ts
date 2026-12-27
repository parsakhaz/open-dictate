// One spoken sentence onto a decision card's questions, deterministically: option labels, ordinals ("the second
// one"), option numbers and yes/no, in question order. Nothing is guessed: words that match no option go to the open
// question's "other" only when nothing matched at all, and the agent always gets the raw words too. Pure.
import type { DecideQuestion } from './tools/decide';

export interface Match {
  /** The questions filled, in question order, with what was picked. */
  fills: { q: number; picked: string[] }[];
  /** No option matched: the words answer this question's "other". */
  other?: { q: number; text: string };
}

const NUMBER_WORDS: Record<string, string> = { one: '1', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10' };
const ORDINALS: Record<string, number> = { first: 1, second: 2, third: 3, fourth: 4, '1st': 1, '2nd': 2, '3rd': 3, '4th': 4 };
/** Words that never decide a label match on their own ("Once + email" is said "once, then email"). */
const FILLER = new Set(['and', 'the', 'a', 'an', 'of', 'to', 'then', 'or', 'with', 'for', 'it', 'on', 'in']);
const PICKERS = new Set(['option', 'number', 'choice', 'pick']);
const YES = new Set(['yes', 'yeah', 'yep', 'yup', 'sure']);
const NO = new Set(['no', 'nope', 'nah']);
/** How many other words may sit between a label's words ("once, then email"). */
const GAP = 2;
/** Words that say no to what they stand with ("not production"). "Don't" splits into "don", "t"; a transcript may also lose its apostrophe. */
const NOT = new Set(['no', 'nope', 'nah', 'not', 'never', 'nevermind', 'without', 'neither', 'nor', 'cannot', 'dont', 'cant', 'wont']);

const saysNo = (w: string[]) => w.some((x, i) => NOT.has(x) || (x === 't' && i > 0) || (x === 'but' && ['anything', 'anywhere', 'everything', 'all'].includes(w[i - 1])));
const takesBack = (w: string[]) => w.some((x, i) => x === 'wait' || x === 'except' || (x === 'instead' && w[i + 1] === 'of') || (x === 'on' && ['hold', 'hang'].includes(w[i - 1])) || (x === 'that' && w[i - 1] === 'scratch'));
/** Turns down what comes right after it ("skip production", "hold off on production"). Elsewhere it may be about something else ("yes, skip the tests"). */
const REFUSES = /(^| )(skip|avoid|forget|forget about|hold off on|(stay|keep) away from|stay off|steer clear of|rule out|pass on|other than|rather than|besides|apart from|nothing to|ditch|skip on|(m|am|advise|vote) against|(refuse|hate) to)( \p{L}+ing (to|on|in))?( the( whole)?)?$/u;
/** The same, but these also stand alone before an answer that agrees with them ("stop, cancel"). */
const STOPS = /(?:^| )(stop|cancel|reject|drop|undo|hold)(?: off)?(?: \p{L}+ing (?:to|on|in))?(?: the)?$/u;
/** Said after an answer, these take it back ("delete, forget it"). About something else they don't ("yes, stop the old server"). */
const STOPPED = /(?:^| )(?:(forget|cancel)(?: about)? (?:it(?= |$)|that(?= (?:one|now|please)$|$))|(?<!(?:and|then) )(stop)(?: (?:it|that|now|please))*$|(hold) off(?! on (?!(?:it|that|this)(?: |$)))(?: |$))/;
const RETRACTED = /(^| )(take (it|that) back(?! to )|second thoughts?|changed my mind|just kidding|wrong one|meant something else)( |$)|^(is|s) (out|off the table)$/;
/** "Delete nothing", but not "delete, nothing is using it". */
const NOTHING = /^(absolutely )?(nothing|none)( of (it|that|them|these|those))?( (at all|for now|now|yet|please|thanks))?$/;

/** An option that is itself the refusal ("Keep them", "Wait for review", "Cancel"), by its words. */
const isRefusal = (w: string[]) => ['keep', 'leave', 'wait'].includes(w[0]) || /^(cancel|reject|stop|skip|decline)$/.test(w.filter((x) => !FILLER.has(x)).join(' '));

/** Without the no that leads into a refusal ("no, keep them"). "No need to keep them" says no to it. */
function withoutLead(w: string[]): string[] {
  const n = w.findIndex((x) => !NO.has(x) && x !== 'nevermind');
  if (n < 0) return [];
  return ['need', 'reason', 'point', 'use', 'way', 'longer', 'more', 'one', 'time', 'sense', 'chance', 'plans', 'good', 'real', 'room'].includes(w[n]) ? w : w.slice(n);
}

/**
 * The words before and after an answer say no to it, or take it back. "No, don't" agrees with an answer that is itself
 * a no. `question`: "stop the old one" answers "Which should I stop?". The answers' own words are '' in `before` and
 * `after`; `heard` is `before` with them.
 */
export function turnsRound(before: string[], answer: string[], after: string[], question: string, heard = before): boolean {
  const refusal = isRefusal(answer);
  const around = [...(refusal ? withoutLead(before) : before), ...after];
  const then = after.join(' ').trim();
  const asked = words(question);
  const stops = (m: RegExpExecArray | null) => !!m && !asked.some((w) => w.startsWith(m[1] ?? m[2] ?? m[3]));
  if (takesBack(around) || REFUSES.test(heard.join(' ')) || RETRACTED.test(then)) return true;
  if (/(^| )leave( the)?$/.test(before.join(' ')) && /^(alone|out)( |$)/.test(then)) return true;
  if (saysNo(answer)) return false;
  return saysNo(around) || NOTHING.test(then) || (!refusal && (stops(STOPS.exec(before.join(' '))) || stops(STOPPED.exec(then))));
}

/** The words that answer: a "no problem" or "why not" at the end belongs to a yes, so its "no" isn't one. */
export function answerWords(w: string[]): string[] {
  return /(^| )(no problem|no worries|why not)$/.test(w.slice(-2).join(' ')) ? w.slice(0, -2) : w;
}

/** Lower case words: "&" and "+" read as "and", everything else that isn't a letter or digit splits. */
export function words(s: string): string[] {
  return s
    .toLowerCase()
    .replace(/[&+]/g, ' and ')
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
}

/** A word for comparing labels: number words as digits, a plural's "s" dropped. */
const norm = (w: string) => NUMBER_WORDS[w] ?? (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
const isNum = (w: string) => /^\d+$/.test(w);

/** The words a label needs heard: its letters-words without filler, else whatever it has. */
function needed(label: string): string[] {
  const all = words(label).map(norm);
  const lettered = all.filter((w) => !isNum(w));
  const meaningful = lettered.filter((w) => !FILLER.has(w));
  return meaningful.length ? meaningful : lettered.length ? lettered : all;
}

/** For each option, whether another one needs the same words: "Node 20" and "Node 22" are both just "node". */
function alike(q: DecideQuestion): boolean[] {
  const short = q.options.map((o) => needed(o.label).join(' '));
  return short.map((s) => short.filter((x) => x === s).length > 1);
}

interface Mention {
  start: number;
  end: number;
  /** The places of the answer's own words; words in its gaps are not among them. */
  own?: number[];
  /** A label heard: every (question, option) it names. */
  options?: { q: number; o: number }[];
  /** An option number or ordinal heard, 1-based. */
  index?: number;
  /** The index is a number on its own ("3"), not "option 3". */
  bare?: boolean;
}

/** Where `need` is heard in `said`, in order with at most GAP words between and no other number, from the earliest start. */
function find(said: string[], need: string[]): { start: number; end: number; own: number[] }[] {
  const out: { start: number; end: number; own: number[] }[] = [];
  for (let i = 0; i < said.length; i++) {
    if (said[i] !== need[0]) continue;
    let at = i;
    const own = [i];
    let ok = true;
    for (const w of need.slice(1)) {
      let j = at + 1;
      while (j < said.length && j - at - 1 <= GAP && said[j] !== w && !isNum(said[j])) j++;
      if (j >= said.length || said[j] !== w) {
        ok = false;
        break;
      }
      at = j;
      own.push(j);
    }
    if (ok) out.push({ start: i, end: at, own });
  }
  return out;
}

/** What the sentence names, and whether its other words turn that round. */
function mentions(text: string, questions: DecideQuestion[]): { found: Mention[]; turned: boolean } {
  const raw = answerWords(words(text));
  const said = raw.map(norm);
  const found: Mention[] = [];
  // Labels first, longest first, so "charge failed" wins over "failed".
  const labels = new Map<string, { need: string[]; options: { q: number; o: number }[] }>();
  /** The numbers in labels that are otherwise alike, and the options each one is in. */
  const numbers = new Map<string, { q: number; o: number }[]>();
  questions.forEach((q, qi) => {
    const same = alike(q);
    q.options.forEach((o, oi) => {
      // Options that are alike need every word heard, or the number that tells them apart (below).
      const all = words(o.label).map(norm);
      const need = same[oi] ? all : needed(o.label);
      if (same[oi]) for (const n of new Set(all.filter(isNum))) numbers.set(n, [...(numbers.get(n) ?? []), { q: qi, o: oi }]);
      if (!need.length) return;
      const k = need.join(' ');
      const e = labels.get(k) ?? { need, options: [] };
      e.options.push({ q: qi, o: oi });
      labels.set(k, e);
    });
  });
  const taken = new Array(said.length).fill(false);
  const free = (s: number, e: number) => taken.slice(s, e + 1).every((t) => !t);
  const take = (s: number, e: number) => taken.fill(true, s, e + 1);
  for (const l of [...labels.values()].sort((a, b) => b.need.length - a.need.length)) {
    for (const at of find(said, l.need)) {
      if (!free(at.start, at.end)) continue;
      take(at.start, at.end);
      found.push({ ...at, options: l.options });
    }
  }
  // Yes and no, for options that start with them.
  for (let i = 0; i < said.length; i++) {
    if (taken[i]) continue;
    const set = YES.has(said[i]) ? 'yes' : NO.has(said[i]) ? 'no' : null;
    if (!set) continue;
    const options: { q: number; o: number }[] = [];
    questions.forEach((q, qi) => {
      q.options.forEach((o, oi) => {
        if (words(o.label)[0] === set) options.push({ q: qi, o: oi });
      });
    });
    if (options.length) {
      take(i, i);
      found.push({ start: i, end: i, own: [i], options });
    }
  }
  // Ordinals ("the second", "second one") and numbers (a digit, or "option two").
  for (let i = 0; i < raw.length; i++) {
    if (taken[i]) continue;
    const w = raw[i];
    const next = raw[i + 1];
    if (ORDINALS[w] && (raw[i - 1] === 'the' || next === 'one' || (next !== undefined && PICKERS.has(next)))) {
      const end = next === 'one' || (next !== undefined && PICKERS.has(next)) ? i + 1 : i;
      if (!free(i, end)) continue;
      take(i, end);
      found.push({ start: i, end, index: ORDINALS[w] });
    } else if (isNum(w)) {
      // After "option" it counts the options. On its own it is a label's number ("22", "3 days") where one has it.
      const bare = !PICKERS.has(raw[i - 1]);
      const named = bare ? numbers.get(w) : undefined;
      if (named) {
        // The 3 of "Python 3.11" and "Python 3.12" tells nothing apart.
        const options = named.filter((c) => named.filter((d) => d.q === c.q).length === 1);
        if (options.length) found.push({ start: i, end: i, options });
      } else if (Number(w) >= 1 && Number(w) <= 4) {
        take(i, i);
        found.push({ start: i, end: i, index: Number(w), bare });
      }
    } else if (PICKERS.has(w) && next && NUMBER_WORDS[next] && !taken[i + 1]) {
      take(i, i + 1);
      found.push({ start: i, end: i + 1, index: Number(NUMBER_WORDS[next]) });
    }
  }
  found.sort((a, b) => a.start - b.start);
  const own = new Set(found.flatMap((m) => m.own ?? []));
  const around = raw.map((w, i) => (own.has(i) ? '' : w));
  const asked = questions.map((q) => q.question).join(' ');
  // A "not" in a label's gap counts too: "merge, but not now" is not "Merge now".
  const turned = found.some((m) => turnsRound(around.slice(0, m.start), (m.own ?? []).map((i) => raw[i]), around.slice(m.start), asked, raw.slice(0, m.start)) || saysNo(around.slice(m.start, m.end + 1)));
  return { found, turned };
}

/**
 * Fills what it can, in the order it was said. A label goes to the first question it names that this sentence hasn't
 * answered yet (several labels may go to a pick-any question); an ordinal or number to the next question still
 * unanswered. `answered`: which questions already have an answer (from a click).
 */
export function matchAnswers(text: string, questions: DecideQuestion[], answered: boolean[]): Match {
  const touched = new Map<number, string[]>();
  const { found, turned } = mentions(text, questions);
  // It picks nothing. The words may still answer the question they were about, never another one.
  const wordsOnly = (): Match => {
    const about = found.flatMap((m) => (m.options ? m.options.map((c) => c.q) : [answered.indexOf(false)]));
    const q = about.find((i) => questions[i]?.other && !answered[i]);
    return q === undefined ? { fills: [] } : { fills: [], other: { q, text: text.trim() } };
  };
  if (turned) return wordsOnly();
  for (const m of found) {
    if (m.options) {
      const fresh = m.options.find((c) => !touched.has(c.q));
      const multi = m.options.find((c) => questions[c.q].multi && touched.has(c.q));
      const c = fresh ?? multi;
      if (!c) {
        // A second, different answer to the same question ("yeah, no"): which one counts is not ours to guess.
        if (!m.options.some((x) => touched.get(x.q)?.includes(questions[x.q].options[x.o].label))) return wordsOnly();
        continue;
      }
      const label = questions[c.q].options[c.o].label;
      const was = touched.get(c.q) ?? [];
      touched.set(c.q, questions[c.q].multi ? [...new Set([...was, label])] : [label]);
    } else if (m.index) {
      const k = m.index;
      const q = questions.findIndex((x, i) => !touched.has(i) && !answered[i] && x.options.length >= k);
      // "3 days" is not the third of "Keep 1 day", "Keep 5 days" and "Keep 7 days".
      if (q >= 0 && !(m.bare && alike(questions[q]).includes(true))) touched.set(q, [questions[q].options[k - 1].label]);
    }
  }
  const fills = [...touched.entries()].sort((a, b) => a[0] - b[0]).map(([q, picked]) => ({ q, picked }));
  if (fills.length) return { fills };
  const words_ = text.trim();
  const q = questions.findIndex((x, i) => x.other && !answered[i]);
  return words_ && q >= 0 ? { fills: [], other: { q, text: words_ } } : { fills: [] };
}

const LEAD = new Set(['ok', 'okay', 'yes', 'yeah', 'yep', 'sure', 'alright', 'right', 'so', 'um', 'uh', 'great', 'cool', 'fine', 'perfect']);
/** Words that say nothing yet: alone they are no yes, and a sentence that ends on one isn't finished ("OK, so…"). */
const PAUSE = new Set(['so', 'um', 'uh', 'er', 'erm', 'hm', 'hmm']);
const TRAIL = new Set(['please', 'thanks', 'thank', 'you', 'now', 'then']);
/** What approves by itself. */
const APPROVES = "(?:i )?approved?(?: (?:it|that|this|the plan))?|go ahead|go for it|(?:looks?|sounds) (?:good|great)(?: to me)?|lgtm|(?:let s |lets )?(?:ship|do) (?:it|that)|that works(?: for me)?|(?:that s|thats|that is) (?:fine|good|great|perfect)|all good";
const BETWEEN = `(?: (?:${['and', ...LEAD, ...TRAIL].join('|')}))*`;
/** One or more of them and nothing else: "looks good, ship it", "go ahead and approve it". */
const ONLY_APPROVES = new RegExp(`^(?:(?:and|please) )*(?:${APPROVES})(?:${BETWEEN} (?:${APPROVES}))*$`);

/** The words only approve ("approve", "yes, looks good to me, ship it please"): anything else is a change request. */
export function isApproval(text: string): boolean {
  const w = words(text);
  let s = 0;
  let e = w.length;
  while (s < e && LEAD.has(w[s])) s++;
  while (e > s && TRAIL.has(w[e - 1])) e--;
  const core = w.slice(s, e).join(' ');
  return core ? ONLY_APPROVES.test(core) : e > 0 && !PAUSE.has(w[e - 1]);
}

/** The words say nothing yet ("Um.", "OK, so…"): neither an approval nor a change, so the card stays and asks again. */
export function isFiller(text: string): boolean {
  const w = words(text);
  return w.length > 0 && w.every((x) => LEAD.has(x) || TRAIL.has(x) || PAUSE.has(x)) && !isApproval(text);
}
