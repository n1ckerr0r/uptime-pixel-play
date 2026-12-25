import Phaser from 'phaser';
import { BALANCE, FONT, GAME_H, GAME_W, PX, SERVER_TYPES, type ServerTypeId } from '../config';
import { Player } from '../objects/Player';
import { loadGame, saveGame } from '../game/save';
import type { GameStartData } from '../game/types';
import {
  BUY_ERROR_TEXT,
  EVENT_TITLE,
  Simulation,
  type BuyError,
  type Pos,
  type Server,
  type SimEventKind,
  type SimState,
} from '../sim/Simulation';
import { Laptop } from '../ui/Laptop';
import { COOLER_H, COOLER_W, DESK_H, DESK_W, RACK_H, RACK_W, SERVER_H, SERVER_W, SLOT_STEP, SLOT_Y0 } from './BootScene';
import { findPath } from '../game/path';

interface Point {
  x: number;
  y: number;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface ServerView {
  server: Server;
  rack: number;
  led: Phaser.GameObjects.Image;
  /** Полоска загрузки под сервером */
  bar: Phaser.GameObjects.Rectangle;
  phase: number;
  /** Правый край сервера — оттуда идёт дым */
  x: number;
  y: number;
}

interface CoolerView {
  img: Phaser.GameObjects.Image;
  led: Phaser.GameObjects.Image;
  x: number;
  y: number;
}

type Kind = 'rack' | 'cooler' | 'desk' | 'wall';
type PlaceKind = 'rack' | 'cooler';
type ShopId = ServerTypeId | PlaceKind;

/** Что лежит в сохранении: состояние симуляции и где стоит персонаж. */
interface SaveData {
  sim: SimState;
  player: Pos;
}

/** С чем персонаж может взаимодействовать прямо сейчас. */
interface Near {
  kind: Kind;
  index: number;
}

// ---------- Раскладка экрана ----------
const HUD_H = 48;
const PANEL_Y = 464;
const ROOM = { x: 200, y: 56, w: GAME_W - 200, h: 400 };
const CLOUD = { x: 96, y: 230 };
const CLOUD_OUT: Point = { x: 134, y: 232 };
/** Вертикальный кабельный лоток слева от комнаты */
const TRAY_X = 172;
const SIDE = { x: 12, y: 290, w: 172 };

const START_RACK: Pos = { x: 285, y: 270 };
const START_COOLER: Pos = { x: 375, y: 270 };
const DESK: Pos = { x: 300, y: 446 };
const PLAYER_START: Pos = { x: 460, y: 350 };
/** Ширина малой серверной: правее стоит стена, пока её не снесли. */
const SMALL_ROOM_W = 384;
const WALL_X = ROOM.x + SMALL_ROOM_W;

/** Размеры объектов на экране и высота «следа» на полу, сквозь который нельзя пройти. */
const SIZE: Record<Kind, { w: number; h: number; foot: number }> = {
  rack: { w: RACK_W * PX, h: RACK_H * PX, foot: 24 },
  cooler: { w: COOLER_W * PX, h: COOLER_H * PX, foot: 20 },
  desk: { w: DESK_W * PX, h: DESK_H * PX, foot: 26 },
  wall: { w: 12, h: ROOM.h, foot: ROOM.h },
};

const objRect = (kind: Kind, p: Pos): Rect => ({
  x: p.x - SIZE[kind].w / 2,
  y: p.y - SIZE[kind].h,
  w: SIZE[kind].w,
  h: SIZE[kind].h,
});
const footRect = (kind: Kind, p: Pos): Rect => ({
  x: p.x - SIZE[kind].w / 2,
  y: p.y - SIZE[kind].foot,
  w: SIZE[kind].w,
  h: SIZE[kind].foot,
});
const overlap = (a: Rect, b: Rect, pad = 0) =>
  a.x < b.x + b.w + pad && a.x + a.w + pad > b.x && a.y < b.y + b.h + pad && a.y + a.h + pad > b.y;
/** Глубина: чем ниже на экране низ объекта, тем он ближе к нам. */
const depthOf = (bottom: number) => 2 + bottom / 1000;

const COLORS = {
  text: '#e6edf3',
  dim: '#7d8799',
  faint: '#4b5263',
  good: '#3ef07a',
  warn: '#ffd23f',
  bad: '#ff4d4d',
  accent: '#7cf0ff',
  cold: '#9fd8ff',
};

const SPEEDS = [0, 1, 2, 4];
const SHOP: ShopId[] = ['basic', 'pro', 'lb', 'rack', 'cooler'];
const WALL_POS: Pos = { x: WALL_X + 6, y: ROOM.y + ROOM.h };

export class GameScene extends Phaser.Scene {
  private sim!: Simulation;
  private player!: Player;
  private laptop!: Laptop;
  private selected: ServerTypeId = 'basic';
  private speed = 1;
  private placing: PlaceKind | null = null;
  private near: Near | null = null;

  /** Всё, что перерисовывается при изменении комнаты */
  private roomObjs: Phaser.GameObjects.GameObject[] = [];
  private serverViews: ServerView[] = [];
  private coolerViews: CoolerView[] = [];
  private rackLabels: Phaser.GameObjects.Text[] = [];
  /** Температура внутри стойки и красное пятно жара на полу вокруг неё */
  private rackTemps: Phaser.GameObjects.Text[] = [];
  private rackHalos: Phaser.GameObjects.Rectangle[] = [];
  /** Круг действия кондиционера (при наведении, рядом и при расстановке) */
  private rangeGfx!: Phaser.GameObjects.Graphics;
  private hoverCooler = -1;
  private cables!: Phaser.GameObjects.Graphics;
  private paths: Point[][] = [];
  private night!: Phaser.GameObjects.Rectangle;
  private heatTint!: Phaser.GameObjects.Rectangle;
  private hover!: Phaser.GameObjects.Image;
  private hovered: { ri: number; si: number } | null = null;
  private tooltip!: Phaser.GameObjects.Text;
  private prompt!: Phaser.GameObjects.Text;
  private nearFrame!: Phaser.GameObjects.Rectangle;
  private laptopImg!: Phaser.GameObjects.Image;
  private envelope!: Phaser.GameObjects.Image;
  private envelopeText!: Phaser.GameObjects.Text;
  private packetBudget = 0;
  private animT = 0;
  private wasHot = false;

  // Режим расстановки.
  private placeGhost!: Phaser.GameObjects.Image;
  private placeFrame!: Phaser.GameObjects.Rectangle;

  // HUD
  private moneyText!: Phaser.GameObjects.Text;
  private flowText!: Phaser.GameObjects.Text;
  private loadBar!: Phaser.GameObjects.Graphics;
  private loadText!: Phaser.GameObjects.Text;
  private uptimeText!: Phaser.GameObjects.Text;
  private repBar!: Phaser.GameObjects.Graphics;
  private repText!: Phaser.GameObjects.Text;
  private clockText!: Phaser.GameObjects.Text;
  private clientsText!: Phaser.GameObjects.Text;
  private powerBar!: Phaser.GameObjects.Graphics;
  private powerText!: Phaser.GameObjects.Text;
  private supplyButton!: Phaser.GameObjects.Text;
  private tempText!: Phaser.GameObjects.Text;
  private heatText!: Phaser.GameObjects.Text;
  private coolText!: Phaser.GameObjects.Text;
  private shopCards: { id: ShopId; frame: Phaser.GameObjects.Rectangle }[] = [];
  private speedButtons: { speed: number; text: Phaser.GameObjects.Text }[] = [];
  private logLines: { text: string; kind: SimEventKind }[] = [];
  private logText: Phaser.GameObjects.Text[] = [];
  private gameOverShown = false;
  private startMode: GameStartData['mode'] = 'new';
  private wallObjs: Phaser.GameObjects.GameObject[] = [];
  private goalText!: Phaser.GameObjects.Text;
  private adviceText!: Phaser.GameObjects.Text;
  /** Клиент, которого персонаж сейчас «несёт» на другой сервер */
  private carrying: { id: number; name: string } | null = null;
  private carryText!: Phaser.GameObjects.Text;
  /** Всплывающий список клиентов сервера */
  private picker: Phaser.GameObjects.Container | null = null;
  private pickerItems: Phaser.GameObjects.GameObject[] = [];
  private pickerOpenedBy = -1;
  private eventText!: Phaser.GameObjects.Text;
  private pauseMenu: Phaser.GameObjects.Container | null = null;
  private pauseIndex = 0;
  private speedBeforePause = 1;

  constructor() {
    super('game');
  }

  init(data: GameStartData) {
    this.startMode = data?.mode ?? 'new';
  }

