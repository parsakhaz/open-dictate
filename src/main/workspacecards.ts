// Each instance writes only its own outbox. A joined peer reads the file addressed to it
// with runpane. The originating hub keeps the MCP wait and grants one display lease at a time.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentHub } from '../core/agenthub';
import { safeLink } from '../core/agenttext';
import { paneIdsFrom } from '../core/agentwire';
import type { Card } from '../core/cards';
import type { Settings } from '../core/types';
import type { PaneLink } from './panelink';
import { writeJson } from './store';

const POLL = 2000;
const LEASE = 10_000;
const ACTIVE = 60_000;
const DIRECTORY = '.dictate-workspaces';
const filename = (name: string) => `cards-v1-${name}.json`;
const validName = (s: unknown): s is string => typeof s === 'string' && /^[a-z0-9][a-z0-9._-]{0,127}$/i.test(s);
const kinds = new Set(['notify', 'ask', 'pane-ready', 'pane-blocked']);
const shared = (c: Card) => !c.remote && !c.requestOwned && c.origin !== 'dictate' && kinds.has(c.kind);

type Offer = Pick<Card, 'id' | 'kind' | 'urgency' | 'source' | 'title' | 'message' | 'choices' | 'target' | 'link' | 'createdAt'>;
interface Receipt {
  id: string;
  shown?: boolean;
  busy?: boolean;
  snoozedUntil?: number;
  dismissed?: boolean;
  text?: string;
  choice?: string;
}
interface Copy {
  card: Card;
  at: number;
  result?: Receipt;
  resultAt?: number;
}
interface Snapshot {
  at: number;
  through: number;
  activeAt: number;
  pause: Settings['workspacePause'];
  offers: Offer[];
  receipts: Receipt[];
}
interface Route {
  id: string;
  peer?: string;
  offeredAt: number;
  here: boolean;
}
interface WorkspaceList {
  self: { name: string };
  machines: { name: string; joined: boolean; mine: boolean; online: boolean; self: boolean }[];
}

interface Host {
  hub: AgentHub;
  pane: PaneLink;
  home: string;
  settings(): Settings;
  update(patch: Partial<Settings>): void;
  idle(): number | null;
  paneInFront(): boolean;
  render(): void;
  warn(): void;
}

// Only plain card fields cross this boundary. Never forward tool calls, sessions or surface data.
function copyOf(o: Offer, machine: string): Card | null {
  if (!o || !validName(o.id) || !kinds.has(o.kind) || !['info', 'needs_you'].includes(o.urgency)) return null;
  if (![o.source, o.title, o.message].every((s) => typeof s === 'string') || !Number.isFinite(o.createdAt)) return null;
  if (!Array.isArray(o.choices) || !o.choices.every((s) => typeof s === 'string')) return null;
  const t = o.target;
  if (t && (typeof t.paneId !== 'string' || typeof t.panelId !== 'string' || !paneIdsFrom({ PANE_SESSION_ID: t.paneId, PANE_PANEL_ID: t.panelId }))) return null;
  const source = `${machine} · ${o.source}`;
  return {
    id: o.id, key: `workspace:${machine}:${o.id}`, remote: machine, origin: 'dictate',
    kind: o.kind, urgency: o.urgency, source, sourceName: source, title: o.title, message: o.message,
    choices: o.choices, target: t ? { paneId: t.paneId, panelId: t.panelId } : null, link: safeLink(o.link?.url), createdAt: o.createdAt,
  };
}

export class WorkspaceCards {
  private self = '';
  private peers: string[] = [];
  private routes = new Map<string, Route>();
  private copies = new Map<string, Copy>();
  private timer?: ReturnType<typeof setInterval>;
  private expiry?: ReturnType<typeof setTimeout>;
  private disabling?: ReturnType<typeof setTimeout>;
  private generation = 0;
  private reading = false;
  private discovering = false;
  private refreshAt = 0;
  private active = false;
  private dir: string;

  constructor(private host: Host) {
    this.dir = path.join(host.home, DIRECTORY);
    host.hub.onEnded((id, how, value) => {
      const copy = this.copies.get(id);
      if (!copy) return;
      const answer = value as { text: string; choice?: string };
      copy.result = how === 'answered' ? { id, text: answer.text, choice: answer.choice } : { id, dismissed: true };
    });
  }

