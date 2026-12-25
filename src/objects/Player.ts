// Персонаж под управлением игрока: ходит на WASD/стрелках или по клику/тапу и делает работу руками.
import Phaser from 'phaser';
import { BALANCE, FONT, PX } from '../config';
import type { Pt } from '../game/path';

export class Player {
  readonly sprite: Phaser.GameObjects.Image;
  private bar: Phaser.GameObjects.Graphics;
  private label: Phaser.GameObjects.Text;
  private keys: Record<string, Phaser.Input.Keyboard.Key>;
  private workLeft = 0;
  private workTotal = 1;
  private onWorkDone: (() => void) | null = null;
  private animT = 0;
  private moving = false;
  /** Маршрут для хода по клику/тапу и что сделать по прибытии */
  private path: Pt[] = [];
  private onArrive: (() => void) | null = null;

  constructor(
    private scene: Phaser.Scene,
    x: number,
    y: number,
    /** Можно ли стоять ногами в этой точке */
    private canStand: (x: number, y: number) => boolean,
  ) {
    this.sprite = scene.add.image(x, y, 'tech-idle').setOrigin(0.5, 1).setScale(PX);
    this.bar = scene.add.graphics().setDepth(8);
    this.label = scene.add
      .text(0, 0, '', { fontFamily: FONT, fontSize: '8px', color: '#e6edf3' })
      .setOrigin(0.5, 1)
      .setDepth(8)
      .setVisible(false);
    const kb = scene.input.keyboard!;
    this.keys = kb.addKeys('W,A,S,D,UP,DOWN,LEFT,RIGHT') as Record<string, Phaser.Input.Keyboard.Key>;
  }

  get x() {
    return this.sprite.x;
  }

  get y() {
    return this.sprite.y;
  }

  /** Идти по точкам маршрута; по прибытии вызвать onArrive. Клавиши перебивают маршрут. */
  walk(path: Pt[], onArrive?: () => void) {
    this.path = path;
    this.onArrive = onArrive ?? null;
    if (path.length === 0) this.arrive();
  }

  stopWalking() {
    this.path = [];
    this.onArrive = null;
  }

  get walking(): boolean {
    return this.path.length > 0;
  }

  private arrive() {
    const cb = this.onArrive;
    this.path = [];
    this.onArrive = null;
    cb?.();
  }

  get busy(): boolean {
    return this.onWorkDone !== null;
  }

  /** Начать работу на месте: персонаж стоит, пока не закончит. */
  startWork(seconds: number, label: string, onDone: () => void) {
    this.workTotal = seconds;
    this.workLeft = seconds;
    this.onWorkDone = onDone;
    this.label.setText(label);
  }

  /**
   * @param realDt — реальное время кадра (ходим с обычной скоростью при любом ускорении игры)
   * @param gameDt — игровое время (работа идёт быстрее на ускорении и стоит на паузе)
   * @param frozen — нельзя ходить (открыт ноутбук, расстановка и т. п.)
   */
  update(realDt: number, gameDt: number, frozen: boolean) {
    this.animT += realDt;

    if (this.onWorkDone) {
      this.workLeft -= gameDt;
      if (gameDt > 0 && Math.random() < gameDt * 10) this.spark();
      if (this.workLeft <= 0) {
        const done = this.onWorkDone;
        this.onWorkDone = null;
        done();
      }
    }

    this.moving = false;
    if (!this.onWorkDone && !frozen && gameDt > 0) {
      const k = this.keys;
      let dx = (k.D.isDown || k.RIGHT.isDown ? 1 : 0) - (k.A.isDown || k.LEFT.isDown ? 1 : 0);
      let dy = (k.S.isDown || k.DOWN.isDown ? 1 : 0) - (k.W.isDown || k.UP.isDown ? 1 : 0);
      if (dx || dy) this.stopWalking();
      else if (this.path.length > 0) {
        // Ход по маршруту: к следующей точке с той же скоростью.
        const t = this.path[0];
        const ddx = t.x - this.sprite.x;
        const ddy = t.y - this.sprite.y;
        const dist = Math.hypot(ddx, ddy);
        const step = BALANCE.playerSpeed * realDt;
        if (dist <= step) {
          if (this.canStand(t.x, t.y)) this.sprite.setPosition(t.x, t.y);
          this.path.shift();
          if (this.path.length === 0) this.arrive();
        } else {
          const nx = this.sprite.x + (ddx / dist) * step;
          const ny = this.sprite.y + (ddy / dist) * step;
          if (this.canStand(nx, ny)) this.sprite.setPosition(nx, ny);
          else if (this.canStand(nx, this.sprite.y)) this.sprite.x = nx;
          else if (this.canStand(this.sprite.x, ny)) this.sprite.y = ny;
          else this.stopWalking(); // путь перегородили (поставили стойку) — стоим
          if (ddx !== 0) this.sprite.setFlipX(ddx < 0);
        }
        this.moving = true;
      }
      if (dx || dy) {
        const len = Math.hypot(dx, dy);
        dx /= len;
        dy /= len;
        const step = BALANCE.playerSpeed * realDt;
        // Двигаемся по осям отдельно, чтобы скользить вдоль препятствий.
        const nx = this.sprite.x + dx * step;
        if (this.canStand(nx, this.sprite.y)) this.sprite.x = nx;
        const ny = this.sprite.y + dy * step;
        if (this.canStand(this.sprite.x, ny)) this.sprite.y = ny;
        if (dx !== 0) this.sprite.setFlipX(dx < 0);
        this.moving = true;
      }
    }

    this.draw();
  }

  private spark() {
    const s = this.scene.add
      .image(this.sprite.x + Phaser.Math.Between(-12, 12), this.sprite.y - 44 - Math.random() * 10, 'spark')
      .setScale(PX)
      .setDepth(8);
    this.scene.tweens.add({
      targets: s,
      x: s.x + Phaser.Math.Between(-15, 15),
      y: s.y - Phaser.Math.Between(6, 18),
      alpha: 0,
      duration: 350,
      onComplete: () => s.destroy(),
    });
  }

  private draw() {
    const working = this.onWorkDone !== null;
    let tex = 'tech-idle';
    let bob = 0;
    if (this.moving) {
      const f = Math.floor(this.animT * 8) % 2;
      tex = f === 0 ? 'tech-walk' : 'tech-idle';
      bob = f === 0 ? -PX : 0;
    } else if (working) {
      tex = Math.floor(this.animT * 6) % 2 === 0 ? 'tech-work' : 'tech-idle';
    }
    this.sprite.setTexture(tex);
    this.sprite.setDisplayOrigin(this.sprite.width / 2, this.sprite.height - bob / PX);
    // Глубина по ногам: кто ниже на экране, тот ближе.
    this.sprite.setDepth(2 + this.sprite.y / 1000 + 0.0005);

    const top = this.sprite.y - 14 * PX;
    this.bar.clear();
    if (working) {
      const k = 1 - Math.max(0, this.workLeft) / this.workTotal;
      this.bar.fillStyle(0x0b0d12).fillRect(this.sprite.x - 20, top - 10, 40, 6);
      this.bar.fillStyle(0x3ef07a).fillRect(this.sprite.x - 19, top - 9, 38 * k, 4);
      this.label.setPosition(this.sprite.x, top - 14).setVisible(true);
    } else {
      this.label.setVisible(false);
    }
  }
}