  create() {
    // Продолжить сохранённую игру или начать новую.
    let playerStart: Pos = PLAYER_START;
    let loaded: Simulation | null = null;
    if (this.startMode === 'continue') {
      const save = loadGame<SaveData>();
      if (save?.sim) loaded = Simulation.fromState(save.sim);
      if (loaded && save?.player) playerStart = save.player;
    }
    this.sim = loaded ?? new Simulation({ rack: START_RACK, cooler: START_COOLER });
    this.wallObjs = [];
    this.pauseMenu = null;
    this.selected = 'basic';
    this.speed = 1;
    this.placing = null;
    this.near = null;
    this.roomObjs = [];
    this.serverViews = [];
    this.coolerViews = [];
    this.rackLabels = [];
    this.shopCards = [];
    this.speedButtons = [];
    this.logLines = [];
    this.logText = [];
    this.hovered = null;
    this.gameOverShown = false;
    this.packetBudget = 0;
    this.animT = 0;
    this.wasHot = false;
    this.tweens.timeScale = 1;

    this.input.mouse?.disableContextMenu();

    this.drawRoom();
    this.cables = this.add.graphics().setDepth(1);
    this.rangeGfx = this.add.graphics().setDepth(1.6);
    this.hoverCooler = -1;
    this.night = this.add.rectangle(ROOM.x, ROOM.y, ROOM.w, ROOM.h, 0x0a1030, 0).setOrigin(0).setDepth(4);
    this.heatTint = this.add.rectangle(ROOM.x, ROOM.y, ROOM.w, ROOM.h, 0xff3020, 0).setOrigin(0).setDepth(4);
    this.hover = this.add.image(0, 0, 'slot-hover').setOrigin(0).setScale(PX).setDepth(7).setVisible(false);
    this.nearFrame = this.add.rectangle(0, 0, 10, 10).setOrigin(0).setStrokeStyle(2, 0x7cf0ff, 0.8).setDepth(7).setVisible(false);

    this.placeGhost = this.add.image(0, 0, 'rack').setOrigin(0.5, 1).setScale(PX).setAlpha(0.5).setDepth(7).setVisible(false);
    this.placeFrame = this.add.rectangle(0, 0, 10, 10).setOrigin(0).setDepth(7).setVisible(false);

    this.drawDesk();
    this.drawWall();
    this.player = new Player(this, playerStart.x, playerStart.y, (x, y) => this.canStand(x, y));

    this.drawHud();
    this.drawSide();
    this.drawPanel();

    this.tooltip = this.text(0, 0, '', 8, COLORS.text)
      .setDepth(20)
      .setBackgroundColor('#0b0d12')
      .setPadding(6, 6, 6, 6)
      .setVisible(false);
    this.prompt = this.text(0, 0, '', 8, COLORS.text)
      .setDepth(19)
      .setBackgroundColor('#0b0d12')
      .setPadding(6, 6, 6, 6)
      .setOrigin(0.5, 1)
      .setVisible(false);

    this.carrying = null;
    this.picker = null;
    this.pickerItems = [];
    this.carryText = this.text(0, 0, '', 8, COLORS.accent)
      .setOrigin(0.5, 1)
      .setDepth(19)
      .setBackgroundColor('#0b0d12')
      .setPadding(4, 3, 4, 3)
      .setVisible(false);

    this.laptop = new Laptop(
      this,
      () => this.sim,
      (text, kind) => this.log(text, kind === 'good' ? 'contract-ok' : 'info'),
    );

    const kb = this.input.keyboard!;
    const keys = ['ONE', 'TWO', 'THREE', 'FOUR', 'FIVE'];
    SHOP.forEach((id, i) => kb.on(`keydown-${keys[i]}`, () => !this.pauseMenu && this.select(id)));
    kb.on('keydown-E', () => !this.pauseMenu && this.interact());
    kb.on('keydown-ESC', () => this.escape());
    kb.on('keydown-SPACE', () => !this.pauseMenu && this.setSpeed(this.speed === 0 ? 1 : 0));
    kb.on('keydown-UP', () => this.movePause(-1));
    kb.on('keydown-DOWN', () => this.movePause(1));
    kb.on('keydown-ENTER', () => this.confirmPause());

    // Клавиши персонажа захватываются глобально — отпускаем их, когда уходим из игры.
    this.events.once('shutdown', () => {
      this.input.keyboard?.removeAllKeys(true);
      this.input.keyboard?.clearCaptures();
    });

    this.input.on('pointermove', (p: Phaser.Input.Pointer) => this.updatePlacement(p));
    this.input.on('pointerdown', (p: Phaser.Input.Pointer, over: Phaser.GameObjects.GameObject[]) => this.onScenePointerDown(p, over));
    // Клик мимо списка клиентов закрывает его.
    this.input.on('pointerdown', (_p: Phaser.Input.Pointer, over: Phaser.GameObjects.GameObject[]) => {
      if (_p.downTime === this.pickerOpenedBy) return;
      if (this.picker && !over.some((o) => this.pickerItems.includes(o))) this.closePicker();
    });

    this.rebuildRoom();
    if (loaded) {
      this.log(`С возвращением! День ${this.sim.day}`, 'info');
    } else {
      this.log('Подойди к столу: там почта', 'mail');
      this.log('Клик/тап или WASD — ходить, E — действие', 'info');
    }
  }

  update(_time: number, deltaMs: number) {
    const realDt = Math.min(deltaMs, 100) / 1000;
    const dt = realDt * this.speed;
    this.animT += dt;
    this.sim.step(dt);
    if (!this.sim.gameOver) {
      this.player.update(realDt, dt, this.laptop.isOpen || this.placing !== null || this.pauseMenu !== null);
    }
    this.laptop.update(realDt);

    let rebuild = false;
    for (const e of this.sim.drainEvents()) {
      this.log(e.text, e.kind);
      if (e.kind === 'warning' || e.kind === 'info') rebuild = true;
      if (e.kind === 'new-day') this.save();
      if (e.kind === 'goal') this.floatText(this.player.x, this.player.y - 60, e.text, COLORS.good);
    }
    if (rebuild) this.rebuildRoom();

    const hot = this.sim.temperature > BALANCE.throttleFrom;
    if (hot && !this.wasHot) this.log('Жарко! Серверы сбрасывают частоты', 'warning');
    this.wasHot = hot;

    this.updateNear();
    this.updateCarry();
    this.spawnPackets(dt);
    this.updateServers(dt);
    this.updateCoolers(dt);
    this.updateDesk();
    this.updateHud();
    if (this.hovered && !this.placing && !this.picker) this.showTooltip(this.slotTooltip(this.hovered.ri, this.hovered.si));

    if (this.sim.gameOver && !this.gameOverShown) this.showGameOver();
  }

  // ---------- Сохранение, пауза, конец ----------

  private save() {
    if (this.sim.gameOver) return;
    const data: SaveData = { sim: this.sim.toState(), player: { x: this.player.x, y: this.player.y } };
    saveGame(data);
  }

  /** Esc (или кнопка «меню»): закрыть то, что открыто, иначе пауза. */
  private escape() {
    if (this.picker) this.closePicker();
    else if (this.carrying) this.dropCarry('Клиент остался на месте');
    else if (this.laptop.isOpen) this.laptop.close();
    else if (this.placing) this.setPlacing(null);
    else this.togglePause();
  }

  private togglePause() {
    if (this.sim.gameOver) return;
    if (this.pauseMenu) {
      this.closePause();
      return;
    }
    this.speedBeforePause = this.speed || 1;
    this.setSpeed(0);
    this.hideTooltip();
    const items = ['Продолжить', 'Сохранить и выйти в меню', 'Закончить год досрочно'];
    const c = this.add.container(0, 0).setDepth(45);
    c.add(this.add.rectangle(0, 0, GAME_W, GAME_H, 0x000000, 0.6).setOrigin(0).setInteractive());
    c.add(this.add.rectangle(GAME_W / 2 - 170, 150, 340, 220, 0x141821).setOrigin(0).setStrokeStyle(2, 0x7cf0ff));
    c.add(this.text(GAME_W / 2, 176, 'ПАУЗА', 16, COLORS.accent).setOrigin(0.5, 0));
    items.forEach((label, i) => {
      const t = this.text(GAME_W / 2, 230 + i * 40, label, 8, COLORS.text)
        .setOrigin(0.5, 0)
        .setPadding(10, 8, 10, 8)
        .setInteractive({ useHandCursor: true });
      t.on('pointerover', () => {
        this.pauseIndex = i;
        this.drawPauseSelection();
      });
      t.on('pointerdown', () => {
        this.pauseIndex = i;
        this.confirmPause();
      });
      t.setData('pauseItem', i);
      c.add(t);
    });
    c.add(this.text(GAME_W / 2, 346, 'Игра сохраняется каждое утро', 8, COLORS.faint).setOrigin(0.5, 0));
    this.pauseMenu = c;
    this.pauseIndex = 0;
    this.drawPauseSelection();
  }

  private drawPauseSelection() {
    if (!this.pauseMenu) return;
    for (const o of this.pauseMenu.list) {
      const t = o as Phaser.GameObjects.Text;
      const i = t.getData?.('pauseItem');
      if (i === undefined) continue;
      const sel = i === this.pauseIndex;
      t.setBackgroundColor(sel ? '#1f3f7a' : '#141821').setColor(sel ? COLORS.text : COLORS.dim);
    }
  }

  private movePause(d: number) {
    if (!this.pauseMenu) return;
    this.pauseIndex = (this.pauseIndex + d + 3) % 3;
    this.drawPauseSelection();
  }

  private closePause() {
    this.pauseMenu?.destroy();
    this.pauseMenu = null;
    this.setSpeed(this.speedBeforePause);
  }

  private confirmPause() {
    if (!this.pauseMenu) return;
    const i = this.pauseIndex;
    if (i === 0) {
      this.closePause();
    } else if (i === 1) {
      this.save();
      this.tweens.resumeAll();
      this.scene.start('menu');
    } else {
      this.closePause();
      this.sim.surrender();
    }
  }

  // ---------- Комната ----------

  private drawRoom() {
    for (let x = ROOM.x; x < ROOM.x + ROOM.w; x += 16 * PX) {
      for (let y = ROOM.y; y < ROOM.y + ROOM.h; y += 16 * PX) {
        this.add.image(x, y, 'floor').setOrigin(0).setScale(PX).setDepth(0);
      }
    }
    const g = this.add.graphics().setDepth(0);
    g.fillStyle(0x0b0d12).fillRect(ROOM.x - 6, ROOM.y, 6, ROOM.h);
    g.fillStyle(0x0b0d12).fillRect(ROOM.x, ROOM.y + ROOM.h, ROOM.w, 6);

    this.add.image(CLOUD.x, CLOUD.y, 'cloud').setScale(PX).setDepth(3);
    this.text(CLOUD.x, CLOUD.y + 22, 'ИНТЕРНЕТ', 8, COLORS.dim).setOrigin(0.5, 0).setDepth(3);
  }

  /** Правая граница открытой части комнаты. */
  private roomRight(): number {
    return this.sim.roomTier > 0 ? ROOM.x + ROOM.w : WALL_X;
  }

  /** Стена и штриховка закрытой части (пока серверную не расширили). */
  private drawWall() {
    this.wallObjs.forEach((o) => o.destroy());
    this.wallObjs = [];
    if (this.sim.roomTier > 0) return;
    for (let x = WALL_X + 12; x < ROOM.x + ROOM.w; x += 16 * PX) {
      for (let y = ROOM.y; y < ROOM.y + ROOM.h; y += 16 * PX) {
        this.wallObjs.push(this.add.image(x, y, 'locked').setOrigin(0).setScale(PX).setDepth(0.5));
      }
    }
    for (let y = ROOM.y; y < ROOM.y + ROOM.h; y += 16 * PX) {
      this.wallObjs.push(this.add.image(WALL_X, y, 'wall').setOrigin(0).setScale(PX).setDepth(0.6));
    }
    const cx = (WALL_X + 12 + ROOM.x + ROOM.w) / 2;
    this.wallObjs.push(
      this.text(cx, ROOM.y + ROOM.h / 2, `ЗАКРЫТО\n\nПодойди к стене и нажми E,\nчтобы расширить серверную\nза $${BALANCE.expansionCost}`, 8, COLORS.faint)
        .setOrigin(0.5)
        .setAlign('center')
        .setDepth(0.7),
    );
  }

