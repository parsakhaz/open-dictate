// The lineup card: a strip of numbered thumbnails that opens the grid (L4). The thumbnails are small PNGs from main,
// decoded here and drawn on canvases (the pill's page loads no image URLs); a text or other candidate shows its
// number and label.
import { plainTitle } from '../../core/cardtext';
import { h } from '../bridge';
import { message } from './standard';
import type { CardBody, CardDto } from './types';

interface Data {
  pick: 'one' | 'many' | 'rank';
  candidates: { label: string; thumb?: string; text?: string }[];
}

interface Thumbnail {
  source: string;
  tile: HTMLElement;
  bitmap?: ImageBitmap;
}

const thumbnails = new Map<string, Thumbnail>();

function paint(thumb: Thumbnail, bmp: ImageBitmap): void {
  const cv = h('canvas', { width: bmp.width, height: bmp.height });
  cv.getContext('2d')?.drawImage(bmp, 0, 0);
  thumb.tile.prepend(cv);
  thumb.tile.querySelector('.lu-l')?.remove();
}

function decode(key: string, source: string, tile: HTMLElement): void {
  const cached = thumbnails.get(key);
  if (cached) {
    cached.tile = tile;
    if (cached.bitmap) paint(cached, cached.bitmap);
    return;
  }
  const thumb: Thumbnail = { source, tile };
  thumbnails.set(key, thumb);
  const bytes = Uint8Array.from(atob(source), (ch) => ch.charCodeAt(0));
  void createImageBitmap(new Blob([bytes], { type: 'image/png' })).then((bmp) => {
    if (thumbnails.get(key) !== thumb) return bmp.close();
    thumb.bitmap = bmp;
    paint(thumb, bmp);
  }, () => { /* Keep the label for an unreadable image. */ });
}

function tile(c: CardDto, i: number, cand: Data['candidates'][number]): HTMLElement {
  const key = `${c.id}:${i}`;
  const el = h('div.lu-tile', { title: cand.label, 'data-key': key }, h('span.lu-n', {}, String(i + 1)));
  if (cand.thumb) {
    el.append(h('span.lu-l', {}, cand.label));
    decode(key, cand.thumb, el);
  } else el.append(h('span.lu-l', {}, cand.text ? `“${cand.text}”` : cand.label));
  return el;
}

export const lineup: CardBody = {
  dispose() {
    for (const thumb of thumbnails.values()) thumb.bitmap?.close();
    thumbnails.clear();
  },
  parts(c, ctx) {
    const d = (c.data ?? { pick: 'many', candidates: [] }) as Data;
    const sources = new Map(d.candidates.map((cand, i) => [`${c.id}:${i}`, cand.thumb]));
    for (const [key, thumb] of thumbnails) {
      if (sources.get(key) === thumb.source) continue;
      thumb.bitmap?.close();
      thumbnails.delete(key);
    }
    const parts: HTMLElement[] = [h('div.title', {}, plainTitle(c.title))];
    if (c.message) parts.push(message(c.message));
    const open = (e: Event) => {
      e.stopPropagation();
      ctx.act({ id: c.id, action: 'kind', name: 'open' });
    };
    parts.push(h('div.lu-strip', { onclick: open }, ...d.candidates.map((cand, i) => tile(c, i, cand))));
    if (ctx.replying) parts.push(h('div.creply', {}, h('span.rdot'), 'Replying by voice…'));
    else if (ctx.expanded) {
      const n = d.candidates.length;
      parts.push(
        h(
          'div.crow',
          {},
          ctx.button('Open lineup', { id: c.id, action: 'kind', name: 'open' }, '.primary'),
          ctx.button('None of these', { id: c.id, action: 'kind', name: 'none' }),
          h('span.lu-say', {}, d.pick === 'one' ? `Hold your key and say a number, 1–${n}` : 'Hold your key and say “two and four”'),
        ),
      );
    }
    return parts;
  },
};