  start(): void {
    clearTimeout(this.disabling);
    this.disabling = undefined;
    if (this.timer) return;
    this.host.hub.queue.route = (c) => {
      if (c.remote) return this.expired(c.id) || (!this.active && !c.snoozedUntil) ? 'away' : 'here';
      if (!shared(c)) return undefined;
      const route = this.routes.get(c.id);
      if (this.disabling && !route?.peer) return undefined;
      return route?.here ? 'here' : 'away';
    };
    this.timer = setInterval(() => this.poll(), POLL);
    this.poll();
  }

  /** Withdraw offers and presence immediately. Finish only exchanges already in flight. */
  disable(): void {
    if (!this.timer || this.disabling) return;
    for (const peer of this.peers) this.forget(peer);
    this.active = false;
    for (const [id, copy] of this.copies) {
      if (copy.result || this.host.hub.sending.has(id)) continue;
      this.copies.delete(id);
      this.host.hub.queue.remove(id);
    }
    const pending = new Set([...this.copies.values()].map((copy) => copy.card.remote!));
    for (const route of this.routes.values()) if (route.peer) pending.add(route.peer);
    this.peers = this.peers.filter((peer) => pending.has(peer));
    if (!pending.size) {
      this.stop();
      return;
    }
    // Bound shutdown even if a peer disappears during Pane's 20 second send timeout.
    this.disabling = setTimeout(() => {
      this.stop();
      this.host.render();
    }, LEASE + 20_000 + LEASE);
  }

  private expired(id: string): boolean {
    return Date.now() >= (this.copies.get(id)?.at ?? 0) + LEASE;
  }

  /** An expired copy cannot be acted on, even during a slow read or immediately after wake. */
  private expire(): void {
    clearTimeout(this.expiry);
    let due = Infinity;
    let changed = false;
    for (const [id, copy] of this.copies) {
      const until = (copy.result ? copy.resultAt ?? Date.now() : copy.at) + LEASE;
      if (until > Date.now()) due = Math.min(due, until);
      else if (!this.host.hub.sending.has(id)) {
        this.copies.delete(id);
        if (this.host.hub.queue.remove(id)) changed = true;
      } else changed = true;
    }
    if (Number.isFinite(due)) this.expiry = setTimeout(() => this.expire(), Math.max(0, due - Date.now()));
    if (changed) this.host.render();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    clearTimeout(this.expiry);
    clearTimeout(this.disabling);
    this.disabling = undefined;
    this.timer = undefined;
    this.generation++;
    this.host.hub.queue.route = undefined;
    for (const id of this.copies.keys()) this.host.hub.queue.remove(id);
    for (const peer of this.peers) this.forget(peer);
    this.copies.clear();
    this.routes.clear();
    this.peers = [];
    this.self = '';
    this.refreshAt = 0;
  }

  localName(c: Card): string {
    return shared(c) ? this.self : '';
  }

  private forget(peer: string): void {
    try { fs.rmSync(path.join(this.dir, filename(peer)), { force: true }); }
    catch { this.host.warn(); }
  }

  private poll(): void {
    const generation = this.generation;
    if (!this.disabling && !this.discovering && Date.now() >= this.refreshAt) {
      this.discovering = true;
      this.refreshAt = Date.now() + 30_000;
      void this.host.pane.run<WorkspaceList>(['workspace', 'list'], 15_000).then(({ self, machines }) => {
        if (generation !== this.generation || this.disabling || !validName(self.name)) return;
        const names = machines.filter((m) => m.mine === true && m.joined === true && m.online && !m.self && validName(m.name) && m.name !== self.name).map((m) => m.name);
        for (const old of this.peers) if (!names.includes(old)) this.forget(old);
        this.self = self.name;
        this.peers = names;
      }).catch(() => {
        if (generation === this.generation) {
          for (const old of this.peers) this.forget(old);
          this.peers = [];
        }
      }).finally(() => { this.discovering = false; });
    }
    if (this.reading || (!this.self && this.discovering)) return;
    this.reading = true;
    const peers = this.peers;
    void Promise.all(peers.map((name) => this.read(name))).then((states) => {
      if (generation !== this.generation || peers !== this.peers) return;
      const live = new Map<string, Snapshot>();
      states.forEach((s, i) => {
        if (s && Math.abs(Date.now() - s.at) < LEASE) live.set(peers[i], s);
      });
      this.sync(live);
    }).catch(() => this.host.warn()).finally(() => { this.reading = false; });
  }