  private drawDesk() {
    const d = depthOf(DESK.y);
    this.add.image(DESK.x, DESK.y, 'desk').setOrigin(0.5, 1).setScale(PX).setDepth(d);
    // Ноутбук стоит на столешнице.
    this.laptopImg = this.add
      .image(DESK.x - 18, DESK.y - SIZE.desk.h + 8 * PX + 2, 'laptop')
      .setOrigin(0.5, 1)
      .setScale(PX)
      .setDepth(d + 0.0001);
    this.envelope = this.add.image(DESK.x - 18, 0, 'envelope').setOrigin(0.5, 1).setScale(PX).setDepth(9).setVisible(false);
    this.envelopeText = this.text(DESK.x - 2, 0, '', 8, COLORS.warn).setOrigin(0, 1).setDepth(9).setVisible(false);
  }

  private updateDesk() {
    const n = this.sim.offers.length;
    const blink = Math.floor(this.time.now / 400) % 2 === 0;
    this.laptopImg.setTexture(n > 0 && blink ? 'laptop-mail' : 'laptop');
    const by = DESK.y - SIZE.desk.h - 8 + Math.sin(this.time.now / 250) * 3;
    this.envelope.setVisible(n > 0).setY(by);
    this.envelopeText.setVisible(n > 0).setY(by - 2).setText(`${n}`);
  }

  /** Все препятствия на полу: стойки, кондиционеры, стол. */
  private footprints(): Rect[] {
    return [
      ...this.sim.rackPos.map((p) => footRect('rack', p)),
      ...this.sim.coolers.map((c) => footRect('cooler', c.pos)),
      footRect('desk', DESK),
    ];
  }

  private canStand(x: number, y: number): boolean {
    if (x < ROOM.x + 12 || x > this.roomRight() - 12 || y < ROOM.y + 30 || y > ROOM.y + ROOM.h - 2) return false;
    const feet: Rect = { x: x - 9, y: y - 6, w: 18, h: 6 };
    return !this.footprints().some((r) => overlap(feet, r));
  }

  private rackPath(ri: number): Point[] {
    const p = this.sim.rackPos[ri];
    const top = p.y - SIZE.rack.h;
    const tray = top - 36; // выше подписи стойки, чтобы кабель её не перечёркивал
    return [CLOUD_OUT, { x: TRAY_X, y: CLOUD_OUT.y }, { x: TRAY_X, y: tray }, { x: p.x, y: tray }, { x: p.x, y: top }];
  }

  private track<T extends Phaser.GameObjects.GameObject>(o: T): T {
    this.roomObjs.push(o);
    return o;
  }

  /** Перерисовать стойки, серверы и кондиционеры по состоянию симуляции. */
  private rebuildRoom() {
    this.tweens.killTweensOf(this.roomObjs);
    this.roomObjs.forEach((o) => o.destroy());
    this.roomObjs = [];
    this.serverViews = [];
    this.coolerViews = [];
    this.rackLabels = [];
    this.rackTemps = [];
    this.rackHalos = [];
    this.paths = [];
    this.cables.clear();
    this.cables.lineStyle(PX, 0x1f6f8b);

    const sim = this.sim;

    sim.racks.forEach((rack, ri) => {
      const pos = sim.rackPos[ri];
      const r = objRect('rack', pos);
      const d = depthOf(pos.y);

      const path = this.rackPath(ri);
      this.paths.push(path);
      this.cables.beginPath();
      this.cables.moveTo(path[0].x, path[0].y);
      for (const p of path.slice(1)) this.cables.lineTo(p.x, p.y);
      this.cables.strokePath();

      this.track(this.add.image(r.x, r.y, 'rack').setOrigin(0).setScale(PX).setDepth(d));

      rack.forEach((server, si) => {
        const x = r.x + 2 * PX;
        const y = r.y + (SLOT_Y0 + si * SLOT_STEP) * PX;

        if (server) {
          const img = this.track(this.add.image(x, y, `server-${server.type}`).setOrigin(0).setScale(PX).setDepth(d + 0.0001));
          if (server.online) {
            const led = this.track(
              this.add.image(x + 2 * PX, y + 2 * PX, 'led-green').setOrigin(0).setScale(PX).setDepth(d + 0.0003),
            );
            // Полоска загрузки в щели под сервером: длина = нагрузка, цвет = как лампочка.
            const bar = this.track(
              this.add
                .rectangle(x, y + SERVER_H * PX, 0, PX - 1, 0x3ef07a)
                .setOrigin(0)
                .setDepth(d + 0.0003),
            );
            this.serverViews.push({ server, rack: ri, led, bar, phase: Math.random(), x: x + SERVER_W * PX, y });
            if (server.broken) img.setAlpha(0.7);
            else if (sim.shed[server.id]) img.setAlpha(0.45);
          } else {
            img.setAlpha(0.35);
          }
          const markKey = !server.online ? 'slot-pending' : server.broken ? 'slot-remove' : null;
          if (markKey) {
            const mark = this.track(this.add.image(x, y, markKey).setOrigin(0).setScale(PX).setDepth(d + 0.0002));
            this.tweens.add({ targets: mark, alpha: 0.2, duration: 400, yoyo: true, repeat: -1 });
          }
        }

        const zone = this.track(
          this.add.zone(x, y, SERVER_W * PX, SERVER_H * PX).setOrigin(0).setInteractive({ useHandCursor: true }),
        );
        zone.on('pointerover', () => {
          if (this.placing || this.laptop.isOpen) return;
          this.hovered = { ri, si };
          this.hover.setPosition(x, y).setVisible(true);
          this.showTooltip(this.slotTooltip(ri, si));
        });
        zone.on('pointerout', () => {
          this.hovered = null;
          this.hover.setVisible(false);
          this.hideTooltip();
        });
        zone.on('pointerdown', (p: Phaser.Input.Pointer) => this.onSlotClick(p, ri, si));
      });

      const label = this.track(
        this.text(pos.x, r.y - 28, '', 8, COLORS.dim).setOrigin(0.5, 0).setAlign('center').setDepth(3),
      );
      this.rackLabels.push(label);

      // Своя температура стойки: цифра внизу стойки и пятно жара на полу.
      this.rackTemps.push(
        this.track(
          this.text(pos.x, r.y + (SLOT_Y0 + 6 * SLOT_STEP) * PX + 1, '', 8, COLORS.dim)
            .setOrigin(0.5, 0)
            .setDepth(d + 0.0004),
        ),
      );
      this.rackHalos.push(
        this.track(this.add.rectangle(pos.x, pos.y - 20, r.w + 40, 70, 0xff3020, 0).setDepth(1.5)),
      );
    });

    sim.coolers.forEach((c, ci) => {
      const r = objRect('cooler', c.pos);
      const d = depthOf(c.pos.y);
      const img = this.track(
        this.add.image(r.x, r.y, 'cooler-0').setOrigin(0).setScale(PX).setDepth(d).setInteractive({ useHandCursor: true }),
      );
      const led = this.track(this.add.image(r.x + 16 * PX, r.y + 21 * PX, 'led-green').setOrigin(0).setScale(PX).setDepth(d + 0.0001));
      this.coolerViews.push({ img, led, x: c.pos.x, y: r.y + 14 * PX });
      img.on('pointerover', () => {
        if (this.placing || this.laptop.isOpen) return;
        this.hoverCooler = ci;
        this.showTooltip(this.coolerTooltip(ci));
      });
      img.on('pointerout', () => {
        this.hoverCooler = -1;
        this.hideTooltip();
      });
      img.on('pointerdown', (p: Phaser.Input.Pointer) => {
        if (this.placing || this.laptop.isOpen || this.sim.gameOver) return;
        if (!p.rightButtonDown()) {
          // Клик/тап: подойти и почистить фильтр.
          if (!this.player.busy) this.walkToObject('cooler', ci, () => this.startClean(ci));
          return;
        }
        if (!this.reachable('cooler', ci)) {
          this.floatText(p.worldX, p.worldY, 'Подойди ближе', COLORS.dim);
          return;
        }
        if (this.player.busy) return;
        if (this.sim.sellCooler(ci)) {
          this.floatText(p.worldX, p.worldY, `+$${BALANCE.coolerCost * BALANCE.sellRefund}`, COLORS.good);
          this.hideTooltip();
          this.rebuildRoom();
        }
      });
    });

    this.updateRackLabels();

    // Зоны пересозданы без события pointerout, поэтому проверим, остался ли курсор над слотом.
    if (this.hovered) {
      const p = this.input.activePointer;
      const r = objRect('rack', sim.rackPos[this.hovered.ri]);
      const x = r.x + 2 * PX;
      const y = r.y + (SLOT_Y0 + this.hovered.si * SLOT_STEP) * PX;
      const inside = p.worldX >= x && p.worldX < x + SERVER_W * PX && p.worldY >= y && p.worldY < y + SERVER_H * PX;
      if (!inside) {
        this.hovered = null;
        this.hover.setVisible(false);
        this.hideTooltip();
      }
    }
  }

  private updateRackLabels() {
    this.rackLabels.forEach((label, ri) => {
      const cap = this.sim.rackCapacity(ri);
      const pw = this.sim.rackPower(ri);
      const pool = this.sim.rackHasLB(ri);
      label.setText(`${pool ? 'ПУЛ ' : ''}${cap} rps\n${pw}/${BALANCE.rackPowerLimit} кВт`);
      label.setColor(pw >= BALANCE.rackPowerLimit ? COLORS.warn : pool ? COLORS.accent : cap > 0 ? COLORS.dim : COLORS.faint);
    });
  }

  // ---------- Взаимодействие ----------

