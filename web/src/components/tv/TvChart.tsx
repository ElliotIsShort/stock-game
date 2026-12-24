"use client";

import { useEffect, useRef } from "react";
import type { Trade } from "@fsm/shared";
import { niceScale } from "@/lib/chart";
import { gbp } from "@/lib/format";
import { prefersReducedMotion } from "@/lib/hooks";
import { priceLine, slotStyle, spreadLabels, timeTicks, windowStart, yRange } from "@/lib/tv";

export interface TvSeries {
  id: string;
  name: string;
  slot: number;
  price: number;
  photo?: string;
}

interface Props {
  series: TvSeries[];
  /** Oldest first. */
  trades: Trade[];
  startedAt: number;
  windowMs: number;
}

const INK = "#e8e6df";
const MUTED = "#8f97a4";
const GRID = "#232a35";
const SURFACE = "#0e1116";
const PULSE_MS = 900;

/**
 * Every shown stock's price as a step line, scrolling with the clock. A canvas,
 * because it redraws many times a second for hours. The panel beside it lists
 * the same prices as text.
 */
export function TvChart(props: Props) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const latest = useRef(props);
  latest.current = props;
  const photos = useRef(new Map<string, HTMLImageElement>());

  useEffect(() => {
    const el = canvas.current!;
    const ctx = el.getContext("2d")!;
    const family = getComputedStyle(el).fontFamily;
    let range: { lo: number; hi: number } | null = null;
    const labelY = new Map<string, number>();
    let last = 0;

    const draw = () => {
      const { series, trades, startedAt, windowMs } = latest.current;
      const dpr = window.devicePixelRatio || 1;
      const w = el.clientWidth;
      const h = el.clientHeight;
      if (!w || !h) return;
      if (el.width !== Math.round(w * dpr) || el.height !== Math.round(h * dpr)) {
        el.width = Math.round(w * dpr);
        el.height = Math.round(h * dpr);
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const now = Date.now();
      // Ease by elapsed time, so it looks the same at any frame rate. Reduced motion draws once a second and jumps.
      const ease = !last || now - last > 500 ? 1 : 1 - Math.exp(-(now - last) / 250);
      last = now;
      const em = parseFloat(getComputedStyle(el).fontSize);
      const from = windowStart(now, startedAt, windowMs);
      const lines = series.map((s) => ({ s, points: priceLine(trades, s.id, from, s.price) }));

      const target = yRange(lines.flatMap((l) => l.points.map((p) => p.v)));
      range = range ? { lo: range.lo + (target.lo - range.lo) * ease, hi: range.hi + (target.hi - range.hi) * ease } : target;
      const { lo, hi } = range;

      const left = em * 3.1;
      const right = w - em * 8.6;
      const top = em * 0.9;
      const bottom = h - em * 1.8;
      const X = (t: number) => left + ((t - from) / (now - from)) * (right - left);
      const Y = (v: number) => bottom - ((v - lo) / (hi - lo)) * (bottom - top);

      // Grid and axes: quiet.
      ctx.lineWidth = 1;
      ctx.setLineDash([]);
      ctx.font = `500 ${em * 0.72}px ${family}`;
      ctx.fillStyle = MUTED;
      ctx.strokeStyle = GRID;
      ctx.textBaseline = "middle";
      ctx.textAlign = "right";
      const { ticks } = niceScale(target.lo, target.hi, 9);
      const pence = ticks.length > 1 && ticks[1] - ticks[0] < 1;
      for (const v of ticks) {
        const y = Y(v);
        if (y < top - 1 || y > bottom + 1) continue;
        ctx.beginPath();
        ctx.moveTo(left, Math.round(y) + 0.5);
        ctx.lineTo(right, Math.round(y) + 0.5);
        ctx.stroke();
        ctx.fillText(pence ? gbp(v) : `£${v.toLocaleString("en-GB", { maximumFractionDigits: 1 })}`, left - em * 0.4, y);
      }
      ctx.textAlign = "center";
      for (const t of timeTicks(from, now, Math.max(2, Math.min(6, Math.floor((right - left) / (em * 6)))))) {
        const x = X(t.at);
        if (x > left + em && x < right - em * 0.5) ctx.fillText(t.label, x, h - em * 0.7);
      }

      // Lines.
      ctx.save();
      ctx.beginPath();
      ctx.rect(left, 0, right - left + em, h);
      ctx.clip();
      const thick = Math.max(2, em * 0.14);
      ctx.lineWidth = thick;
      ctx.lineJoin = "round";
      ctx.lineCap = "round";
      for (const { s, points } of lines) {
        const style = slotStyle(s.slot);
        ctx.strokeStyle = style.color;
        ctx.setLineDash(style.dashed ? [thick * 2.2, thick * 2] : []);
        ctx.beginPath();
        ctx.moveTo(X(points[0].t), Y(points[0].v));
        for (let i = 1; i < points.length; i++) {
          ctx.lineTo(X(points[i].t), Y(points[i - 1].v));
          ctx.lineTo(X(points[i].t), Y(points[i].v));
        }
        ctx.lineTo(right, Y(points.at(-1)!.v));
        ctx.stroke();
      }
      ctx.restore();
      ctx.setLineDash([]);

      // Named ends: dot, connector, picture, name and price. The text stays in ink; the ring carries the colour.
      const ends = lines.map((l) => Y(l.points.at(-1)!.v));
      const size = Math.min(em * 1.5, ((bottom - top) / Math.max(1, lines.length)) * 0.86);
      const spots = spreadLabels(ends, size * 1.16, top + size / 2, bottom - size / 2);
      const seen = new Set<string>();
      lines.forEach(({ s, points }, i) => {
        seen.add(s.id);
        const { color } = slotStyle(s.slot);
        const prev = labelY.get(s.id) ?? spots[i];
        const y = prev + (spots[i] - prev) * ease;
        labelY.set(s.id, y);
        const cx = right + em * 1.1 + size / 2;
        ctx.strokeStyle = color;
        ctx.globalAlpha = 0.6;
        ctx.lineWidth = Math.max(1, em * 0.06);
        ctx.beginPath();
        ctx.moveTo(right, ends[i]);
        ctx.lineTo(cx - size / 2, y);
        ctx.stroke();
        const age = now - points.at(-1)!.t;
        if (points.length > 1 && age < PULSE_MS && !prefersReducedMotion()) {
          ctx.globalAlpha = 1 - age / PULSE_MS;
          ctx.beginPath();
          ctx.arc(right, ends[i], em * (0.25 + (age / PULSE_MS) * 0.9), 0, Math.PI * 2);
          ctx.stroke();
        }
        ctx.globalAlpha = 1;
        ctx.fillStyle = color;
        ctx.strokeStyle = SURFACE;
        ctx.lineWidth = Math.max(1.5, em * 0.08);
        ctx.beginPath();
        ctx.arc(right, ends[i], em * 0.26, 0, Math.PI * 2);
        ctx.fill();
        ctx.stroke();

        drawFace(ctx, s, cx, y, size, color, family, photos.current);
        const tx = cx + size / 2 + em * 0.4;
        const roomy = size >= em * 1.4;
        ctx.textAlign = "left";
        ctx.fillStyle = INK;
        ctx.font = `700 ${Math.min(em * 0.82, size * 0.7)}px ${family}`;
        ctx.fillText(fit(ctx, s.name, w - tx), tx, roomy ? y - size * 0.24 : y);
        if (roomy) {
          ctx.fillStyle = MUTED;
          ctx.font = `600 ${em * 0.7}px ${family}`;
          ctx.fillText(gbp(s.price), tx, y + size * 0.3);
        }
      });
      for (const id of labelY.keys()) if (!seen.has(id)) labelY.delete(id);
    };

    if (prefersReducedMotion()) {
      draw();
      const id = window.setInterval(draw, 1000);
      return () => window.clearInterval(id);
    }
    let frame = requestAnimationFrame(function loop() {
      draw();
      frame = requestAnimationFrame(loop);
    });
    return () => cancelAnimationFrame(frame);
  }, []);

  return <canvas ref={canvas} className="tv-canvas" role="img" aria-label={`Live prices of ${props.series.map((s) => s.name).join(", ")}. The list beside the graph has the numbers.`} />;
}