  private async read(name: string): Promise<Snapshot | null> {
    try {
      const r = await this.host.pane.run<{ machine: string; content: string }>(['workspace', name, 'read', `~/${DIRECTORY}/${filename(this.self)}`], 3500);
      if (r.machine !== name) return null;
      const s = JSON.parse(r.content) as Snapshot;
      if (!Number.isFinite(s.at) || !Number.isFinite(s.activeAt) || !Number.isFinite(s.through) || !Number.isFinite(s.pause.at) || typeof s.pause.paused !== 'boolean') return null;
      if (!Array.isArray(s.offers) || !Array.isArray(s.receipts) || !s.receipts.every((r) => r && validName(r.id))) return null;
      return s;
    } catch { return null; }
  }

  private collect(live: Map<string, Snapshot>): void {
    const { hub } = this.host;
    for (const [id, route] of this.routes) {
      const c = hub.queue.get(id);
      if (!c) { this.routes.delete(id); continue; }
      if (!route.peer) continue;
      const receipt = live.get(route.peer)?.receipts.find((r) => r.id === route.id);
      if (!receipt) continue;
      if (receipt.dismissed) hub.dismiss(id);
      else if (typeof receipt.text === 'string') {
        const text = receipt.text;
        const choice = receipt.choice && c.choices.includes(receipt.choice) ? receipt.choice : undefined;
        hub.answered(c, { answered: true, text, raw: text, ...(choice ? { choice } : {}) });
      } else {
        const until = receipt.snoozedUntil;
        if (until && Number.isFinite(until) && until > Date.now() && until <= Date.now() + 120 * 60_000 && until !== c.snoozedUntil) hub.snooze(c, until);
        if (until === 0 && c.snoozedUntil) hub.queue.wake(id, Date.now(), false);
        if (receipt.shown && !c.firstShownAt) c.firstShownAt = Date.now();
      }
    }
  }

  private sync(live: Map<string, Snapshot>): void {
    const { hub, settings, idle } = this.host;
    const now = Date.now();
    let pause = { at: 0, paused: false };
    if (!this.disabling) {
      pause = settings().workspacePause;
      for (const s of live.values()) {
        if (s.pause.at > pause.at || (s.pause.at === pause.at && s.pause.paused)) pause = s.pause;
      }
      if (pause.at !== settings().workspacePause.at || pause.paused !== settings().workspacePause.paused) this.host.update({ workspacePause: pause });
    }
    const seconds = this.disabling ? null : idle();
    const activeAt = seconds === null || settings().agentAlertsPaused ? 0 : now - seconds * 1000;
    let latest = now - ACTIVE;
    let destination: string | undefined;
    if (!this.disabling && !pause.paused) {
      if (activeAt > latest) { latest = activeAt; destination = this.self; }
      for (const [peer, s] of live) {
        // A one-way connection can read presence but cannot deliver a card or return its answer.
        if (s.through > now - LEASE && s.activeAt > latest && s.activeAt <= s.at) { latest = s.activeAt; destination = peer; }
      }
    }
    const outgoing = new Map<string, Snapshot>();
    for (const peer of this.peers) outgoing.set(peer, { at: now, through: live.get(peer)?.at ?? 0, activeAt, pause, offers: [], receipts: [] });

    const active = !pause.paused && activeAt > now - ACTIVE;
    let changed = active !== this.active && this.copies.size > 0;
    this.active = active;
    this.collect(live);
    changed = this.receive(live, outgoing, now) || changed;
    for (const c of hub.queue.list()) {
      if (!shared(c)) continue;
      let route = this.routes.get(c.id);
      if (this.disabling && !route?.peer) continue;
      if (!route) {
        route = { id: randomUUID(), offeredAt: 0, here: false };
        this.routes.set(c.id, route);
      }
      const previous = route.peer ? live.get(route.peer) : undefined;
      const receipt = previous?.receipts.find((r) => r.id === route.id);
      if (this.disabling) {
        // Allow a final click just before expiry to reach the next two polls.
        if (!receipt?.busy && ((previous?.through ?? 0) > route.offeredAt || now >= route.offeredAt + LEASE + 2 * POLL)) {
          this.routes.delete(c.id);
          changed = true;
        }
        continue;
      }
      // Stop renewing before moving. Wait for the peer to observe withdrawal or its last lease to expire.
      let next = c.snoozedUntil || c.parked || c.quiet || hub.queue.replyingTo === c.id || hub.sending.has(c.id) ? this.self : destination;
      if (receipt?.busy || (c.snoozedUntil && receipt?.snoozedUntil)) next = route.peer;
      if (route.peer && route.peer !== next && now - route.offeredAt < LEASE && (!previous || previous.through <= route.offeredAt)) continue;
      if (next === this.self && !route.here && c.kind === 'pane-ready' && this.host.paneInFront()) {
        hub.dismiss(c.id);
        continue;
      }
      if (route.here !== (next === this.self)) changed = true;
      route.here = next === this.self;
      route.peer = route.here ? undefined : next;
      if (route.peer) {
        route.offeredAt = now;
        const { kind, urgency, source, title, message, choices, target, link, createdAt } = c;
        outgoing.get(route.peer)!.offers.push({ id: route.id, kind, urgency, source, title, message, choices, target, link, createdAt });
      }
    }
    if (this.disabling && !this.copies.size && ![...this.routes.values()].some((r) => r.peer)) {
      this.stop();
      this.host.render();
      return;
    }
    if (changed) this.host.render();
    this.expire();
    if (outgoing.size) fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    for (const [peer, state] of outgoing) writeJson(path.join(this.dir, filename(peer)), state);
  }