  private posOf(kind: Kind, index: number): Pos {
    if (kind === 'wall') return WALL_POS;
    return kind === 'rack' ? this.sim.rackPos[index] : kind === 'cooler' ? this.sim.coolers[index].pos : DESK;
  }

  private updateNear() {
    let best: Near | null = null;
    let bestD: number = BALANCE.reach;
    const check = (kind: Kind, index: number) => {
      // Расстояние от ног до «следа» объекта на полу: подойти можно с любой стороны.
      const f = footRect(kind, this.posOf(kind, index));
      const dx = Math.max(f.x - this.player.x, 0, this.player.x - (f.x + f.w));
      const dy = Math.max(f.y - this.player.y, 0, this.player.y - 6 - (f.y + f.h));
      const d = Math.hypot(dx, dy);
      if (d <= bestD) {
        bestD = d;
        best = { kind, index };
      }
    };
    this.sim.racks.forEach((_, i) => check('rack', i));
    this.sim.coolers.forEach((_, i) => check('cooler', i));
    check('desk', 0);
    if (this.sim.roomTier === 0) check('wall', 0);
    this.near = best;

    if (!best || this.laptop.isOpen || this.placing || this.sim.gameOver) {
      this.nearFrame.setVisible(false);
      this.prompt.setVisible(false);
      return;
    }
    const near: Near = best;
    const pos = this.posOf(near.kind, near.index);
    const r = objRect(near.kind, pos);
    this.nearFrame.setPosition(r.x - 4, r.y - 4).setSize(r.w + 8, r.h + 8).setVisible(true);

    if (this.player.busy) {
      this.prompt.setVisible(false);
      return;
    }
    const text = this.promptText(near);
    if (this.prompt.text !== text) this.prompt.setText(text);
    const pw = this.prompt.width;
    const ph = this.prompt.height;
    let px: number;
    let py: number;
    if (near.kind === 'rack' || near.kind === 'cooler') {
      // Сбоку от объекта, чтобы не закрывать его и подпись над ним.
      const right = r.x + r.w + 10 + pw / 2;
      px = right + pw / 2 <= this.roomRight() - 4 ? right : r.x - 10 - pw / 2;
      py = r.y + ph + 8;
    } else if (near.kind === 'wall') {
      px = WALL_X - pw / 2 - 8;
      py = this.player.y - 60;
    } else {
      px = pos.x;
      py = r.y - 6;
    }
    px = Phaser.Math.Clamp(px, ROOM.x + pw / 2, GAME_W - pw / 2 - 4);
    this.prompt.setPosition(px, Math.max(HUD_H + ph + 44, py)).setVisible(true);
  }

  private promptText(n: Near): string {
    const sim = this.sim;
    if (n.kind === 'wall') {
      return `СТЕНА\nE — снести и расширить\nсерверную за $${BALANCE.expansionCost}`;
    }
    if (n.kind === 'desk') {
      const k = sim.offers.length;
      return `НОУТБУК: ${k > 0 ? `новых писем ${k}` : 'писем нет'}\nE — открыть почту`;
    }
    if (n.kind === 'cooler') {
      const c = sim.coolers[n.index];
      const dust = Math.round(c.dust * 100);
      return `КОНДИЦИОНЕР: пыль ${dust}%\nE — почистить фильтр\nПКМ — продать`;
    }
    const rack = sim.racks[n.index];
    const broken = rack.findIndex((s) => s?.broken);
    const free = rack.findIndex((s) => !s);
    const t = SERVER_TYPES[this.selected];
    const action =
      broken >= 0
        ? `E — починить за $${sim.repairCost(rack[broken]!)}`
        : free >= 0
          ? `E — поставить ${t.name} $${t.cost}`
          : 'Стойка заполнена';
    if (this.carrying) return `СТОЙКА ${n.index + 1}\nЛКМ по серверу — переселить\nсюда ${this.carrying.name}\nПКМ / Esc — отмена`;
    return `СТОЙКА ${n.index + 1}\n${action}\nЛКМ по серверу — взять клиента\nПКМ — снять сервер`;
  }

  private isNear(kind: Kind, index: number) {
    return this.near?.kind === kind && this.near.index === index;
  }

  /** Клавиша E: главное действие с тем, что рядом. */
  private interact() {
    if (this.laptop.isOpen) {
      this.laptop.close();
      return;
    }
    if (!this.near || this.player.busy || this.placing || this.sim.gameOver) return;
    const n = this.near;
    if (n.kind === 'desk') {
      this.hideTooltip();
      this.laptop.open();
      return;
    }
    if (n.kind === 'wall') {
      const err = this.sim.expandRoom();
      if (err) {
        this.floatText(this.player.x, this.player.y - 60, BUY_ERROR_TEXT[err], COLORS.bad);
        return;
      }
      this.cameras.main.shake(300, 0.006);
      this.drawWall();
      this.rebuildRoom();
      return;
    }
    if (n.kind === 'cooler') {
      this.startClean(n.index);
      return;
    }
    const rack = this.sim.racks[n.index];
    const broken = rack.findIndex((s) => s?.broken);
    if (broken >= 0) {
      this.startRepair(n.index, broken, this.player.x, this.player.y - 50);
      return;
    }
    const free = rack.findIndex((s) => !s);
    if (free >= 0) this.startInstall(n.index, free, this.player.x, this.player.y - 50);
  }

  private startClean(index: number) {
    if (this.player.busy || this.sim.gameOver) return;
    this.player.startWork(BALANCE.cleanSec, 'чищу', () => {
      this.sim.cleanCooler(index);
      this.log('Фильтр кондиционера чистый', 'info');
    });
  }

  // ---------- Ход по клику/тапу ----------

  /** Расстояние от точки до «следа» объекта — та же мерка, что у подсветки «рядом». */
  private distTo(kind: Kind, index: number, x = this.player.x, y = this.player.y) {
    const f = footRect(kind, this.posOf(kind, index));
    const dx = Math.max(f.x - x, 0, x - (f.x + f.w));
    const dy = Math.max(f.y - y, 0, y - 6 - (f.y + f.h));
    return Math.hypot(dx, dy);
  }

  /** Дотягивается ли персонаж до объекта отсюда. */
  private reachable(kind: Kind, index: number) {
    return this.distTo(kind, index) <= BALANCE.reach;
  }

  private pathOptions() {
    return {
      canStand: (x: number, y: number) => this.canStand(x, y),
      bounds: { x0: ROOM.x + 12, y0: ROOM.y + 30, x1: this.roomRight() - 12, y1: ROOM.y + ROOM.h - 2 },
    };
  }

  /** Идти в точку комнаты (если в неё не встать — к ближайшему месту рядом). */
  private walkToPoint(x: number, y: number) {
    const path = findPath({ x: this.player.x, y: this.player.y }, { x, y }, this.pathOptions());
    if (!path) {
      this.floatText(x, y, 'Туда не пройти', COLORS.dim);
      return;
    }
    this.walkMark(path.length ? path[path.length - 1].x : x, path.length ? path[path.length - 1].y : y);
    this.player.walk(path);
  }

  /** Подойти к объекту и, если дотянулись, сделать дело. */
  private walkToObject(kind: Kind, index: number, then?: () => void) {
    if (this.reachable(kind, index)) {
      this.player.stopWalking();
      then?.();
      return;
    }
    const f = footRect(kind, this.posOf(kind, index));
    const target = { x: f.x + f.w / 2, y: Math.min(f.y + f.h + 10, ROOM.y + ROOM.h - 4) };
    const path = findPath({ x: this.player.x, y: this.player.y }, target, {
      ...this.pathOptions(),
      isGoal: (x, y) => this.distTo(kind, index, x, y) <= BALANCE.reach - 4,
    });
    if (!path) {
      this.floatText(target.x, target.y - 20, 'Не подойти', COLORS.dim);
      return;
    }
    if (path.length) this.walkMark(path[path.length - 1].x, path[path.length - 1].y);
    this.player.walk(path, () => {
      if (this.reachable(kind, index)) then?.();
    });
  }

  /** Отметка на полу: куда идёт персонаж. */
  private walkMark(x: number, y: number) {
    const m = this.add.ellipse(x, y - 2, 18, 8).setStrokeStyle(2, 0x7cf0ff).setDepth(1.9);
    this.tweens.add({ targets: m, scaleX: 1.6, scaleY: 1.6, alpha: 0, duration: 450, onComplete: () => m.destroy() });
  }

  /** Что стоит в этой точке комнаты (для клика по столу, стойке, стене). */
  private objectAt(x: number, y: number): Near | null {
    const inside = (r: Rect) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h;
    for (let i = 0; i < this.sim.racks.length; i++) if (inside(objRect('rack', this.sim.rackPos[i]))) return { kind: 'rack', index: i };
    for (let i = 0; i < this.sim.coolers.length; i++) if (inside(objRect('cooler', this.sim.coolers[i].pos))) return { kind: 'cooler', index: i };
    if (inside(objRect('desk', DESK))) return { kind: 'desk', index: 0 };
    if (this.sim.roomTier === 0 && x >= WALL_X - 4) return { kind: 'wall', index: 0 };
    return null;
  }

  private startInstall(ri: number, si: number, fx: number, fy: number) {
    const t = SERVER_TYPES[this.selected];
    const err = this.sim.buyServer(this.selected, ri, si);
    if (err) {
      this.floatText(fx, fy, BUY_ERROR_TEXT[err], COLORS.bad);
      return;
    }
    this.floatText(fx, fy, `-$${t.cost}`, COLORS.warn);
    this.rebuildRoom();
    this.player.startWork(BALANCE.installSec, 'ставлю', () => {
      this.sim.installServer(ri, si);
      this.log(`${t.name} установлен`, 'info');
      this.rebuildRoom();
    });
  }

  private startRepair(ri: number, si: number, fx: number, fy: number) {
    const s = this.sim.racks[ri][si]!;
    const err = this.sim.payRepair(ri, si);
    if (err) {
      this.floatText(fx, fy, BUY_ERROR_TEXT[err], COLORS.bad);
      return;
    }
    this.floatText(fx, fy, `-$${this.sim.repairCost(s)}`, COLORS.warn);
    this.player.startWork(BALANCE.repairSec, 'чиню', () => {
      this.sim.repairServer(ri, si);
      this.log(`${SERVER_TYPES[s.type].name} починен`, 'info');
      this.rebuildRoom();
    });
  }

