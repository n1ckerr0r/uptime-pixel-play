// Окно ноутбука: почта с предложениями, контракты, новости (сводки и прогнозы) и цели.
import Phaser from 'phaser';
import { BALANCE, FONT, GAME_H, GAME_W } from '../config';
import { GOALS, type Simulation } from '../sim/Simulation';

type Tab = 'inbox' | 'contracts' | 'news' | 'goals';

const W = 680;
const H = 410;
const X = (GAME_W - W) / 2;
const Y = (GAME_H - H) / 2 - 10;

const C = {
  text: '#e6edf3',
  dim: '#7d8799',
  faint: '#4b5263',
  good: '#3ef07a',
  warn: '#ffd23f',
  bad: '#ff4d4d',
  accent: '#7cf0ff',
};

const pct = (v: number) => `${(v * 100).toFixed(1)}%`;

function timeLeft(sec: number) {
  const days = sec / BALANCE.dayLengthSec;
  if (days >= 1) return `${days.toFixed(1)} дн.`;
  return `${Math.max(0, Math.round(days * 24))} ч`;
}

/** Переносит строку по словам под ширину в символах (шрифт моноширинный). */
function wrap(s: string, width: number): string {
  const out: string[] = [];
  let line = '';
  for (const word of s.split(' ')) {
    if ((line + ' ' + word).trim().length > width) {
      out.push(line.trim());
      line = word;
    } else {
      line += ' ' + word;
    }
  }
  if (line.trim()) out.push(line.trim());
  return out.join('\n');
}

export class Laptop {
  private root: Phaser.GameObjects.Container;
  private body: Phaser.GameObjects.Container;
  private tabs: Record<Tab, Phaser.GameObjects.Text>;
  private tab: Tab = 'inbox';
  private refreshT = 0;
  private signature = '';
  private dynamic: { t: Phaser.GameObjects.Text; fn: () => [string, string?] }[] = [];
  isOpen = false;

  constructor(
    private scene: Phaser.Scene,
    private sim: () => Simulation,
    private onAction: (text: string, kind: 'good' | 'info') => void,
  ) {
    this.root = scene.add.container(0, 0).setDepth(40).setVisible(false);
    this.body = scene.add.container(0, 0);

    const shade = scene.add.rectangle(0, 0, GAME_W, GAME_H, 0x000000, 0.55).setOrigin(0).setInteractive();
    const frame = scene.add.rectangle(X - 6, Y - 6, W + 12, H + 12, 0x2b3442).setOrigin(0);
    const panel = scene.add.rectangle(X, Y, W, H, 0x0f1420).setOrigin(0);
    const titleBar = scene.add.rectangle(X, Y, W, 28, 0x1f3f7a).setOrigin(0);
    const title = this.text(X + 12, Y + 10, 'НОУТБУК', 8, C.text);
    const hint = this.text(X + W - 220, Y + 10, 'E / Esc — закрыть', 8, C.dim);
    const close = this.button(X + W - 34, Y + 6, 'X', () => this.close(), '#3a1f2a');

    this.tabs = {
      inbox: this.button(X + 12, Y + 40, '', () => this.setTab('inbox')),
      contracts: this.button(X + 190, Y + 40, '', () => this.setTab('contracts')),
      news: this.button(X + 380, Y + 40, 'Новости', () => this.setTab('news')),
      goals: this.button(X + 510, Y + 40, 'Цели', () => this.setTab('goals')),
    };

    this.root.add([shade, frame, panel, titleBar, title, hint, close, ...Object.values(this.tabs), this.body]);
  }

  open(tab?: Tab) {
    this.isOpen = true;
    if (tab) this.tab = tab;
    else this.tab = this.sim().offers.length > 0 ? 'inbox' : 'contracts';
    this.root.setVisible(true);
    this.signature = '';
    this.render();
  }

  close() {
    this.isOpen = false;
    this.root.setVisible(false);
  }

  update(dt: number) {
    if (!this.isOpen) return;
    this.refreshT -= dt;
    if (this.refreshT <= 0) {
      this.refreshT = 0.25;
      this.render();
    }
  }

  private setTab(tab: Tab) {
    this.tab = tab;
    this.signature = '';
    this.render();
  }