function fit(ctx: CanvasRenderingContext2D, text: string, width: number): string {
  if (ctx.measureText(text).width <= width) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(`${t}…`).width > width) t = t.slice(0, -1);
  return `${t.trimEnd()}…`;
}

function drawFace(ctx: CanvasRenderingContext2D, s: TvSeries, cx: number, cy: number, size: number, ring: string, family: string, cache: Map<string, HTMLImageElement>) {
  const r = size / 2;
  const x = cx - r;
  const y = cy - r;
  let img: HTMLImageElement | undefined;
  if (s.photo) {
    img = cache.get(s.photo);
    if (!img) {
      img = new Image();
      img.src = s.photo;
      cache.set(s.photo, img);
    }
  }
  if (img?.complete && img.naturalWidth) {
    ctx.drawImage(img, x, y, size, size);
  } else {
    ctx.fillStyle = "#171c25";
    ctx.fillRect(x, y, size, size);
    ctx.fillStyle = MUTED;
    ctx.textAlign = "center";
    ctx.font = `700 ${size * 0.45}px ${family}`;
    ctx.fillText((s.name[0] ?? "?").toUpperCase(), cx, cy + size * 0.03);
  }
  ctx.strokeStyle = ring;
  ctx.lineWidth = Math.max(2, size * 0.09);
  ctx.strokeRect(x, y, size, size);
}