  private startRemove(ri: number, si: number) {
    const s = this.sim.racks[ri][si]!;
    this.player.startWork(BALANCE.removeSec, 'снимаю', () => {
      const price = this.sim.sellPrice(s);
      if (this.sim.sellServer(ri, si)) {
        this.floatText(this.player.x, this.player.y - 50, `+$${price}`, COLORS.good);
        this.log(`${SERVER_TYPES[s.type].name} снят и продан`, 'info');
      }
      this.rebuildRoom();
    });
  }

  private slotTooltip(ri: number, si: number): string {
    const s = this.sim.racks[ri][si];
    const far = this.isNear('rack', ri) ? '' : '\n(подойди к стойке)';
    if (!s) {
      const t = SERVER_TYPES[this.selected];
      return `Пустой слот\nЛКМ — поставить ${t.name} за $${t.cost} (${t.power} кВт)${far}`;
    }
    const t = SERVER_TYPES[s.type];
    if (!s.online) return `${t.name}: ставим…`;
    if (s.broken) {
      return `${t.name}: СГОРЕЛ\nЛКМ — починить за $${this.sim.repairCost(s)}\nПКМ — продать за $${this.sim.sellPrice(s)}${far}`;
    }
    const clients = this.sim.clientsOf(ri, s.id);
    const list = clients.length
      ? clients
          .slice(0, 4)
          .map((c) => `· ${c.name} ${c.now.toFixed(0)} rps${c.served < 0.999 ? ' (теряет)' : ''}`)
          .join('\n') + (clients.length > 4 ? `\n· и ещё ${clients.length - 4}` : '')
      : '· пусто';
    const off = this.sim.shed[s.id] ? '\nВЫКЛЮЧЕН: не хватает питания' : '';
    if (t.isLB) {
      const cap = this.sim.rackCapacity(ri);
      const { load } = this.sim.rackServed(ri);
      const redOk = clients.filter((c) => c.redundant).every((c) => c.redundancyOk);
      return `Балансировщик: пул стойки\n${load.toFixed(0)} / ${cap} rps (лимит ${BALANCE.lbCapacity})\nРезерв N+1: ${redOk ? 'есть' : 'НЕТ'}\nКлиенты пула:\n${list}\n${this.carrying ? `ЛКМ — переселить в пул ${this.carrying.name}` : 'ЛКМ — взять клиента, ПКМ — снять'}${far}`;
    }
    const wear = Math.round((s.stress / BALANCE.stressMax) * 100);
    const pool = this.sim.rackHasLB(ri) ? ' (в пуле)' : '';
    const act = this.carrying
      ? `ЛКМ — переселить сюда ${this.carrying.name}`
      : `ЛКМ — взять клиента, чтобы переселить\nПКМ — снять и продать за $${this.sim.sellPrice(s)}`;
    return `${t.name}${pool}: ${t.capacity} rps, ${t.power} кВт\nНагрузка ${Math.round((this.sim.serverLoad[s.id] ?? 0) * 100)}%, износ ${wear}%${off}\nКлиенты:\n${list}\n${act}${far}`;
  }

  private coolerTooltip(ci: number): string {
    const c = this.sim.coolers[ci];
    if (!c) return '';
    const eff = this.sim.coolerEfficiency(c);
    const shares = this.sim.coolerShares(ci);
    const who = shares.length
      ? shares.map((x) => `· стойка ${x.rack + 1}: ${x.kw.toFixed(1)} кВт`).join('\n')
      : '· никого: стоек в радиусе нет!';
    return `Кондиционер: ${(BALANCE.coolerPower * eff).toFixed(1)} из ${BALANCE.coolerPower} кВт\nПыль: ${Math.round(c.dust * 100)}% (чисти клавишей E)\nОхлаждает (ближним больше):\n${who}`;
  }

  private onSlotClick(p: Phaser.Input.Pointer, ri: number, si: number) {
    if (this.placing || this.laptop.isOpen || this.sim.gameOver) return;
    if (this.player.busy) return;
    if (!this.reachable('rack', ri)) {
      // Далеко: подойти. Левый клик/тап выполнится по прибытии, правый (снять сервер) — нет.
      const left = !p.rightButtonDown();
      this.walkToObject('rack', ri, left ? () => this.onSlotClick(p, ri, si) : undefined);
      return;
    }
    const server = this.sim.racks[ri][si];

    if (p.rightButtonDown()) {
      if (this.carrying) {
        this.dropCarry('Клиент остался на месте');
        return;
      }
      if (server?.online) this.startRemove(ri, si);
      return;
    }
    if (server?.broken) {
      this.startRepair(ri, si, p.worldX, p.worldY);
      return;
    }
    if (!server) {
      this.startInstall(ri, si, p.worldX, p.worldY);
      return;
    }
    if (!this.sim.isWorking(server)) return;

    // Переселение клиентов руками: взять с одного сервера, отнести на другой.
    if (this.carrying) {
      const c = this.carrying;
      this.player.startWork(BALANCE.moveSec, 'переношу', () => {
        const err = this.sim.moveContract(c.id, ri, server.id);
        if (err) this.floatText(this.player.x, this.player.y - 60, err, COLORS.bad);
        this.dropCarry(null);
        this.rebuildRoom();
      });
      return;
    }
    const list = this.sim.movableClients(ri, server.id);
    if (list.length === 0) {
      this.floatText(p.worldX, p.worldY, 'Тут нет клиентов', COLORS.dim);
      return;
    }
    if (list.length === 1) {
      this.pickClient(list[0].id, list[0].name);
      return;
    }
    this.openPicker(list, p.worldX, p.worldY);
    this.pickerOpenedBy = p.downTime; // тот же клик не должен сразу закрыть список
  }

  private pickClient(id: number, name: string) {
    this.closePicker();
    this.carrying = { id, name };
    this.log(`Несёшь ${name}: кликни по другому серверу`, 'info');
  }

  /** Список клиентов сервера: игрок сам выбирает, кого нести. */
  private openPicker(list: { id: number; name: string; now: number; served: number; pinned?: boolean }[], x: number, y: number) {
    this.closePicker();
    this.hideTooltip();
    const c = this.add.container(0, 0).setDepth(30);
    const rows = list.slice(0, 8);
    const w = 340;
    const h = 46 + rows.length * 20;
    const px = Phaser.Math.Clamp(x + 12, ROOM.x, GAME_W - w - 4);
    const py = Phaser.Math.Clamp(y - h / 2, HUD_H + 4, PANEL_Y - h - 4);
    c.add(this.add.rectangle(px, py, w, h, 0x0b0d12).setOrigin(0).setStrokeStyle(2, 0x7cf0ff));
    c.add(this.text(px + 10, py + 8, 'Кого переселить?', 8, COLORS.accent));
    this.pickerItems = [];
    rows.forEach((k, i) => {
      const label = `${k.name} ${k.now.toFixed(0)} rps${k.served < 0.999 ? ' теряет' : ''}${k.pinned ? ' [закр.]' : ''}`;
      const t = this.text(px + 10, py + 26 + i * 20, label, 8, k.served < 0.999 ? COLORS.bad : COLORS.text)
        .setPadding(2, 2, 2, 2)
        .setInteractive({ useHandCursor: true });
      t.on('pointerover', () => t.setBackgroundColor('#1f3f7a'));
      t.on('pointerout', () => t.setBackgroundColor('#00000000'));
      t.on('pointerdown', (pp: Phaser.Input.Pointer) => {
        if (pp.rightButtonDown()) {
          if (this.sim.unpinContract(k.id)) this.floatText(pp.worldX, pp.worldY, 'Откреплён', COLORS.dim);
          this.closePicker();
          return;
        }
        this.pickClient(k.id, k.name);
      });
      c.add(t);
      this.pickerItems.push(t);
    });
    c.add(this.text(px + 10, py + h - 16, 'ПКМ по имени — открепить, Esc — отмена', 8, COLORS.faint));
    this.picker = c;
  }

  private closePicker() {
    this.picker?.destroy();
    this.picker = null;
    this.pickerItems = [];
  }

  /** Положить клиента обратно (отмена переноса). */
  private dropCarry(msg: string | null) {
    this.carrying = null;
    if (msg) this.floatText(this.player.x, this.player.y - 60, msg, COLORS.dim);
  }

  private updateCarry() {
    if (!this.carrying) {
      this.carryText.setVisible(false);
      return;
    }
    const c = this.sim.contracts.find((k) => k.id === this.carrying!.id);
    if (!c) {
      this.carrying = null;
      this.carryText.setVisible(false);
      return;
    }
    this.carryText
      .setText(`несу: ${c.name} ${c.now.toFixed(0)} rps`)
      .setPosition(this.player.x, this.player.y - 14 * PX - 22)
      .setVisible(true);
  }

  // ---------- Серверы ----------