  private render() {
    const sim = this.sim();
    this.tabs.inbox.setText(`Входящие (${sim.offers.length})`);
    this.tabs.contracts.setText(`Контракты (${sim.contracts.length})`);
    (Object.keys(this.tabs) as Tab[]).forEach((k) => this.tabs[k].setColor(this.tab === k ? C.accent : C.dim));

    // Кнопки пересоздаём, только когда меняется набор строк, иначе клик может «промахнуться».
    const ids =
      this.tab === 'inbox'
        ? sim.offers.map((o) => o.id).join(',')
        : this.tab === 'contracts'
          ? sim.contracts.map((c) => c.id).join(',')
          : this.tab === 'news'
            ? `${sim.news.length}:${sim.news[0]?.text ?? ''}`
            : sim.goalsDone.join(',');
    const sig = `${this.tab}:${ids}`;
    if (sig !== this.signature) {
      this.signature = sig;
      this.body.removeAll(true);
      this.dynamic = [];
      if (this.tab === 'inbox') this.buildInbox();
      else if (this.tab === 'contracts') this.buildContracts();
      else if (this.tab === 'news') this.buildNews();
      else this.buildGoals();
    }
    for (const d of this.dynamic) {
      const [s, color] = d.fn();
      d.t.setText(s);
      if (color) d.t.setColor(color);
    }
  }

  private dyn(x: number, y: number, fn: () => [string, string?]) {
    const t = this.text(x, y, '', 8, C.text);
    this.body.add(t);
    this.dynamic.push({ t, fn });
    return t;
  }

  private buildInbox() {
    const sim = this.sim();
    const top = Y + 78;
    if (sim.offers.length === 0) {
      this.body.add(this.text(X + 16, top, 'Новых писем нет.\nКлиенты пишут чаще,\nкогда у тебя высокая репутация.', 8, C.dim));
      return;
    }
    sim.offers.forEach((o, i) => {
      const y = top + i * 80;
      this.body.add(this.scene.add.rectangle(X + 10, y - 6, W - 20, 72, 0x161c2b).setOrigin(0));
      const tags = [o.renewal ? 'продление' : '', o.redundant ? 'РЕЗЕРВ N+1' : ''].filter(Boolean).join(' · ');
      this.body.add(this.text(X + 20, y, `${o.name}${tags ? '  ' : ''}`, 8, C.text));
      if (tags) this.body.add(this.text(X + 20 + (o.name.length + 2) * 8, y, tags, 8, o.redundant ? C.warn : C.dim));
      this.dyn(X + W - 130, y, () => {
        const left = Math.max(0, o.expiresAt - this.sim().time);
        return [`ждёт ${Math.ceil(left)} с`, left < 15 ? C.bad : C.dim];
      });
      const k = o.redundant ? BALANCE.redundancyPriceK : 1;
      this.body.add(
        this.text(
          X + 20,
          y + 16,
          `${o.demand.toFixed(0)} rps (пик ${(o.demand * (1 + BALANCE.dayAmplitude)).toFixed(0)}) · $${(o.price * k).toFixed(2)}/rps · ${o.days} дн. · SLA ${pct(o.sla)}`,
          8,
          C.dim,
        ),
      );
      this.dyn(X + 20, y + 36, () => {
        const fit = this.sim().fitOffer(o);
        const income = o.demand * o.price * k;
        return [`~+$${income.toFixed(1)}/с · ${fit.text}`, fit.ok ? C.good : C.warn];
      });
      this.body.add(
        this.button(X + W - 230, y + 50, 'ПРИНЯТЬ', () => {
          this.sim().acceptOffer(o.id); // симуляция сама напишет в журнал
          this.render();
        }, '#1f4a32'),
      );
      this.body.add(
        this.button(X + W - 120, y + 50, 'ОТКАЗ', () => {
          this.sim().declineOffer(o.id);
          this.onAction(`Отказ: ${o.name}`, 'info');
          this.render();
        }, '#3a1f2a'),
      );
    });
  }

