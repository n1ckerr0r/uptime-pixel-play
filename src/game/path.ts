// Поиск пути по комнате для хода по клику/тапу: A* по сетке поверх проверки «можно ли тут стоять».
// Не знает ничего про Phaser и сцену — только точки и функцию проходимости.

export interface Pt {
  x: number;
  y: number;
}

export interface PathOptions {
  /** Можно ли стоять ногами в точке */
  canStand: (x: number, y: number) => boolean;
  /** Границы поиска */
  bounds: { x0: number; y0: number; x1: number; y1: number };
  /** Шаг сетки, px */
  cell?: number;
  /** Цель: точка или условие «здесь уже хорошо» (тогда to — куда тянуться эвристикой) */
  isGoal?: (x: number, y: number) => boolean;
  /** Предел перебора, чтобы клик не подвешивал кадр */
  maxNodes?: number;
}

/**
 * Путь от from до to (или до первой клетки, где isGoal). Возвращает точки маршрута без старта;
 * пустой массив — уже на месте; null — не дойти.
 */
export function findPath(from: Pt, to: Pt, o: PathOptions): Pt[] | null {
  const cell = o.cell ?? 8;
  const { x0, y0, x1, y1 } = o.bounds;
  const cols = Math.max(1, Math.floor((x1 - x0) / cell) + 1);
  const rows = Math.max(1, Math.floor((y1 - y0) / cell) + 1);
  const cx = (i: number) => x0 + (i % cols) * cell;
  const cy = (i: number) => y0 + Math.floor(i / cols) * cell;
  const idx = (x: number, y: number) => {
    const c = Math.max(0, Math.min(cols - 1, Math.round((x - x0) / cell)));
    const r = Math.max(0, Math.min(rows - 1, Math.round((y - y0) / cell)));
    return r * cols + c;
  };
  const standCache = new Map<number, boolean>();
  const ok = (i: number) => {
    let v = standCache.get(i);
    if (v === undefined) {
      v = o.canStand(cx(i), cy(i));
      standCache.set(i, v);
    }
    return v;
  };
  const isGoal = o.isGoal ?? ((x: number, y: number) => Math.hypot(x - to.x, y - to.y) <= cell * 0.75);
  if (isGoal(from.x, from.y)) return [];

  // Старт — ближайшая проходимая клетка к ногам.
  let start = idx(from.x, from.y);
  if (!ok(start)) {
    const near = nearestOk(start);
    if (near < 0) return null;
    start = near;
  }

  const h = (i: number) => Math.hypot(cx(i) - to.x, cy(i) - to.y);
  const g = new Map<number, number>([[start, 0]]);
  const came = new Map<number, number>();
  const open: number[] = [start];
  const f = new Map<number, number>([[start, h(start)]]);
  const closed = new Set<number>();
  const maxNodes = o.maxNodes ?? 6000;
  let found = -1;
  let bestEnd = start;

  while (open.length > 0 && closed.size < maxNodes) {
    // Небольшая сетка: линейный поиск минимума проще кучи и достаточно быстр.
    let bi = 0;
    for (let k = 1; k < open.length; k++) if ((f.get(open[k]) ?? Infinity) < (f.get(open[bi]) ?? Infinity)) bi = k;
    const cur = open.splice(bi, 1)[0];
    if (closed.has(cur)) continue;
    closed.add(cur);
    if (isGoal(cx(cur), cy(cur))) {
      found = cur;
      break;
    }
    if (h(cur) < h(bestEnd)) bestEnd = cur;
    const c = cur % cols;
    const r = Math.floor(cur / cols);
    for (let dr = -1; dr <= 1; dr++) {
      for (let dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        const nc = c + dc;
        const nr = r + dr;
        if (nc < 0 || nr < 0 || nc >= cols || nr >= rows) continue;
        const n = nr * cols + nc;
        if (closed.has(n) || !ok(n)) continue;
        // По диагонали — только если не срезаем угол препятствия.
        if (dr && dc && (!ok(r * cols + nc) || !ok(nr * cols + c))) continue;
        const ng = (g.get(cur) ?? 0) + (dr && dc ? Math.SQRT2 : 1) * cell;
        if (ng < (g.get(n) ?? Infinity)) {
          g.set(n, ng);
          f.set(n, ng + h(n));
          came.set(n, cur);
          open.push(n);
        }
      }
    }
  }
  // Цель-точка недостижима (кликнули в стену или стойку) — идём к ближайшей достижимой клетке.
  if (found < 0) {
    if (o.isGoal) return null;
    found = bestEnd;
    if (found === start) return null;
  }

  const cells: number[] = [];
  for (let k: number | undefined = found; k !== undefined && k !== start; k = came.get(k)) cells.push(k);
  cells.reverse();
  const pts = cells.map((i) => ({ x: cx(i), y: cy(i) }));
  // Точная точка клика, если в неё можно встать.
  if (!o.isGoal && o.canStand(to.x, to.y) && pts.length > 0) {
    const last = pts[pts.length - 1];
    if (Math.hypot(last.x - to.x, last.y - to.y) <= cell) pts[pts.length - 1] = { x: to.x, y: to.y };
  }
  return smooth(from, pts, o.canStand, cell);

  function nearestOk(i: number): number {
    const c0 = i % cols;
    const r0 = Math.floor(i / cols);
    for (let rad = 1; rad < 6; rad++) {
      for (let dr = -rad; dr <= rad; dr++) {
        for (let dc = -rad; dc <= rad; dc++) {
          const nc = c0 + dc;
          const nr = r0 + dr;
          if (nc < 0 || nr < 0 || nc >= cols || nr >= rows) continue;
          const n = nr * cols + nc;
          if (ok(n)) return n;
        }
      }
    }
    return -1;
  }
}

/** Выбросить лишние точки: если до дальней видно по прямой, промежуточные не нужны. */
function smooth(from: Pt, pts: Pt[], canStand: (x: number, y: number) => boolean, cell: number): Pt[] {
  if (pts.length <= 1) return pts;
  const clear = (a: Pt, b: Pt) => {
    const n = Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / (cell / 2));
    for (let k = 1; k <= n; k++) {
      const t = k / n;
      if (!canStand(a.x + (b.x - a.x) * t, a.y + (b.y - a.y) * t)) return false;
    }
    return true;
  };
  const out: Pt[] = [];
  let anchor = from;
  let i = 0;
  while (i < pts.length) {
    let j = pts.length - 1;
    while (j > i && !clear(anchor, pts[j])) j--;
    out.push(pts[j]);
    anchor = pts[j];
    i = j + 1;
  }
  return out;
}