  private updateServers(dt: number) {
    const t = this.sim.time;
    // Нагрузка пула для лампочки балансировщика: берём любого рабочего члена пула.
    const poolLoad = (rack: number) => {
      for (const s of this.sim.racks[rack]) if (s && s.type !== 'lb' && this.sim.serverLoad[s.id] !== undefined) return this.sim.serverLoad[s.id];
      return 0;
    };
    for (const v of this.serverViews) {
      const u = v.server.type === 'lb' ? poolLoad(v.rack) : (this.sim.serverLoad[v.server.id] ?? 0);
      if (v.server.broken) {
        v.led.setTexture('led-red');
      } else if (this.sim.shed[v.server.id]) {
        v.led.setTexture('led-off');
      } else {
        const color = u < 0.75 ? 'led-green' : u <= 1 ? 'led-yellow' : 'led-red';
        const hz = 1 + 6 * Math.min(u, 1.5);
        const on = Math.sin((t * hz + v.phase) * Math.PI * 2) > -0.3;
        v.led.setTexture(on ? color : 'led-off');
      }
      // Полоска загрузки (у балансировщика — загрузка пула).
      if (v.server.broken || this.sim.shed[v.server.id]) {
        v.bar.setSize(0, PX - 1);
      } else {
        const barColor = u < 0.75 ? 0x3ef07a : u <= 1 ? 0xffd23f : 0xff4d4d;
        v.bar.setSize(Math.max(PX, Math.min(1, u) * SERVER_W * PX), PX - 1).setFillStyle(barColor);
      }

      // Дым: чем ближе к поломке, тем гуще.
      if (dt <= 0) continue;
      const s = v.server;
      let rate = 0;
      if (s.broken) rate = 10;
      else if (s.stress > BALANCE.smokeFrom) {
        rate = 1 + (8 * (s.stress - BALANCE.smokeFrom)) / (BALANCE.stressMax - BALANCE.smokeFrom);
      }
      if (rate > 0 && Math.random() < rate * dt) this.smoke(v.x - Math.random() * 20, v.y, s.broken);
    }

    // Ночь в серверной и красноватый воздух, когда жарко.
    const h = this.sim.hour;
    const nf = (1 + Math.cos((h / 24) * Math.PI * 2)) / 2;
    this.night.setFillStyle(0x0a1030, (0.45 * Math.max(0, nf - 0.35)) / 0.65);
    this.heatTint.setFillStyle(0xff3020, 0);

    // Температура каждой стойки и пятно жара вокруг неё.
    this.rackTemps.forEach((t, ri) => {
      const temp = this.sim.rackTemp[ri] ?? BALANCE.ambientTemp;
      t.setText(`${temp.toFixed(0)}°C`).setColor(
        temp <= BALANCE.throttleFrom ? COLORS.dim : temp <= BALANCE.stressTemp ? COLORS.warn : COLORS.bad,
      );
      const k = Phaser.Math.Clamp((temp - 26) / 22, 0, 1);
      this.rackHalos[ri]?.setFillStyle(0xff3020, k * 0.4);
    });
    this.drawCoolerRange();

    this.updateRackLabels();
  }

  /** Круг действия кондиционера: при наведении, когда стоишь рядом, и при расстановке. */
  private drawCoolerRange() {
    const g = this.rangeGfx;
    g.clear();
    let pos: Pos | null = null;
    if (this.placing === 'cooler' && this.placeGhost.visible) {
      pos = { x: this.placeGhost.x, y: this.placeGhost.y };
    } else if (this.hoverCooler >= 0 && this.sim.coolers[this.hoverCooler]) {
      pos = this.sim.coolers[this.hoverCooler].pos;
    } else if (this.near?.kind === 'cooler' && this.sim.coolers[this.near.index]) {
      pos = this.sim.coolers[this.near.index].pos;
    }
    if (!pos) return;
    g.fillStyle(0x9fd8ff, 0.06).fillCircle(pos.x, pos.y - 20, BALANCE.coolerRadius);
    g.lineStyle(2, 0x9fd8ff, 0.5).strokeCircle(pos.x, pos.y - 20, BALANCE.coolerRadius);
  }

  private smoke(x: number, y: number, dark: boolean) {
    const p = this.add
      .image(x, y, dark ? 'smoke-dark' : 'smoke')
      .setScale(PX)
      .setDepth(8)
      .setAlpha(0.9);
    this.tweens.add({
      targets: p,
      x: x + Phaser.Math.Between(-10, 14),
      y: y - Phaser.Math.Between(30, 55),
      alpha: 0,
      scale: PX * 2,
      duration: 1200,
      onComplete: () => p.destroy(),
    });
  }

  // ---------- Кондиционеры ----------

  private updateCoolers(dt: number) {
    // Лампочка кондиционера красная, если хоть одной его стойке не хватает холода.
    const short = (ci: number) =>
      this.sim.coolerShares(ci).some((x) => (this.sim.rackHeat[x.rack] ?? 0) > (this.sim.rackCool[x.rack] ?? 0) + 0.05);
    const frame = Math.floor(this.animT * 12) % 2;
    const blink = Math.floor(this.animT * 4) % 2 === 0;
    this.coolerViews.forEach((v, i) => {
      const c = this.sim.coolers[i];
      if (!c) return;
      if (dt > 0) v.img.setTexture(`cooler-${frame}`);
      // Пыльный фильтр видно: кондиционер сереет.
      v.img.setAlpha(1 - c.dust * 0.35);
      const ok = !short(i);
      v.led.setTexture(ok ? 'led-green' : blink ? 'led-red' : 'led-off');
      if (dt > 0 && Math.random() < dt * 6 * this.sim.coolerEfficiency(c)) this.coldPuff(v.x, v.y);
    });
  }

  private coldPuff(x: number, y: number) {
    const p = this.add.image(x + Phaser.Math.Between(-12, 12), y, 'cold').setScale(PX).setDepth(6).setAlpha(0.8);
    this.tweens.add({
      targets: p,
      x: p.x + Phaser.Math.Between(-40, 40),
      y: y + Phaser.Math.Between(20, 45),
      alpha: 0,
      duration: 900,
      onComplete: () => p.destroy(),
    });
  }

  // ---------- Расстановка стоек и кондиционеров ----------

  private setPlacing(kind: PlaceKind | null) {
    if (this.placing && !kind) this.hideTooltip();
    if (kind === 'rack' && !this.sim.canBuyRack()) {
      this.log(`Больше ${BALANCE.maxRacks} стоек не влезет`, 'info');
      kind = null;
    }
    if (kind && this.laptop.isOpen) kind = null;
    this.placing = kind;
    this.placeGhost.setVisible(false);
    this.placeFrame.setVisible(false);
    if (!kind) return;

    this.hover.setVisible(false);
    this.hideTooltip();
    this.placeGhost.setTexture(kind === 'rack' ? 'rack' : 'cooler-0');
    this.updatePlacement(this.input.activePointer);
  }

  /** Куда встанет объект, если кликнуть: центр объекта — под курсором, с шагом 6 px. */
  private placePos(kind: PlaceKind, p: Phaser.Input.Pointer): Pos {
    return { x: Math.round(p.worldX / 6) * 6, y: Math.round((p.worldY + SIZE[kind].h / 2) / 6) * 6 };
  }

  private placeCheck(kind: PlaceKind, pos: Pos): string | null {
    const r = objRect(kind, pos);
    const minTop = kind === 'rack' ? ROOM.y + 72 : ROOM.y + 24; // над стойкой нужны кабель и подпись под строкой цели
    if (r.x < ROOM.x + 6 || r.x + r.w > this.roomRight() - 4 || r.y < minTop || r.y + r.h > ROOM.y + ROOM.h - 2) {
      return r.x + r.w > this.roomRight() - 4 && this.sim.roomTier === 0 ? 'За стеной: сначала расширь' : 'Не помещается';
    }
    const others: Rect[] = [
      ...this.sim.rackPos.map((p) => objRect('rack', p)),
      ...this.sim.coolers.map((c) => objRect('cooler', c.pos)),
      objRect('desk', DESK),
    ];
    if (others.some((o) => overlap(r, o, 6))) return 'Место занято';
    const feet: Rect = { x: this.player.x - 9, y: this.player.y - 6, w: 18, h: 6 };
    if (overlap(footRect(kind, pos), feet, 2)) return 'Тут стоишь ты';
    return null;
  }

  private placeCost(kind: PlaceKind) {
    return kind === 'rack' ? BALANCE.rackCost : BALANCE.coolerCost;
  }

  /** Клик/тап по полу — идти туда; по столу, стойке или стене — подойти к ним. */
  private tapToWalk(p: Phaser.Input.Pointer, over: Phaser.GameObjects.GameObject[]) {
    if (p.rightButtonDown() || over.length > 0) return; // кнопки, слоты и кондиционеры обрабатывают себя сами
    if (this.laptop.isOpen || this.pauseMenu || this.picker || this.sim.gameOver || this.player.busy) return;
    if (p.worldY >= PANEL_Y || p.worldX < ROOM.x || p.worldY < HUD_H) return;
    const hit = this.objectAt(p.worldX, p.worldY);
    if (hit?.kind === 'desk') {
      this.walkToObject('desk', 0, () => {
        this.hideTooltip();
        this.laptop.open();
      });
      return;
    }
    if (hit) {
      this.walkToObject(hit.kind, hit.index);
      return;
    }
    this.walkToPoint(p.worldX, p.worldY);
  }

  private updatePlacement(p: Phaser.Input.Pointer) {
    if (!this.placing) return;
    const kind = this.placing;
    if (p.worldX < ROOM.x || p.worldY > PANEL_Y || p.worldY < HUD_H) {
      this.placeGhost.setVisible(false);
      this.placeFrame.setVisible(false);
      this.hideTooltip();
      return;
    }
    const pos = this.placePos(kind, p);
    const r = objRect(kind, pos);
    const problem = this.placeCheck(kind, pos);
    const cost = this.placeCost(kind);
    const afford = this.sim.money >= cost;
    const ok = !problem && afford;
    this.placeGhost.setPosition(pos.x, pos.y).setVisible(true);
    this.placeFrame
      .setPosition(r.x - 4, r.y - 4)
      .setSize(r.w + 8, r.h + 8)
      .setStrokeStyle(2, ok ? 0x3ef07a : 0xff4d4d)
      .setVisible(true);
    const what = kind === 'rack' ? 'стойку' : 'кондиционер';
    this.showTooltip(
      problem ?? (!afford ? `Нужно $${cost}` : `ЛКМ — поставить ${what} за $${cost}\nПКМ / Esc — отмена`),
    );
  }

  private onScenePointerDown(p: Phaser.Input.Pointer, over: Phaser.GameObjects.GameObject[] = []) {
    if (!this.placing) {
      this.tapToWalk(p, over);
      return;
    }
    if (this.sim.gameOver) return;
    if (p.rightButtonDown()) {
      this.setPlacing(null);
      return;
    }
    if (p.worldY >= PANEL_Y || p.worldX < ROOM.x || p.worldY < HUD_H) return; // кнопки обрабатывают себя сами
    const kind = this.placing;
    const pos = this.placePos(kind, p);
    const problem = this.placeCheck(kind, pos);
    if (problem) {
      this.floatText(p.worldX, p.worldY, problem, COLORS.bad);
      return;
    }
    const err: BuyError | null = kind === 'rack' ? this.sim.buyRack(pos) : this.sim.buyCooler(pos);
    if (err) {
      this.floatText(p.worldX, p.worldY, BUY_ERROR_TEXT[err], COLORS.bad);
      return;
    }
    this.log(kind === 'rack' ? 'Новая стойка поставлена' : 'Кондиционер включён', 'info');
    this.setPlacing(null);
    this.rebuildRoom();
  }