  private buildContracts() {
    const sim = this.sim();
    const top = Y + 78;
    if (sim.contracts.length === 0) {
      this.body.add(this.text(X + 16, top, 'Контрактов нет.\nЗагляни во входящие.', 8, C.dim));
      return;
    }
    const cols = { name: X + 16, load: X + 176, host: X + 266, sla: X + 386, pen: X + 520, left: X + 590 };
    this.body.add(this.text(cols.name, top, 'КЛИЕНТ', 8, C.faint));
    this.body.add(this.text(cols.load, top, 'RPS', 8, C.faint));
    this.body.add(this.text(cols.host, top, 'ГДЕ', 8, C.faint));
    this.body.add(this.text(cols.sla, top, 'АПТАЙМ/SLA', 8, C.faint));
    this.body.add(this.text(cols.pen, top, 'ШТРАФ', 8, C.faint));
    this.body.add(this.text(cols.left, top, 'ЕЩЁ', 8, C.faint));

    // Сначала нарушенные, потом те, что скоро закончатся.
    const list = [...sim.contracts].sort((a, b) => Number(b.breached) - Number(a.breached) || a.endsAt - b.endsAt);
    const shown = list.slice(0, 11);
    shown.forEach((c, i) => {
      const y = top + 20 + i * 24;
      const name = (c.redundant ? '*' : '') + c.name;
      this.body.add(this.text(cols.name, y, name.length > 18 ? name.slice(0, 17) + '…' : name, 8, C.text));
      this.dyn(cols.load, y, () => [`${c.now.toFixed(0)}`, c.served < 0.999 ? C.bad : C.text]);
      this.dyn(cols.host, y, () => {
        if (!c.host) return ['ЛЕЖИТ', C.bad];
        if (c.host.kind === 'pool') {
          const r = c.redundant ? (c.redundancyOk ? '+N1' : '-N1') : '';
          return [`пул ${c.host.rack + 1}${r}`, c.redundant && !c.redundancyOk ? C.warn : C.accent];
        }
        return [c.pinned ? 'вручную' : 'сервер', c.pinned ? C.text : C.dim];
      });
      this.dyn(cols.sla, y, () => [
        `${pct(c.uptime)}/${(c.sla * 100).toFixed(0)}%`,
        c.breached ? C.bad : c.uptime - c.sla < 0.01 ? C.warn : C.good,
      ]);
      this.dyn(cols.pen, y, () => [`$${c.penalties.toFixed(0)}`, c.penalties > 0 ? C.bad : C.faint]);
      this.dyn(cols.left, y, () => [timeLeft(c.endsAt - this.sim().time)]);
    });
    if (list.length > shown.length) {
      this.body.add(this.text(cols.name, top + 20 + shown.length * 24, `и ещё ${list.length - shown.length}…`, 8, C.dim));
    }
    this.dyn(X + 16, Y + H - 22, () => {
      const s = this.sim();
      return [`* резерв N+1. Закрыто: ${s.completedOk} ок, ${s.completedBad} с нарушениями`, C.dim];
    });
    // Не ждать ночи: заново расселить клиентов по серверам прямо сейчас.
    this.body.add(
      this.button(X + W - 250, Y + H - 30, `Перераспределить $${BALANCE.rebalanceCost}`, () => {
        const err = this.sim().rebalanceNow();
        this.onAction(err === 'money' ? 'Не хватает денег на перераспределение' : err ? 'Нельзя сейчас' : 'Клиенты перераспределены', err ? 'info' : 'good');
        this.signature = '';
        this.render();
      }),
    );
  }

  private buildNews() {
    const sim = this.sim();
    let y = Y + 78;
    const upcoming = sim.upcomingEvent;
    if (upcoming) {
      this.body.add(this.text(X + 16, y, 'Готовься: событие объявлено на завтра', 8, C.warn));
      y += 20;
    }
    for (const n of sim.news) {
      if (y > Y + H - 30) break;
      const color = n.kind === 'forecast' ? C.warn : n.kind === 'report' ? C.text : C.dim;
      const t = this.text(X + 16, y, `День ${n.day}: ${wrap(n.text, 74)}`, 8, color);
      this.body.add(t);
      y += t.height + 10;
    }
  }

  private buildGoals() {
    const sim = this.sim();
    let y = Y + 78;
    const current = sim.currentGoal;
    for (const g of GOALS) {
      const done = sim.goalsDone.includes(g.id);
      const isCur = current?.id === g.id;
      const mark = done ? '[x]' : isCur ? '[>]' : '[ ]';
      const color = done ? C.good : isCur ? C.warn : C.faint;
      this.body.add(this.text(X + 16, y, `${mark} ${g.title}`, 8, color));
      this.body.add(this.text(X + W - 90, y, `+$${g.reward}`, 8, color));
      y += 24;
    }
    this.body.add(
      this.text(X + 16, Y + H - 22, `Выполнено ${sim.goalsDone.length} из ${GOALS.length}. Каждая цель — ещё и очки в итоге года.`, 8, C.dim),
    );
  }

  private text(x: number, y: number, s: string, size: number, color: string) {
    return this.scene.add.text(x, y, s, { fontFamily: FONT, fontSize: `${size}px`, color, lineSpacing: 6 });
  }

  private button(x: number, y: number, label: string, onClick: () => void, bg = '#1a2233') {
    const b = this.text(x, y, label, 8, C.text)
      .setPadding(8, 6, 8, 6)
      .setBackgroundColor(bg)
      .setInteractive({ useHandCursor: true });
    b.on('pointerdown', (p: Phaser.Input.Pointer) => {
      if (p.leftButtonDown()) onClick();
    });
    b.on('pointerover', () => b.setAlpha(0.8));
    b.on('pointerout', () => b.setAlpha(1));
    return b;
  }
}