  private receive(live: Map<string, Snapshot>, outgoing: Map<string, Snapshot>, now: number): boolean {
    const { hub, pane } = this.host;
    let changed = false;
    for (const [machine, state] of live) {
      for (const offer of state.offers) {
        const card = copyOf(offer, machine);
        if (!card) continue;
        const id = card.id;
        let copy = this.copies.get(id);
        if (!copy) {
          if (!this.active || hub.queue.get(id)) continue;
          copy = { card, at: state.at };
          this.copies.set(id, copy);
          if (card.kind === 'pane-ready' && this.host.paneInFront()) {
            copy.result = { id, dismissed: true };
            continue;
          }
          hub.queue.add(card, now);
          changed = true;
          if (card.target) void pane.tabNames(card.target.paneId, card.target.panelId).then((tab) => {
            if (tab && hub.queue.get(id) === card) { card.opensHere = true; this.host.render(); }
          });
        }
        if (copy.card.remote !== machine) continue;
        copy.at = state.at;
        const c = hub.queue.get(id);
        if (c && c.kind !== card.kind) {
          // A watcher event can promote an existing note to a blocking alert.
          c.kind = card.kind;
          c.urgency = card.urgency;
          c.shownAt = undefined;
          changed = true;
        }
      }
    }
    for (const [id, copy] of this.copies) {
      const machine = copy.card.remote!;
      const peer = live.get(machine);
      const state = outgoing.get(machine);
      if (!state) continue;
      const c = hub.queue.get(id);
      const busy = hub.sending.has(id) || !!c?.parked || hub.queue.replyingTo === id;
      // A click can race withdrawal. Repeat the terminal receipt until the owner has
      // read a snapshot containing it, even when the owner has stopped offering the card.
      if (!c) copy.result ??= { id, dismissed: true };
      const pending = copy.result && (!copy.resultAt || !peer || peer.through < copy.resultAt);
      if (peer && (this.disabling || !peer.offers.some((o) => o?.id === id)) && !pending && !busy && !c?.snoozedUntil) {
        this.copies.delete(id);
        if (hub.queue.remove(id)) changed = true;
        continue;
      }
      if (copy.result) copy.resultAt ??= now;
      state.receipts.push(copy.result ?? { id, shown: !!c?.firstShownAt, busy, snoozedUntil: c?.snoozedUntil ?? 0 });
    }
    return changed;
  }
}