  // ---------- Пакеты ----------

  private spawnPackets(dt: number) {
    if (dt <= 0) return;
    const rate = Math.min(30, this.sim.demand / 3);
    this.packetBudget += rate * dt;
    while (this.packetBudget >= 1) {
      this.packetBudget -= 1;
      this.spawnPacket();
    }
  }

  private spawnPacket() {
    const sim = this.sim;
    // Пакеты летят туда, где живут клиенты; теряются там, где стойка не справляется.
    const loads = sim.racks.map((_, i) => sim.rackServed(i));
    const total = loads.reduce((a, b) => a + b.load, 0);
    let path: Point[];
    let bad: boolean;
    if (total > 0) {
      let r = Math.random() * total;
      let target = 0;
      while (target < loads.length - 1 && r > loads[target].load) r -= loads[target++].load;
      path = this.paths[target];
      const l = loads[target];
      bad = l.load > 0 && Math.random() > l.served / l.load;
    } else {
      // Клиенты есть, а живых хостов нет — запросы падают прямо у входа.
      path = [CLOUD_OUT, { x: TRAY_X, y: CLOUD_OUT.y }];
      bad = sim.demand > 0;
    }

    const lengths = path.slice(1).map((p, i) => Math.hypot(p.x - path[i].x, p.y - path[i].y));
    const len = lengths.reduce((a, b) => a + b, 0);
    const img = this.add.image(path[0].x, path[0].y, 'packet').setScale(PX).setDepth(6);
    const state = { d: 0 };

    this.tweens.add({
      targets: state,
      d: len,
      duration: (len / 260) * 1000,
      onUpdate: () => {
        let d = state.d;
        for (let i = 0; i < lengths.length; i++) {
          if (d <= lengths[i] || i === lengths.length - 1) {
            const k = lengths[i] > 0 ? Math.min(1, d / lengths[i]) : 1;
            img.setPosition(path[i].x + (path[i + 1].x - path[i].x) * k, path[i].y + (path[i + 1].y - path[i].y) * k);
            return;
          }
          d -= lengths[i];
        }
      },
      onComplete: () => {
        if (!bad) {
          img.destroy();
          return;
        }
        img.setTexture('packet-bad');
        this.tweens.add({
          targets: img,
          x: img.x + Phaser.Math.Between(-24, 24),
          y: img.y + 40,
          alpha: 0,
          duration: 500,
          onComplete: () => img.destroy(),
        });
      },
    });
  }

  // ---------- HUD ----------

  private drawHud() {
    const g = this.add.graphics().setDepth(9);
    g.fillStyle(0x0b0d12).fillRect(0, 0, GAME_W, HUD_H);
    g.fillStyle(0x1f2430).fillRect(0, HUD_H - 2, GAME_W, 2);

    this.moneyText = this.text(16, 10, '', 16, COLORS.good).setDepth(10);
    this.flowText = this.text(16, 32, '', 8, COLORS.dim).setDepth(10);

    this.text(210, 8, 'НАГРУЗКА', 8, COLORS.dim).setDepth(10);
    this.loadBar = this.add.graphics().setDepth(10);
    this.loadText = this.text(210, 34, '', 8, COLORS.text).setDepth(10);

    this.text(450, 8, 'АПТАЙМ ЗА СУТКИ', 8, COLORS.dim).setDepth(10);
    this.uptimeText = this.text(450, 22, '', 16, COLORS.good).setDepth(10);

    this.text(620, 8, 'РЕПУТАЦИЯ', 8, COLORS.dim).setDepth(10);
    this.repBar = this.add.graphics().setDepth(10);
    this.repText = this.text(728, 22, '', 8, COLORS.text).setDepth(10);

    this.clockText = this.text(776, 8, '', 8, COLORS.text).setDepth(10);
    this.clientsText = this.text(776, 26, '', 8, COLORS.text).setDepth(10);

    // Под шапкой: текущая цель слева и событие справа.
    this.adviceText = this.text(ROOM.x + 6, HUD_H + 24, '', 8, COLORS.bad)
      .setDepth(10)
      .setBackgroundColor('#0b0d12')
      .setPadding(4, 3, 4, 3)
      .setWordWrapWidth(GAME_W - ROOM.x - 20);
    this.goalText = this.text(ROOM.x + 6, HUD_H + 4, '', 8, COLORS.good)
      .setDepth(10)
      .setBackgroundColor('#0b0d12')
      .setPadding(4, 3, 4, 3);
    this.eventText = this.text(GAME_W - 6, HUD_H + 4, '', 8, COLORS.warn)
      .setOrigin(1, 0)
      .setDepth(10)
      .setBackgroundColor('#0b0d12')
      .setPadding(4, 3, 4, 3);
  }

  /** Левая колонка: питание и температура. */
  private drawSide() {
    const { x, y } = SIDE;
    this.text(x, y, 'ПИТАНИЕ', 8, COLORS.dim).setDepth(10);
    this.powerBar = this.add.graphics().setDepth(10);
    this.powerText = this.text(x, y + 30, '', 8, COLORS.text).setDepth(10);
    this.supplyButton = this.text(x, y + 48, '', 8, COLORS.text)
      .setDepth(10)
      .setPadding(5, 5, 5, 5)
      .setBackgroundColor('#141821')
      .setInteractive({ useHandCursor: true });
    this.supplyButton.on('pointerdown', (p: Phaser.Input.Pointer) => {
      const err = this.sim.upgradeSupply();
      if (err) this.floatText(p.worldX, p.worldY, BUY_ERROR_TEXT[err], COLORS.bad);
      else this.log(`Ввод питания расширен до ${this.sim.supply} кВт`, 'info');
    });
    this.supplyButton.on('pointerover', () =>
      this.showTooltip('Провести в комнату ещё\nэлектричества: больше\nсерверов и кондиционеров'),
    );
    this.supplyButton.on('pointerout', () => this.hideTooltip());

    this.text(x, y + 88, 'ГОРЯЧЕЕ ВСЕГО', 8, COLORS.dim).setDepth(10);
    this.tempText = this.text(x, y + 102, '', 16, COLORS.good).setDepth(10);
    this.heatText = this.text(x, y + 126, '', 8, COLORS.dim).setDepth(10);
    this.coolText = this.text(x, y + 142, '', 8, COLORS.cold).setDepth(10);
  }

  private updateHud() {
    const s = this.sim;
    this.moneyText.setText(`$${Math.floor(s.money)}`).setColor(s.money >= 0 ? COLORS.good : COLORS.bad);
    const flow = s.incomePerSec - s.penaltyPerSec - s.costPerSec;
    this.flowText
      .setText(`${flow >= 0 ? '+' : ''}${flow.toFixed(1)}$/с${s.penaltyPerSec > 0 ? ' ШТРАФ' : ''}`)
      .setColor(flow >= 0 && s.penaltyPerSec === 0 ? COLORS.dim : COLORS.bad);

    const u = Number.isFinite(s.utilization) ? s.utilization : 2;
    const barColor = u < 0.75 ? 0x3ef07a : u <= 1 ? 0xffd23f : 0xff4d4d;
    this.loadBar.clear();
    this.loadBar.fillStyle(0x1f2430).fillRect(210, 20, 200, 10);
    this.loadBar.fillStyle(barColor).fillRect(210, 20, Math.min(1, u) * 200, 10);
    if (u > 1) this.loadBar.fillStyle(0xffffff).fillRect(408, 18, 2, 14);
    this.loadText.setText(`${s.demand.toFixed(0)} / ${s.capacity} rps`);

    const up = s.uptime * 100;
    this.uptimeText
      .setText(`${up >= 99.995 ? '100.00' : up.toFixed(2)}%`)
      .setColor(up >= 99 ? COLORS.good : up >= 95 ? COLORS.warn : COLORS.bad);

    const rep = s.reputation;
    this.repBar.clear();
    this.repBar.fillStyle(0x1f2430).fillRect(620, 22, 100, 10);
    this.repBar.fillStyle(rep >= 50 ? 0x7cf0ff : rep >= 25 ? 0xffd23f : 0xff4d4d).fillRect(620, 22, rep, 10);
    this.repText.setText(rep.toFixed(0));

    const hh = Math.floor(s.hour);
    const mm = Math.floor((s.hour - hh) * 6) * 10;
    this.clockText.setText(`ДЕНЬ ${Math.min(s.day, BALANCE.runDays)}/${BALANCE.runDays} ${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`);

    const goal = s.currentGoal;
    this.goalText.setText(goal ? `ЦЕЛЬ: ${goal.title}  +$${goal.reward}` : 'Все цели выполнены!');
    const adv = s.advice();
    if (adv) {
      const color = adv.level === 'bad' ? COLORS.bad : adv.level === 'warn' ? COLORS.warn : COLORS.accent;
      let text = `${adv.level === 'info' ? '' : '! '}${adv.text}`;
      if (text.length > 92) text = text.slice(0, 91) + '…';
      if (this.adviceText.text !== text) this.adviceText.setText(text);
      this.adviceText.setColor(color).setVisible(true);
    } else {
      this.adviceText.setVisible(false);
    }
    const now = s.currentEvent;
    const next = s.upcomingEvent;
    if (now) {
      const who = now.kind === 'sale' && now.contractName ? `: ${now.contractName}` : '';
      this.eventText.setText(`СЕЙЧАС: ${EVENT_TITLE[now.kind]}${who}`).setColor(COLORS.bad).setVisible(true);
    } else if (next) {
      this.eventText.setText(`ЗАВТРА: ${EVENT_TITLE[next.kind]}`).setColor(COLORS.warn).setVisible(true);
    } else {
      this.eventText.setVisible(false);
    }
    const breached = s.contracts.filter((c) => c.breached).length;
    this.clientsText
      .setText(`КОНТР. ${s.contracts.length}  ПИСЬМА ${s.offers.length}`)
      .setColor(breached > 0 ? COLORS.bad : s.offers.length > 0 ? COLORS.warn : COLORS.text);

    // Питание.
    const { x, y, w } = SIDE;
    const pk = Math.min(1, s.powerReserved / s.supply);
    this.powerBar.clear();
    this.powerBar.fillStyle(0x1f2430).fillRect(x, y + 14, w, 10);
    this.powerBar.fillStyle(pk < 0.8 ? 0xffd23f : pk < 0.95 ? 0xff9a3f : 0xff4d4d).fillRect(x, y + 14, w * pk, 10);
    this.powerText.setText(`${s.powerReserved.toFixed(1)} / ${s.supply} кВт`);
    const maxed = s.supply >= BALANCE.maxSupply;
    this.supplyButton
      .setText(maxed ? 'Ввод на максимуме' : `+${BALANCE.supplyStep} кВт  $${BALANCE.supplyStepCost}`)
      .setColor(maxed ? COLORS.faint : s.money >= BALANCE.supplyStepCost ? COLORS.text : COLORS.faint);

    // Температура.
    const t = s.temperature;
    this.tempText
      .setText(`${t.toFixed(0)}°C`)
      .setColor(t <= BALANCE.throttleFrom ? COLORS.good : t <= BALANCE.stressTemp ? COLORS.warn : COLORS.bad);
    this.heatText.setText(`тепло ${s.heat.toFixed(1)} кВт`).setColor(s.rackHeat.some((h, r) => h > (s.rackCool[r] ?? 0) + 0.05) ? COLORS.bad : COLORS.dim);
    this.coolText.setText(`холод ${s.cooling.toFixed(1)} кВт`);

    for (const c of this.shopCards) {
      const cost =
        c.id === 'rack' ? BALANCE.rackCost : c.id === 'cooler' ? BALANCE.coolerCost : SERVER_TYPES[c.id].cost;
      const sel = c.id === 'rack' || c.id === 'cooler' ? this.placing === c.id : c.id === this.selected && !this.placing;
      c.frame.setStrokeStyle(2, sel ? 0x7cf0ff : 0x2a2f3b);
      c.frame.setAlpha(s.money >= cost ? 1 : 0.55);
    }
    for (const b of this.speedButtons) b.text.setColor(b.speed === this.speed ? COLORS.accent : COLORS.dim);
  }

  // ---------- Нижняя панель ----------

  private drawPanel() {
    const g = this.add.graphics().setDepth(9);
    g.fillStyle(0x0b0d12).fillRect(0, PANEL_Y, GAME_W, GAME_H - PANEL_Y);
    g.fillStyle(0x1f2430).fillRect(0, PANEL_Y, GAME_W, 2);

    const info: Record<ShopId, { name: string; cost: number; stats: string; icon: string }> = {
      basic: { name: 'Basic', cost: SERVER_TYPES.basic.cost, stats: '20rps 1кВт', icon: 'server-basic' },
      pro: { name: 'Pro', cost: SERVER_TYPES.pro.cost, stats: '80rps 3кВт', icon: 'server-pro' },
      lb: { name: 'Балансир', cost: SERVER_TYPES.lb.cost, stats: `пул ${BALANCE.lbCapacity}rps`, icon: 'server-lb' },
      rack: { name: 'Стойка', cost: BALANCE.rackCost, stats: `6 слотов`, icon: 'rack' },
      cooler: { name: 'Кондиц.', cost: BALANCE.coolerCost, stats: `-${BALANCE.coolerPower}кВт тепл`, icon: 'cooler-0' },
    };
    SHOP.forEach((id, i) => {
      const x = 8 + i * 108;
      const y = PANEL_Y + 10;
      const it = info[id];
      const frame = this.add
        .rectangle(x, y, 104, 62, 0x141821)
        .setOrigin(0)
        .setDepth(10)
        .setInteractive({ useHandCursor: true });
      frame.on('pointerdown', () => this.select(id));
      frame.on('pointerover', () => this.showTooltip(this.shopTooltip(id)));
      frame.on('pointerout', () => this.hideTooltip());
      this.shopCards.push({ id, frame });
      const icon = this.add.image(x + 6, y + 8, it.icon).setOrigin(0).setDepth(11);
      if (id === 'rack') icon.setDisplaySize(8, 18);
      if (id === 'cooler') icon.setDisplaySize(12, 14);
      this.text(x + 26, y + 8, it.name, 8, COLORS.text).setDepth(11);
      this.text(x + 26, y + 24, `[${i + 1}] $${it.cost}`, 8, COLORS.warn).setDepth(11);
      this.text(x + 6, y + 44, it.stats, 8, COLORS.dim).setDepth(11);
    });

    const labels = ['II', '1x', '2x', '4x'];
    SPEEDS.forEach((sp, i) => {
      const b = this.text(552 + i * 36, PANEL_Y + 10, labels[i], 8, COLORS.dim)
        .setDepth(10)
        .setPadding(5, 6, 5, 6)
        .setBackgroundColor('#141821')
        .setInteractive({ useHandCursor: true });
      b.on('pointerdown', () => this.setSpeed(sp));
      this.speedButtons.push({ speed: sp, text: b });
    });
    // На телефоне клавиатуры нет: эти подсказки — ещё и кнопки.
    const hintBtn = (y: number, label: string, fn: () => void) => {
      const t = this.text(552, y, label, 8, COLORS.faint).setDepth(10).setPadding(2, 2, 2, 2).setInteractive({ useHandCursor: true });
      t.on('pointerdown', fn);
      t.on('pointerover', () => t.setColor(COLORS.text));
      t.on('pointerout', () => t.setColor(COLORS.faint));
    };
    hintBtn(PANEL_Y + 36, 'E действие', () => !this.pauseMenu && this.interact());
    hintBtn(PANEL_Y + 52, 'Esc меню', () => this.escape());

    for (let i = 0; i < 4; i++) {
      this.logText.push(this.text(704, PANEL_Y + 10 + i * 16, '', 8, COLORS.dim).setDepth(10));
    }
  }

  private shopTooltip(id: ShopId): string {
    switch (id) {
      case 'basic':
        return 'Basic: 20 rps, 1 кВт.\nДешёвый, для мелких клиентов.\nВыбери и поставь у стойки (E).';
      case 'pro':
        return 'Pro: 80 rps, 3 кВт.\nДля клиентов покрупнее.\nВ стойку (8 кВт) влезает 2 Pro.';
      case 'lb':
        return `Балансировщик: превращает\nсерверы своей стойки в пул.\nНагрузка делится поровну,\nотказ сервера не роняет клиентов.\nЛимит пула ${BALANCE.lbCapacity} rps, 0.5 кВт.`;
      case 'rack':
        return 'Стойка: 6 слотов, лимит 8 кВт.\nСтавится мышкой в любое место.';
      case 'cooler':
        return 'Кондиционер: отводит 6 кВт тепла.\nЗабивается пылью — чисти (E).';
    }
  }

  private select(id: ShopId) {
    if (id === 'rack' || id === 'cooler') {
      this.setPlacing(this.placing === id ? null : id);
      return;
    }
    this.selected = id;
    this.setPlacing(null);
    this.log(`Выбрано: ${SERVER_TYPES[id].name} — подойди к стойке и нажми E`, 'info');
  }

  private setSpeed(sp: number) {
    this.speed = sp;
    if (sp === 0) this.tweens.pauseAll();
    else {
      this.tweens.resumeAll();
      this.tweens.timeScale = sp;
    }
  }

  private log(text: string, kind: SimEventKind) {
    this.logLines.unshift({ text, kind });
    this.logLines.length = Math.min(this.logLines.length, this.logText.length);
    const color: Record<SimEventKind, string> = {
      mail: COLORS.accent,
      'contract-ok': COLORS.good,
      'contract-bad': COLORS.bad,
      bankrupt: COLORS.bad,
      warning: COLORS.warn,
      info: COLORS.dim,
      event: COLORS.bad,
      goal: COLORS.good,
      news: COLORS.accent,
      'new-day': COLORS.text,
      finished: COLORS.good,
    };
    this.logText.forEach((t, i) => {
      const line = this.logLines[i];
      const s = line ? line.text : '';
      t.setText(s.length > 31 ? s.slice(0, 30) + '…' : s);
      t.setColor(line ? color[line.kind] : COLORS.dim);
      t.setAlpha(1 - i * 0.2);
    });
  }

  // ---------- Мелочи ----------

  private text(x: number, y: number, s: string, size: number, color: string) {
    return this.add.text(x, y, s, { fontFamily: FONT, fontSize: `${size}px`, color, lineSpacing: 4 });
  }

  private showTooltip(s: string) {
    const p = this.input.activePointer;
    if (this.tooltip.text !== s) this.tooltip.setText(s);
    this.tooltip.setVisible(true);
    const x = Math.min(p.worldX + 14, GAME_W - this.tooltip.width - 4);
    const y = Math.min(p.worldY + 14, PANEL_Y - this.tooltip.height - 4);
    this.tooltip.setPosition(x, y);
  }

  private hideTooltip() {
    this.tooltip.setVisible(false);
  }

  private floatText(x: number, y: number, s: string, color: string) {
    const t = this.text(x, y - 10, s, 8, color).setOrigin(0.5).setDepth(21);
    this.tweens.add({ targets: t, y: y - 40, alpha: 0, duration: 900, onComplete: () => t.destroy() });
  }

  private showGameOver() {
    this.gameOverShown = true;
    this.hideTooltip();
    this.setPlacing(null);
    this.laptop.close();
    const s = this.sim;
    const title = s.bankrupt ? 'БАНКРОТ' : 'ГОД ЗАКРЫТ';
    this.add.rectangle(0, 0, GAME_W, GAME_H, 0x000000, 0.6).setOrigin(0).setDepth(50);
    this.text(GAME_W / 2, GAME_H / 2, title, 16, s.bankrupt ? COLORS.bad : COLORS.good).setOrigin(0.5).setDepth(51);
    // Итог вместе с записью забега: сервер переиграет её и сам посчитает очки.
    const result = { ...s.result(), replay: s.replayData() };
    this.time.delayedCall(1800, () => {
      this.tweens.resumeAll();
      this.tweens.timeScale = 1;
      this.scene.start('results', result);
    });
  }
}
