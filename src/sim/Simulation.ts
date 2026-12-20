// Чистая логика игры без графики: её можно гонять и тестировать отдельно от Phaser.
// Правила описаны в docs/GAME_DESIGN.md — при изменениях держи документ в актуальном виде.
import { BALANCE, SERVER_TYPES, type ServerTypeId } from '../config';
import type { Replay, ReplayAction, RunResult } from '../game/types';

/**
 * Версия правил симуляции. Сервер переигрывает забеги той же версией,
 * поэтому при ЛЮБОМ изменении логики или баланса её надо поднять (и пересобрать server/vendor/sim.js).
 */
export const SIM_VERSION = '2026.12.20-5';

/** Шаг симуляции, с. Игра всегда идёт ровными шагами, чтобы забег можно было переиграть точь-в-точь. */
export const TICK = 0.1;

/** Действия игрока, которые записываются в журнал забега (для проверки на сервере). */
const RECORDED = [
  'buyServer',
  'installServer',
  'sellServer',
  'payRepair',
  'repairServer',
  'buyRack',
  'buyCooler',
  'sellCooler',
  'cleanCooler',
  'upgradeSupply',
  'expandRoom',
  'acceptOffer',
  'declineOffer',
  'moveContract',
  'unpinContract',
  'rebalanceNow',
  'surrender',
] as const;

// ---------- Типы ----------

export interface Server {
  id: number;
  type: ServerTypeId;
  /** false — куплен, но ещё не поставлен в стойку */
  online: boolean;
  /** Сгорел от перегрева, перегрузки или брака, нужен ремонт */
  broken: boolean;
  /** Износ: копится, пока сервер перегружен или ему жарко. На stressMax — поломка. */
  stress: number;
  /** Насколько быстро сервер изнашивается: у каждого свой, чтобы горели не все разом */
  fragility: number;
  /** Когда поставлен (время симуляции) — при нехватке питания первыми гаснут новые */
  installedAt: number;
}

/** Точка на полу комнаты: центр низа объекта, в пикселях. */
export interface Pos {
  x: number;
  y: number;
}

export interface Cooler {
  id: number;
  pos: Pos;
  /** Пыль в фильтре, 0..1. Чем больше, тем хуже охлаждает. */
  dust: number;
}

/** Где живёт клиент: на одном сервере или в пуле стойки с балансировщиком. */
export type Host = { kind: 'server'; serverId: number } | { kind: 'pool'; rack: number };

/** Предложение клиента — письмо во входящих. */
export interface Offer {
  id: number;
  name: string;
  /** Средняя нагрузка, rps */
  demand: number;
  /** Сколько платит за 1 обслуженный rps в секунду, $ */
  price: number;
  /** Длина контракта, игровых суток */
  days: number;
  /** Требуемый аптайм, 0..1 */
  sla: number;
  /** Требует резерв N+1 (платит больше, пока резерв есть) */
  redundant: boolean;
  /** Когда письмо пропадёт (время симуляции, с) */
  expiresAt: number;
  /** Продление: клиент уже работал с нами */
  renewal: boolean;
}

export interface Contract {
  id: number;
  name: string;
  /** Средняя нагрузка, rps (растёт со временем, без суточного множителя) */
  demand: number;
  price: number;
  sla: number;
  redundant: boolean;
  startedAt: number;
  endsAt: number;
  host: Host | null;
  /** С какого момента клиент без живого хоста (для миграции) */
  downSince: number | null;
  /** Сколько запросов клиента обслужено и сколько пришло за весь контракт (rps·с) */
  servedSum: number;
  demandSum: number;
  /** «Фора» на старте: столько секунд идеальной работы засчитано авансом (rps·с) */
  credit: number;
  /** Аптайм по этому клиенту за весь контракт с учётом форы, 0..1 */
  uptime: number;
  /** Сейчас SLA нарушен — клиент вычитает штраф */
  breached: boolean;
  earned: number;
  penalties: number;

  // Снимок последнего шага.
  /** Текущая нагрузка с учётом времени суток и событий, rps */
  now: number;
  /** Доля обслуженных запросов прямо сейчас, 0..1 */
  served: number;
  /** Резерв N+1 сейчас есть */
  redundancyOk: boolean;
  /** Игрок переселил клиента руками: ночное перераспределение и автопереезд его не трогают */
  pinned?: boolean;
}

export type GameEventKind = 'sale' | 'viral' | 'heatwave' | 'disks' | 'outage';

/** Событие по расписанию: объявляется накануне утром. */
export interface GameEvent {
  id: number;
  kind: GameEventKind;
  start: number;
  end: number;
  /** Для распродажи: чей трафик вырастет */
  contractId: number | null;
  contractName: string | null;
  announced: boolean;
  active: boolean;
  done: boolean;
  /** Сколько нарушений SLA было на старте (чтобы понять, пережили ли чисто) */
  breachesAtStart: number;
  /** Для брака дисков: когда именно сгорит сервер */
  fireAt: number;
  fired: boolean;
}

export interface NewsItem {
  day: number;
  kind: 'report' | 'forecast' | 'event' | 'info';
  text: string;
}

export type GoalId =
  | 'first-contract'
  | 'second-server'
  | 'clean-cooler'
  | 'serve-60'
  | 'install-lb'
  | 'redundant-contract'
  | 'close-3'
  | 'survive-event'
  | 'expand'
  | 'serve-400'
  | 'close-15';

/** Главная проблема прямо сейчас: что случилось и что делать. Показывается под целью. */
export interface Advice {
  level: 'bad' | 'warn' | 'info';
  text: string;
}

export interface GoalDef {
  id: GoalId;
  title: string;
  reward: number;
}

export const GOALS: GoalDef[] = [
  { id: 'first-contract', title: 'Подпиши первый контракт (подойди к столу, E)', reward: 150 },
  { id: 'second-server', title: 'Поставь второй сервер', reward: 100 },
  { id: 'clean-cooler', title: 'Почисти фильтр кондиционера', reward: 50 },
  { id: 'serve-60', title: 'Обслужи 60 rps без потерь', reward: 200 },
  { id: 'install-lb', title: 'Поставь балансировщик в стойку', reward: 250 },
  { id: 'redundant-contract', title: 'Подпиши контракт с резервом', reward: 250 },
  { id: 'close-3', title: 'Закрой 3 контракта без нарушений', reward: 300 },
  { id: 'survive-event', title: 'Переживи событие без нарушений', reward: 400 },
  { id: 'expand', title: 'Расширь серверную (подойди к стене, E)', reward: 500 },
  { id: 'serve-400', title: 'Обслужи 400 rps', reward: 800 },
  { id: 'close-15', title: 'Закрой 15 контрактов без нарушений', reward: 1500 },
];

export type SimEventKind =
  | 'mail'
  | 'contract-ok'
  | 'contract-bad'
  | 'bankrupt'
  | 'info'
  | 'warning'
  | 'goal'
  | 'news'
  | 'new-day'
  | 'event'
  | 'finished';

export interface SimEvent {
  kind: SimEventKind;
  text: string;
}

/** Почему покупка не удалась. */
export type BuyError =
  | 'money'
  | 'rack-power'
  | 'room-power'
  | 'occupied'
  | 'limit'
  | 'lb-exists'
  | 'game-over';

export const BUY_ERROR_TEXT: Record<BuyError, string> = {
  money: 'Не хватает денег',
  'rack-power': `Стойка: лимит ${BALANCE.rackPowerLimit} кВт`,
  'room-power': 'Не хватает питания',
  occupied: 'Место занято',
  limit: 'Больше нельзя',
  'lb-exists': 'В стойке уже есть балансир',
  'game-over': 'Игра окончена',
};

/** Как ляжет клиент, если подписать письмо. Показывается на ноутбуке. */
export interface OfferFit {
  ok: boolean;
  text: string;
}

const CLIENT_NAMES = [
  'КотоФото', 'ПиццаБот', 'МемоХаб', 'ТапокМаркет', 'Фермер24', 'ДжунСтарт',
  'БлогоЛента', 'ЧайникОнлайн', 'ГеоКвест', 'ШахматыПро', 'ВелоКарта', 'ПельменьДеливери',
  'Книжкин', 'СоседиЧат', 'ПогодаТут', 'КодРевью', 'ЁжикВТумане', 'СтримКот',
  'БанкИгрушек', 'ЛапшаЭкспресс', 'ТурникТВ', 'ГрибнойСезон', 'КиноКот', 'СловоДня',
];

const SLA_TIERS = [
  { sla: 0.9, priceK: 0.8 },
  { sla: 0.95, priceK: 1 },
  { sla: 0.99, priceK: 1.3 },
];

/** Порядок событий по году: от мягких к жёстким, дальше по кругу. */
const EVENT_PLAN: GameEventKind[] = ['viral', 'heatwave', 'sale', 'disks', 'outage', 'sale', 'heatwave', 'viral', 'disks', 'outage', 'sale', 'heatwave'];

export const EVENT_TITLE: Record<GameEventKind, string> = {
  sale: 'Распродажа у клиента',
  viral: 'Вирусный ролик',
  heatwave: 'Жара',
  disks: 'Брак дисков',
  outage: 'Ремонт электросети',
};

/** Сериализуемое состояние для сохранения. */
export type SimState = Record<string, unknown> & { version: number };

const STATE_VERSION = 2;

// ---------- Симуляция ----------

export class Simulation {
  money = BALANCE.startMoney;
  reputation = BALANCE.startReputation;
  racks: (Server | null)[][] = [];
  /** Где стоит каждая стойка (индексы совпадают с racks). Стойки не убираются, индекс стабилен. */
  rackPos: Pos[] = [];
  coolers: Cooler[] = [];
  /** Ввод питания в комнату, кВт */
  supply = BALANCE.startSupply;
  /** 0 — малая серверная, 1 — расширенная */
  roomTier = 0;
  temperature = BALANCE.ambientTemp;
  offers: Offer[] = [];
  contracts: Contract[] = [];
  events: GameEvent[] = [];
  news: NewsItem[] = [];
  goalsDone: GoalId[] = [];
  time = 0;
  gameOver = false;
  /** Доиграли год до конца (а не обанкротились) */
  finished = false;
  bankrupt = false;

  // Снимок последнего шага — его читает интерфейс.
  demand = 0;
  capacity = 0;
  servedRps = 0;
  utilization = 0;
  servedRatio = 1;
  incomePerSec = 0;
  penaltyPerSec = 0;
  costPerSec = 0;
  /** Сколько кВт забронировано от ввода (включая ещё не поставленные серверы) */
  powerReserved = 0;
  /** Сколько кВт ввода доступно прямо сейчас (с учётом ремонта сети) */
  supplyNow = BALANCE.startSupply;
  heat = 0;
  cooling = 0;
  thermalFactor = 1;
  /** Зональное охлаждение: у каждой стойки своя температура, тепло и полученный холод (индексы как у racks) */
  rackTemp: number[] = [];
  rackHeat: number[] = [];
  rackCool: number[] = [];
  /** Во сколько раз жара режет мощность серверов этой стойки, 0..1 */
  rackFactor: number[] = [];
  /** Аптайм за последние игровые сутки (скользящее среднее), 0..1 */
  uptime = 1;
  completedOk = 0;
  completedBad = 0;
  peakServed = 0;
  /** Нагрузка каждого сервера (по id), 0..∞: для лампочек и износа */
  serverLoad: Record<number, number> = {};
  /** Серверы, выключенные из-за нехватки питания (по id) */
  shed: Record<number, boolean> = {};
  /** С какого момента выделенный сервер перегружен (по id) — для автопереезда */
  overSince: Record<number, number> = {};

  // Счётчики для целей и сводок.
  private cleanedOnce = false;
  private acceptedAny = false;
  private acceptedRedundant = false;
  private survivedEvent = false;
  private breachCount = 0;
  private dayIncome = 0;
  private dayPenalty = 0;
  private dayCost = 0;
  private dayDemand = 0;
  private dayServed = 0;
  private lastDay = 1;
  private lastRebalanceDay = 0;
  private totalDemand = 0;
  private totalServed = 0;
  private offerTimer = 8;
  private nextId = 1;
  private rngState = 1;
  private out: SimEvent[] = [];

  // Журнал забега для проверки на сервере.
  /** Зерно генератора случайностей этого забега */
  seed = 1;
  /** Где стояли стартовые стойка и кондиционер */
  start: { rack: Pos; cooler: Pos };
  /** Сколько шагов TICK прошло */
  ticks = 0;
  /** Действия игрока: [номер шага, действие, аргументы] */
  actions: ReplayAction[] = [];
  /** Недоигранный остаток времени кадра (меньше одного шага) */
  private acc = 0;
  /** Идёт переигровка: действия не записываем повторно */
  private replaying = false;

  constructor(start: { rack: Pos; cooler: Pos }, seed = Date.now()) {
    this.seed = (seed >>> 0) || 1;
    this.rngState = this.seed;
    this.start = { rack: { ...start.rack }, cooler: { ...start.cooler } };
    this.wrapRecorded();
    this.addEmptyRack(start.rack);
    this.coolers.push({ id: this.nextId++, pos: { ...start.cooler }, dust: 0 });
    this.racks[0][0] = this.newServer('basic', true);
    // Первый клиент уже работает, второй ждёт ответа в почте.
    this.acceptContract(this.makeOffer({ name: 'КотоФото', demand: 6, sla: 0.9, days: 3, redundant: false }));
    this.offers.push(this.makeOffer({ name: 'ПиццаБот', demand: 8, sla: 0.95, days: 3, ttl: 150, redundant: false }));
    this.planEvents();
    this.addNews('info', 'Добро пожаловать! Читай письма, подписывай контракты и следи за лампочками.');
    this.recalc();
  }

  // ---------- Журнал забега и переигровка ----------

  /** Оборачивает действия игрока так, чтобы каждое попадало в журнал с номером шага. */
  private wrapRecorded() {
    const self = this as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const name of RECORDED) {
      const orig = self[name].bind(this);
      self[name] = (...args: unknown[]) => {
        if (!this.replaying && !this.gameOver) this.actions.push([this.ticks, name, JSON.parse(JSON.stringify(args))]);
        return orig(...args);
      };
    }
  }

  /** Запись забега для отправки на сервер. */
  replayData(): Replay {
    return { version: SIM_VERSION, seed: this.seed, start: this.start, ticks: this.ticks, actions: this.actions };
  }

  /**
   * Переиграть забег с нуля по записи. Используется сервером: он сам считает очки,
   * поэтому подделать результат на клиенте бесполезно.
   * @param maxTicks — предохранитель от слишком длинных записей
   */
  static replay(r: Replay, maxTicks = Infinity): Simulation {
    if (r.version !== SIM_VERSION) throw new Error('version');
    if (!Number.isInteger(r.ticks) || r.ticks < 0 || r.ticks > maxTicks) throw new Error('ticks');
    const sim = new Simulation(r.start, r.seed);
    sim.replaying = true;
    const self = sim as unknown as Record<string, (...args: unknown[]) => unknown>;
    let i = 0;
    for (let t = 0; t <= r.ticks; t++) {
      while (i < r.actions.length && r.actions[i][0] === t) {
        const [, name, args] = r.actions[i++];
        if (!(RECORDED as readonly string[]).includes(name)) throw new Error('action');
        self[name](...(Array.isArray(args) ? args : []));
      }
      if (i < r.actions.length && r.actions[i][0] < t) throw new Error('order');
      if (t < r.ticks && !sim.gameOver) {
        sim.tick(TICK);
        sim.ticks++;
      }
    }
    if (i !== r.actions.length) throw new Error('order');
    sim.replaying = false;
    return sim;
  }

  // ---------- Сохранение ----------

  toState(): SimState {
    const state = JSON.parse(JSON.stringify(this, (k, v) => (k === 'out' ? undefined : v)));
    return { ...state, version: STATE_VERSION };
  }

  static fromState(state: SimState): Simulation | null {
    if (!state || state.version !== STATE_VERSION) return null;
    const sim = new Simulation({ rack: { x: 0, y: 0 }, cooler: { x: 0, y: 0 } });
    const { version: _v, ...rest } = state;
    Object.assign(sim, rest);
    sim.replaying = false;
    sim.out = [];
    sim.recalc();
    return sim;
  }

  // ---------- Слоты стоек ----------

  /** Купить сервер или балансировщик в слот. Возвращает null при успехе или причину отказа. */
  buyServer(type: ServerTypeId, rack: number, slot: number): BuyError | null {
    if (this.gameOver) return 'game-over';
    const t = SERVER_TYPES[type];
    if (!this.racks[rack] || this.racks[rack][slot] !== null) return 'occupied';
    if (t.isLB && this.rackHasLB(rack, true)) return 'lb-exists';
    if (this.rackPower(rack) + t.power > BALANCE.rackPowerLimit) return 'rack-power';
    if (this.powerReserved + t.power > this.supply) return 'room-power';
    if (this.money < t.cost) return 'money';
    this.money -= t.cost;
    this.racks[rack][slot] = this.newServer(type, false);
    this.recalc();
    return null;
  }

  /** Установка закончена: железо начинает работать. */
  installServer(rack: number, slot: number): boolean {
    const s = this.racks[rack]?.[slot];
    if (!s || s.online) return false;
    s.online = true;
    s.installedAt = this.time;
    this.validateHosts(true);
    this.recalc();
    return true;
  }

  /** Сколько вернут за сервер при продаже. Сломанный стоит вдвое меньше. */
  sellPrice(s: Server): number {
    const base = SERVER_TYPES[s.type].cost * BALANCE.sellRefund;
    return Math.round(s.broken ? base / 2 : base);
  }

  sellServer(rack: number, slot: number): boolean {
    if (this.gameOver) return false;
    const s = this.racks[rack]?.[slot];
    if (!s || !s.online) return false;
    this.money += this.sellPrice(s);
    this.racks[rack][slot] = null;
    this.validateHosts(SERVER_TYPES[s.type].isLB === true);
    this.recalc();
    return true;
  }

  repairCost(s: Server): number {
    return Math.round(SERVER_TYPES[s.type].cost * BALANCE.repairCostShare);
  }

  /** Оплатить ремонт (сам ремонт делает персонаж). */
  payRepair(rack: number, slot: number): BuyError | null {
    const s = this.racks[rack]?.[slot];
    if (!s || !s.broken) return 'occupied';
    const cost = this.repairCost(s);
    if (this.money < cost) return 'money';
    this.money -= cost;
    return null;
  }

  repairServer(rack: number, slot: number): boolean {
    const s = this.racks[rack]?.[slot];
    if (!s || !s.broken) return false;
    s.broken = false;
    s.stress = 0;
    this.validateHosts(false);
    this.recalc();
    return true;
  }

  // ---------- Стойки, кондиционеры, питание, комната ----------

  buyRack(pos: Pos): BuyError | null {
    if (this.gameOver) return 'game-over';
    if (!this.canBuyRack()) return 'limit';
    if (this.money < BALANCE.rackCost) return 'money';
    this.money -= BALANCE.rackCost;
    this.addEmptyRack(pos);
    this.recalc();
    return null;
  }

  canBuyRack(): boolean {
    return this.racks.length < BALANCE.maxRacks;
  }

  buyCooler(pos: Pos): BuyError | null {
    if (this.gameOver) return 'game-over';
    if (this.coolers.length >= BALANCE.maxCoolers) return 'limit';
    if (this.powerReserved + BALANCE.coolerDraw > this.supply) return 'room-power';
    if (this.money < BALANCE.coolerCost) return 'money';
    this.money -= BALANCE.coolerCost;
    this.coolers.push({ id: this.nextId++, pos: { ...pos }, dust: 0 });
    this.recalc();
    return null;
  }

  sellCooler(index: number): boolean {
    if (this.gameOver || !this.coolers[index]) return false;
    this.coolers.splice(index, 1);
    this.money += BALANCE.coolerCost * BALANCE.sellRefund;
    this.recalc();
    return true;
  }

  cleanCooler(index: number): boolean {
    const c = this.coolers[index];
    if (!c) return false;
    c.dust = 0;
    this.cleanedOnce = true;
    this.recalc();
    return true;
  }

  /** Насколько кондиционер «достаёт» до точки: 1 вплотную, 0 на краю радиуса и дальше. */
  private coolerReach(c: Cooler, p: Pos): number {
    const d = Math.hypot(c.pos.x - p.x, c.pos.y - p.y);
    return Math.max(0, 1 - d / BALANCE.coolerRadius);
  }

  /** Кому и сколько холода (кВт) отдаёт кондиционер: делит мощность между стойками в радиусе по близости и их теплу. */
  coolerShares(index: number): { rack: number; kw: number }[] {
    const c = this.coolers[index];
    if (!c) return [];
    // Холод забирают те, кто греется: доля стойки ~ близость × её тепло. Пустой стойке холод не нужен.
    const w = this.rackPos.map((p, r) => this.coolerReach(c, p) * ((this.rackHeat[r] ?? 0) + 0.05));
    const total = w.reduce((a, b) => a + b, 0);
    if (total <= 0) return [];
    const power = BALANCE.coolerPower * this.coolerEfficiency(c);
    return w.map((x, rack) => ({ rack, kw: (power * x) / total })).filter((s) => s.kw > 0);
  }

  coolerEfficiency(c: Cooler): number {
    const heat = this.activeEvent('heatwave') ? 0.75 : 1;
    return (1 - c.dust * BALANCE.coolerDustLoss) * heat;
  }

  get maxSupply(): number {
    return this.roomTier > 0 ? BALANCE.maxSupply : BALANCE.smallRoomMaxSupply;
  }

  /** Расширить ввод питания в комнату. */
  upgradeSupply(): BuyError | null {
    if (this.gameOver) return 'game-over';
    if (this.supply >= this.maxSupply) return 'limit';
    if (this.money < BALANCE.supplyStepCost) return 'money';
    this.money -= BALANCE.supplyStepCost;
    this.supply += BALANCE.supplyStep;
    this.recalc();
    return null;
  }

  /** Снести стену: открыть всю комнату. */
  expandRoom(): BuyError | null {
    if (this.gameOver) return 'game-over';
    if (this.roomTier > 0) return 'limit';
    if (this.money < BALANCE.expansionCost) return 'money';
    this.money -= BALANCE.expansionCost;
    this.roomTier = 1;
    this.push('info', 'Стена снесена: серверная стала вдвое больше');
    return null;
  }

  // ---------- Почта и контракты ----------

  acceptOffer(id: number): boolean {
    const i = this.offers.findIndex((o) => o.id === id);
    if (i < 0 || this.gameOver) return false;
    const [offer] = this.offers.splice(i, 1);
    const c = this.acceptContract(offer);
    this.acceptedAny = true;
    if (offer.redundant) this.acceptedRedundant = true;
    this.push('info', `Контракт с ${offer.name} подписан`);
    this.recalc();
    const where = c.host?.kind === 'pool' ? `в пул стойки ${c.host.rack + 1}` : c.host ? 'на выделенный сервер' : 'никуда: нет серверов';
    this.push('info', `${c.name} заселён ${where}`);
    return true;
  }

  declineOffer(id: number): void {
    this.offers = this.offers.filter((o) => o.id !== id);
  }

  /** Подсказка для ноутбука: куда ляжет клиент и хватит ли места на вечерний пик. */
  fitOffer(o: Offer): OfferFit {
    const peak = o.demand * (1 + BALANCE.dayAmplitude);
    const spare = this.hostSpares();
    const pools = spare.filter((h) => h.host.kind === 'pool');
    if (o.redundant) {
      if (pools.length === 0) return { ok: false, text: 'нужен балансировщик (резерв)' };
      const best = pools.reduce((a, b) => (b.spareRedundant > a.spareRedundant ? b : a));
      if (best.spareRedundant >= peak) return { ok: true, text: `ляжет в пул с резервом` };
      return { ok: false, text: `в пуле не хватит ${Math.ceil(peak - Math.max(0, best.spareRedundant))} rps с резервом` };
    }
    const fitPool = pools.find((h) => h.spare >= peak);
    if (fitPool) return { ok: true, text: 'ляжет в пул' };
    const singles = spare.filter((h) => h.host.kind === 'server' && h.spare >= peak);
    if (singles.length > 0) return { ok: true, text: 'влезет на один сервер' };
    const maxSingle = Math.max(0, ...this.allWorkingSingles().map((s) => SERVER_TYPES[s.type].capacity));
    if (pools.length === 0 && peak > maxSingle) {
      return { ok: false, text: `не влезет ни в один сервер: нужен Pro или балансир` };
    }
    const most = Math.max(0, ...spare.map((h) => h.spare));
    return { ok: false, text: `не хватит ${Math.ceil(peak - most)} rps на пик` };
  }

  /** Сколько клиент платит в секунду, если всё обслужено. */
  contractRate(c: Contract): number {
    const k = c.redundant && c.redundancyOk ? BALANCE.redundancyPriceK : 1;
    return c.now * c.price * k;
  }

  // ---------- Чтение состояния ----------

  /** Час игровых суток, 0..24 */
  get hour(): number {
    return ((this.time / BALANCE.dayLengthSec) * 24 + 8) % 24;
  }

  get day(): number {
    return Math.floor(((this.time / BALANCE.dayLengthSec) * 24 + 8) / 24) + 1;
  }

  /** Время симуляции для дня и часа (день начинается в 08:00). */
  timeAt(day: number, hour: number): number {
    return (((day - 1) * 24 + hour - 8) / 24) * BALANCE.dayLengthSec;
  }

  /** Множитель нагрузки по времени суток: пик вечером, провал ночью. */
  get dayFactor(): number {
    const phase = ((this.hour - 12) / 24) * Math.PI * 2;
    return 1 + BALANCE.dayAmplitude * Math.sin(phase);
  }

  /** Доля обслуженных запросов за всю игру. */
  get uptimeTotal(): number {
    return this.totalDemand > 0 ? this.totalServed / this.totalDemand : 1;
  }

  get serverCount(): number {
    return this.racks.reduce((n, r) => n + r.filter((s) => s && !SERVER_TYPES[s.type].isLB).length, 0);
  }

  get currentGoal(): GoalDef | null {
    return GOALS.find((g) => !this.goalsDone.includes(g.id)) ?? null;
  }

  isWorking(s: Server | null): boolean {
    return !!s && s.online && !s.broken && !this.shed[s.id];
  }

  rackHasLB(rack: number, includePending = false): boolean {
    return this.racks[rack].some((s) => s && SERVER_TYPES[s.type].isLB && (includePending || this.isWorking(s)));
  }

  /** Работающая мощность стойки, rps (с учётом жары и лимита балансировщика). */
  rackCapacity(rack: number): number {
    const raw = this.racks[rack].reduce((c, s) => c + (this.isWorking(s) ? SERVER_TYPES[s!.type].capacity : 0), 0);
    const cap = raw * (this.rackFactor[rack] ?? 1);
    return Math.round(this.rackHasLB(rack) ? Math.min(cap, BALANCE.lbCapacity) : cap);
  }

  /** Сколько клиентов (rps) обслуживает стойка прямо сейчас. */
  rackServed(rack: number): { load: number; served: number } {
    let load = 0;
    let served = 0;
    for (const c of this.contracts) {
      if (!c.host || this.hostRack(c.host) !== rack) continue;
      load += c.now;
      served += c.now * c.served;
    }
    return { load, served };
  }

  /** Сколько кВт забронировано в стойке (включая ещё не поставленное). */
  rackPower(rack: number): number {
    return this.racks[rack].reduce((p, s) => p + (s ? SERVER_TYPES[s.type].power : 0), 0);
  }

  /** Клиенты, живущие на этом сервере (или в его пуле). */
  clientsOf(rack: number, serverId: number): Contract[] {
    const pool = this.rackHasLB(rack);
    return this.contracts.filter((c) =>
      c.host?.kind === 'pool' ? pool && c.host.rack === rack : c.host?.kind === 'server' && c.host.serverId === serverId,
    );
  }

  activeEvent(kind: GameEventKind): GameEvent | undefined {
    return this.events.find((e) => e.kind === kind && e.active);
  }

  /** Ближайшее объявленное, но ещё не начавшееся событие. */
  get upcomingEvent(): GameEvent | undefined {
    return this.events.find((e) => e.announced && !e.active && !e.done);
  }

  get currentEvent(): GameEvent | undefined {
    return this.events.find((e) => e.active);
  }

  /** Стоимость оборудования по цене покупки. */
  get equipmentValue(): number {
    let v = this.racks.length * BALANCE.rackCost + this.coolers.length * BALANCE.coolerCost;
    for (const r of this.racks) for (const s of r) if (s) v += SERVER_TYPES[s.type].cost;
    return v;
  }

  get netWorth(): number {
    return Math.max(0, this.money + this.equipmentValue * 0.5);
  }

  /** Итог забега и очки (формула — docs/GAME_DESIGN.md, раздел 12). */
  result(): RunResult {
    const B = BALANCE;
    let score =
      this.netWorth * this.uptimeTotal +
      B.scorePerOk * this.completedOk -
      B.scorePerBad * this.completedBad +
      B.scorePerGoal * this.goalsDone.length;
    if (this.bankrupt) score *= B.bankruptScoreK;
    return {
      score: Math.max(0, Math.round(score)),
      days: Math.min(B.runDays, this.day),
      uptime: this.uptimeTotal,
      completedOk: this.completedOk,
      completedBad: this.completedBad,
      peakRps: Math.round(this.peakServed),
      netWorth: Math.round(this.netWorth),
      goalsDone: this.goalsDone.length,
      bankrupt: this.bankrupt,
    };
  }

  /** Клиенты сервера (или его пула) от крупных к мелким — из них игрок выбирает, кого переселить. */
  movableClients(rack: number, serverId: number): Contract[] {
    return this.clientsOf(rack, serverId).sort((a, b) => b.now - a.now);
  }

  /** Снять закрепление: клиент снова под управлением автоматики. */
  unpinContract(contractId: number): boolean {
    const c = this.contracts.find((k) => k.id === contractId);
    if (!c || !c.pinned) return false;
    c.pinned = false;
    return true;
  }

  /**
   * Переселить клиента руками на сервер (или в пул, если стойка с балансировщиком).
   * Возвращает текст ошибки или null.
   */
  moveContract(contractId: number, rack: number, serverId: number): string | null {
    const c = this.contracts.find((k) => k.id === contractId);
    if (!c) return 'Клиент уже ушёл';
    const f = this.findServer(serverId);
    if (!f || f.rack !== rack || !this.isWorking(f.s)) return 'Сервер не работает';
    const host: Host = this.rackHasLB(rack) ? { kind: 'pool', rack } : { kind: 'server', serverId };
    c.host = host;
    c.downSince = null;
    c.pinned = true;
    this.recalc();
    this.push('info', `${c.name} переселён ${host.kind === 'pool' ? `в пул стойки ${rack + 1}` : `на сервер в стойке ${rack + 1}`}`);
    return null;
  }

  /** Перераспределить клиентов прямо сейчас, не дожидаясь ночи. */
  rebalanceNow(): BuyError | null {
    if (this.gameOver) return 'game-over';
    if (this.money < BALANCE.rebalanceCost) return 'money';
    this.money -= BALANCE.rebalanceCost;
    this.rebalanceAll();
    this.recalc();
    this.push('info', 'Клиенты перераспределены');
    return null;
  }

  /**
   * Самая важная проблема в серверной с причиной и подсказкой.
   * Порядок — по срочности: сначала то, что прямо сейчас теряет деньги.
   */
  advice(): Advice | null {
    const B = BALANCE;
    // 1. Сгоревшие серверы.
    for (let r = 0; r < this.racks.length; r++) {
      if (this.racks[r].some((s) => s?.broken)) {
        return { level: 'bad', text: `Сгорел сервер в стойке ${r + 1}: подойди и нажми E, чтобы починить` };
      }
    }
    // 2. Клиент лежит без хоста.
    const down = this.contracts.find((c) => !c.host || c.served === 0);
    if (down) {
      return { level: 'bad', text: `${down.name} лежит: нет свободного сервера. Поставь сервер` };
    }
    // 3. Перегруженный выделенный сервер или пул.
    let worst: { load: number; rack: number; s: Server } | null = null;
    this.racks.forEach((rack, ri) =>
      rack.forEach((s) => {
        if (!s || !this.isWorking(s) || s.type === 'lb') return;
        const l = this.serverLoad[s.id] ?? 0;
        if (l > 1 && (!worst || l > worst.load)) worst = { load: l, rack: ri, s };
      }),
    );
    if (worst) {
      const w = worst as { load: number; rack: number; s: Server };
      const pct = Math.round(w.load * 100);
      if (this.rackHasLB(w.rack)) {
        return { level: 'bad', text: `Пул стойки ${w.rack + 1} перегружен (${pct}%): добавь сервер в эту стойку` };
      }
      const who = this.clientsOf(w.rack, w.s.id).map((c) => c.name).join(', ');
      return {
        level: 'bad',
        text: `${SERVER_TYPES[w.s.type].name} в стойке ${w.rack + 1} перегружен (${pct}%: ${who}). Кликни по нему и отнеси клиента на свободный сервер`,
      };
    }
    // 4. Жара.
    // 4. Жара — по стойкам: где горячее всего и почему.
    let hotR = -1;
    this.rackTemp.forEach((t, r) => {
      if (t > B.throttleFrom && (hotR < 0 || t > this.rackTemp[hotR])) hotR = r;
    });
    if (hotR >= 0) {
      const t = this.rackTemp[hotR];
      const near = this.coolers.some((c) => this.coolerReach(c, this.rackPos[hotR]) > 0);
      const dusty = this.coolers.some((c) => c.dust > 0.4 && this.coolerReach(c, this.rackPos[hotR]) > 0);
      const fix = !near ? 'до неё не достаёт ни один кондиционер — поставь рядом' : dusty ? 'почисти фильтр ближнего кондиционера (E)' : 'поставь ещё кондиционер рядом';
      return { level: t > B.stressTemp ? 'bad' : 'warn', text: `Стойка ${hotR + 1} перегрета (${t.toFixed(0)}°C): ${fix}` };
    }
    const short = this.rackHeat.findIndex((h, r) => h > (this.rackCool[r] ?? 0) + 0.05);
    if (short >= 0) {
      return {
        level: 'warn',
        text: `Стойке ${short + 1} не хватает холода (тепло ${this.rackHeat[short].toFixed(1)} > холод ${this.rackCool[short].toFixed(1)} кВт): скоро нагреется`,
      };
    }
    // 5. Резерв не выполняется.
    const noRed = this.contracts.find((c) => c.redundant && !c.redundancyOk);
    if (noRed) {
      return { level: 'warn', text: `${noRed.name} без резерва N+1: добавь сервер в его пул — иначе платит без надбавки` };
    }
    // 6. На вечерний пик не хватит.
    const peak = this.contracts.reduce((d, c) => d + c.demand, 0) * (1 + B.dayAmplitude);
    if (peak > this.capacity) {
      return { level: 'warn', text: `На вечерний пик не хватит ${Math.ceil(peak - this.capacity)} rps: докупи серверы` };
    }
    const dusty = this.coolers.find((c) => c.dust > 0.6);
    if (dusty) return { level: 'warn', text: 'Кондиционер забит пылью: подойди и нажми E' };
    if (this.powerReserved > this.supply * 0.9) {
      return { level: 'warn', text: 'Питание почти кончилось: расширь ввод (кнопка слева)' };
    }
    // 7. Письма.
    if (this.offers.length > 0) {
      return { level: 'info', text: `Ждёт письмо (${this.offers.length}): подойди к столу и нажми E` };
    }
    return null;
  }

  /** Сдаться: закончить год досрочно. */
  surrender(): void {
    if (this.gameOver) return;
    this.gameOver = true;
    this.finished = true;
    this.push('finished', 'Год закрыт досрочно');
  }

  // ---------- Шаг симуляции ----------

  step(dt: number): void {
    if (this.gameOver || dt <= 0) return;
    // Время кадра копим и проигрываем ровными шагами TICK: так забег можно переиграть точь-в-точь.
    this.acc += dt;
    while (this.acc >= TICK) {
      this.acc -= TICK;
      this.tick(TICK);
      this.ticks++;
      if (this.gameOver) return;
    }
  }

  drainEvents(): SimEvent[] {
    const e = this.out;
    this.out = [];
    return e;
  }

  private tick(dt: number): void {
    this.time += dt;
    this.stepEvents();
    this.validateHosts(false);
    this.recalc();
    if (this.autoMigrate()) this.recalc();

    this.totalDemand += this.demand * dt;
    this.totalServed += this.servedRps * dt;
    this.dayDemand += this.demand * dt;
    this.dayServed += this.servedRps * dt;
    this.peakServed = Math.max(this.peakServed, this.servedRps);
    if (this.demand > 0) {
      const k = Math.min(1, dt / BALANCE.dayLengthSec);
      this.uptime += (this.servedRatio - this.uptime) * k;
    }
    this.money += (this.incomePerSec - this.penaltyPerSec - this.costPerSec) * dt;
    this.dayIncome += this.incomePerSec * dt;
    this.dayPenalty += this.penaltyPerSec * dt;
    this.dayCost += this.costPerSec * dt;

    const dropped = 1 - this.servedRatio;
    if (dropped < 0.001) this.reputation += BALANCE.repGainPerSec * dt;
    else this.reputation -= dropped * BALANCE.repLossPerSec * dt;
    this.reputation = Math.max(0, Math.min(100, this.reputation));

    this.stepContracts(dt);
    this.stepOffers(dt);
    this.stepThermal(dt);
    this.stepClock();
    this.stepGoals();
    this.recalc();

    if (this.money < BALANCE.bankruptAt) {
      this.gameOver = true;
      this.bankrupt = true;
      this.push('bankrupt', 'Банкротство: долги превысили лимит');
    }
  }

  // ---------- Часы: новый день, ночной ребаланс, конец года ----------

  private stepClock() {
    const day = this.day;
    if (day !== this.lastDay) {
      this.onNewDay(this.lastDay, day);
      this.lastDay = day;
    }
    // Ночное перераспределение в 03:00 (это ещё «вчерашний» игровой день).
    if (this.hour >= BALANCE.rebalanceHour && this.hour < 8 && this.lastRebalanceDay !== day) {
      this.lastRebalanceDay = day;
      this.rebalanceAll();
      this.push('info', 'Ночное перераспределение клиентов');
    }
  }

  private onNewDay(prev: number, day: number) {
    const up = this.dayDemand > 0 ? (this.dayServed / this.dayDemand) * 100 : 100;
    const net = this.dayIncome - this.dayPenalty - this.dayCost;
    this.addNews(
      'report',
      `Сводка дня ${prev}: доход $${Math.round(this.dayIncome)}, штрафы $${Math.round(this.dayPenalty)}, ` +
        `расходы $${Math.round(this.dayCost)}, итого ${net >= 0 ? '+' : ''}$${Math.round(net)}. Аптайм ${up.toFixed(2)}%.`,
    );
    this.dayIncome = this.dayPenalty = this.dayCost = this.dayDemand = this.dayServed = 0;

    if (day > BALANCE.runDays) {
      this.gameOver = true;
      this.finished = true;
      this.push('finished', 'Год закрыт!');
      return;
    }
    this.push('new-day', `День ${day} из ${BALANCE.runDays}`);
    // Объявляем завтрашние события.
    for (const e of this.events) {
      if (!e.announced && e.start >= this.timeAt(day + 1, 0) - BALANCE.dayLengthSec && e.start < this.timeAt(day + 2, 8)) {
        this.announce(e);
      }
    }
  }

  // ---------- События ----------

  private planEvents() {
    let day = BALANCE.firstEventDay;
    let i = 0;
    while (day <= BALANCE.runDays) {
      const kind = EVENT_PLAN[i % EVENT_PLAN.length];
      let startHour = 0;
      let length = 3;
      if (kind === 'sale') {
        startHour = 18;
        length = 4;
      } else if (kind === 'viral') {
        startHour = 12 + Math.floor(this.rand() * 8);
      } else if (kind === 'outage') {
        startHour = 13 + Math.floor(this.rand() * 6);
      } else if (kind === 'heatwave') {
        startHour = 8;
        length = 24;
      } else if (kind === 'disks') {
        startHour = 8;
        length = 24;
      }
      const start = this.timeAt(day, startHour);
      const end = start + (length / 24) * BALANCE.dayLengthSec;
      this.events.push({
        id: this.nextId++,
        kind,
        start,
        end,
        contractId: null,
        contractName: null,
        announced: false,
        active: false,
        done: false,
        breachesAtStart: 0,
        fireAt: this.timeAt(day, 10 + this.rand() * 10),
        fired: false,
      });
      day += this.rand() < 0.5 ? 1 : 2;
      i++;
    }
  }

  private announce(e: GameEvent) {
    e.announced = true;
    if (e.kind === 'sale') {
      // Распродажа у самого крупного клиента, который ещё будет с нами.
      const c = [...this.contracts].filter((k) => k.endsAt > e.end).sort((a, b) => b.demand - a.demand)[0];
      if (!c) {
        e.kind = 'viral';
      } else {
        e.contractId = c.id;
        e.contractName = c.name;
      }
    }
    const when = `завтра ${this.fmtHour(e.start)}`;
    const text: Record<GameEventKind, string> = {
      sale: `Прогноз: ${when} распродажа у ${e.contractName} — их трафик ×3 на 4 часа. Подготовь мощность.`,
      viral: `Прогноз: ${when} вирусный ролик — трафик всех клиентов ×1.5 на 3 часа.`,
      heatwave: 'Прогноз: завтра жара — стены не охлаждают, кондиционеры слабее на 25%.',
      disks: 'Поставщик отозвал партию дисков: завтра днём сгорит один Basic. Держи резерв и деньги на ремонт.',
      outage: `Прогноз: ${when} ремонт электросети — ввод питания −30% на 3 часа. Лишние серверы погаснут.`,
    };
    this.addNews('forecast', text[e.kind]);
    this.push('news', `Новости: ${EVENT_TITLE[e.kind]} завтра`);
  }

  private stepEvents() {
    for (const e of this.events) {
      if (e.done) continue;
      if (!e.active && this.time >= e.start) {
        if (!e.announced) this.announce(e);
        e.active = true;
        e.breachesAtStart = this.breachCount;
        this.push('event', `Началось: ${EVENT_TITLE[e.kind]}`);
      }
      if (e.active && e.kind === 'disks' && !e.fired && this.time >= e.fireAt) {
        e.fired = true;
        this.fireDisks();
      }
      if (e.active && this.time >= e.end) {
        e.active = false;
        e.done = true;
        const clean = this.breachCount === e.breachesAtStart;
        if (clean) this.survivedEvent = true;
        this.push(clean ? 'contract-ok' : 'warning', `${EVENT_TITLE[e.kind]} закончилось${clean ? ' без нарушений' : ''}`);
      }
    }
  }

  private fireDisks() {
    let victim: { rack: number; s: Server } | null = null;
    this.racks.forEach((rack, ri) =>
      rack.forEach((s) => {
        if (s && s.type === 'basic' && this.isWorking(s) && (!victim || s.stress > victim.s.stress)) victim = { rack: ri, s };
      }),
    );
    if (!victim) {
      this.push('info', 'Брак дисков: Basic-ов нет, повезло');
      return;
    }
    const v = victim as { rack: number; s: Server };
    v.s.broken = true;
    v.s.stress = BALANCE.stressMax;
    this.push('warning', `Брак диска: сгорел Basic в стойке ${v.rack + 1}`);
  }

  /** Множитель нагрузки клиента от событий. */
  private eventMult(c: Contract): number {
    let k = 1;
    if (this.activeEvent('viral')) k *= 1.5;
    const sale = this.activeEvent('sale');
    if (sale && sale.contractId === c.id) k *= 3;
    return k;
  }

  // ---------- Контракты и письма ----------

  private stepContracts(dt: number) {
    const growth = 1 + BALANCE.clientGrowthPerSec * dt;

    this.contracts = this.contracts.filter((c) => {
      c.demand *= growth;
      // Клиенты не уходят при перегрузе: сидят до конца срока и штрафуют.
      // Аптайм за весь контракт с форой: короткий всплеск не рушит SLA, долгий перегруз — рушит.
      c.servedSum += c.now * c.served * dt;
      c.demandSum += c.now * dt;
      c.uptime = (c.servedSum + c.credit) / (c.demandSum + c.credit);
      const wasBreached = c.breached;
      c.breached = c.uptime < c.sla;
      if (c.breached && !wasBreached) {
        this.breachCount++;
        this.push('contract-bad', `${c.name}: SLA нарушен, штрафы!`);
      }
      const rate = this.contractRate(c);
      c.earned += rate * c.served * dt;
      if (c.breached) c.penalties += rate * BALANCE.slaPenaltyShare * dt;

      if (this.time < c.endsAt) return true;

      if (c.breached) {
        this.completedBad++;
        this.reputation = Math.max(0, this.reputation - BALANCE.repForFailure);
        this.push('contract-bad', `${c.name} ушёл недовольным`);
      } else {
        this.completedOk++;
        this.reputation = Math.min(100, this.reputation + BALANCE.repForSuccess);
        this.push('contract-ok', `${c.name}: контракт закрыт успешно`);
        if (this.rand() < 0.7 && this.offers.length < BALANCE.maxOffers) {
          const i = SLA_TIERS.findIndex((t) => t.sla >= c.sla);
          const next = Math.min(SLA_TIERS.length - 1, i + (this.rand() < 0.5 ? 1 : 0));
          this.addOffer(
            this.makeOffer({
              name: c.name,
              demand: c.demand * 1.3,
              sla: SLA_TIERS[next].sla,
              redundant: c.redundant || (this.day >= 8 && this.rand() < 0.4),
              renewal: true,
            }),
          );
        }
      }
      return false;
    });
  }

  private stepOffers(dt: number) {
    const before = this.offers.length;
    this.offers = this.offers.filter((o) => o.expiresAt > this.time);
    if (this.offers.length < before) this.push('info', 'Письмо без ответа: клиент ушёл');

    // Письма приходят тем чаще, чем выше репутация.
    this.offerTimer -= dt * (0.3 + (this.reputation / 100) * 1.4);
    if (this.offerTimer <= 0) {
      this.offerTimer = BALANCE.offerEverySec * (0.6 + this.rand() * 0.8);
      if (this.offers.length < BALANCE.maxOffers) this.addOffer(this.makeOffer({}));
    }
  }

  private addOffer(o: Offer) {
    this.offers.push(o);
    this.push('mail', `Письмо от ${o.name}${o.renewal ? ' (продление)' : ''}`);
  }

  private makeOffer(
    o: Partial<Pick<Offer, 'name' | 'demand' | 'sla' | 'days' | 'renewal' | 'redundant'>> & { ttl?: number },
  ): Offer {
    const day = this.day;
    // Размер клиентов растёт по ходу года (docs/GAME_DESIGN.md, раздел 4).
    const max = day < 4 ? 12 : day < 8 ? 35 : day < 12 ? 90 : 160;
    const min = day < 4 ? 4 : max * 0.3;
    const demand = o.demand ?? min + Math.pow(this.rand(), 1.6) * (max - min);
    const redundant = o.redundant ?? (day >= 5 && this.rand() < (day >= 8 ? 0.4 : 0.25));
    const tier =
      o.sla !== undefined
        ? (SLA_TIERS.find((t) => t.sla === o.sla) ?? SLA_TIERS[1])
        : SLA_TIERS[Math.floor(this.rand() * SLA_TIERS.length)];
    const price = BALANCE.pricePerRps * tier.priceK * (0.85 + this.rand() * 0.3);
    return {
      id: this.nextId++,
      name: o.name ?? CLIENT_NAMES[Math.floor(this.rand() * CLIENT_NAMES.length)],
      demand,
      price: Math.round(price * 100) / 100,
      days: o.days ?? 2 + Math.floor(this.rand() * 4),
      sla: tier.sla,
      redundant,
      expiresAt: this.time + (o.ttl ?? BALANCE.offerTtlSec),
      renewal: o.renewal ?? false,
    };
  }

  private acceptContract(o: Offer): Contract {
    const c: Contract = {
      id: o.id,
      name: o.name,
      demand: o.demand,
      price: o.price,
      sla: o.sla,
      redundant: o.redundant,
      startedAt: this.time,
      endsAt: this.time + o.days * BALANCE.dayLengthSec,
      host: null,
      downSince: null,
      uptime: 1,
      servedSum: 0,
      demandSum: 0,
      credit: o.demand * BALANCE.slaCreditSec,
      breached: false,
      earned: 0,
      penalties: 0,
      now: o.demand,
      served: 1,
      redundancyOk: false,
      pinned: false,
    };
    this.contracts.push(c);
    this.recalc();
    c.host = this.chooseHost(c);
    return c;
  }

  // ---------- Хостинг: кто где живёт ----------

  private hostRack(h: Host): number {
    if (h.kind === 'pool') return h.rack;
    return this.findServer(h.serverId)?.rack ?? -1;
  }

  private findServer(id: number): { rack: number; slot: number; s: Server } | null {
    for (let r = 0; r < this.racks.length; r++) {
      for (let i = 0; i < this.racks[r].length; i++) {
        const s = this.racks[r][i];
        if (s && s.id === id) return { rack: r, slot: i, s };
      }
    }
    return null;
  }

  private allWorkingSingles(): Server[] {
    const out: Server[] = [];
    this.racks.forEach((rack, ri) => {
      if (this.rackHasLB(ri)) return;
      for (const s of rack) if (this.isWorking(s) && !SERVER_TYPES[s!.type].isLB) out.push(s!);
    });
    return out;
  }

  /** Номинальная ёмкость хоста (без жары) — по ней планируем заселение. */
  private nominalCapacity(h: Host): number {
    if (h.kind === 'server') {
      const f = this.findServer(h.serverId);
      return f && this.isWorking(f.s) ? SERVER_TYPES[f.s.type].capacity : 0;
    }
    return Math.min(this.poolRaw(h.rack), BALANCE.lbCapacity);
  }

  /** Сумма мощностей рабочих серверов стойки, без жары и лимита балансировщика. */
  private poolRaw(rack: number): number {
    return this.racks[rack].reduce((c, s) => c + (this.isWorking(s) ? SERVER_TYPES[s!.type].capacity : 0), 0);
  }

  /** Самый мощный сервер пула — для проверки резерва N+1. */
  private poolLargest(rack: number): number {
    return Math.max(0, ...this.racks[rack].filter((s) => this.isWorking(s)).map((s) => SERVER_TYPES[s!.type].capacity));
  }

  private hostValid(h: Host): boolean {
    if (h.kind === 'pool') return h.rack < this.racks.length && this.rackHasLB(h.rack);
    const f = this.findServer(h.serverId);
    return !!f && this.isWorking(f.s) && !this.rackHasLB(f.rack);
  }

  /** Все возможные хосты и сколько на них свободно на вечерний пик. */
  private hostSpares(exclude?: Contract): { host: Host; spare: number; spareRedundant: number }[] {
    const peakOf = (c: Contract) => c.demand * (1 + BALANCE.dayAmplitude);
    const out: { host: Host; spare: number; spareRedundant: number }[] = [];
    const same = (a: Host, b: Host | null) =>
      !!b && a.kind === b.kind && (a.kind === 'pool' ? a.rack === (b as { rack: number }).rack : a.serverId === (b as { serverId: number }).serverId);
    const loadOn = (h: Host) =>
      this.contracts.reduce((sum, c) => (c !== exclude && same(h, c.host) ? sum + peakOf(c) : sum), 0);
    this.racks.forEach((rack, ri) => {
      if (this.rackHasLB(ri)) {
        const h: Host = { kind: 'pool', rack: ri };
        const cap = this.nominalCapacity(h);
        const load = loadOn(h);
        // Резерв N+1: мощность пула без самого мощного сервера (и не больше лимита балансировщика).
        const capNoLargest = Math.min(BALANCE.lbCapacity, this.poolRaw(ri) - this.poolLargest(ri));
        out.push({ host: h, spare: cap - load, spareRedundant: capNoLargest - load });
      } else {
        for (const s of rack) {
          if (!this.isWorking(s) || SERVER_TYPES[s!.type].isLB) continue;
          const h: Host = { kind: 'server', serverId: s!.id };
          const spare = SERVER_TYPES[s!.type].capacity - loadOn(h);
          out.push({ host: h, spare, spareRedundant: -Infinity });
        }
      }
    });
    return out;
  }

  /** Правила заселения (docs/GAME_DESIGN.md, раздел 5). */
  private chooseHost(c: Contract): Host | null {
    const peak = c.demand * (1 + BALANCE.dayAmplitude);
    const spares = this.hostSpares(c);
    if (spares.length === 0) return null;
    const pools = spares.filter((h) => h.host.kind === 'pool');
    if (c.redundant && pools.length > 0) {
      const ok = pools.filter((p) => p.spareRedundant >= peak).sort((a, b) => a.spareRedundant - b.spareRedundant)[0];
      if (ok) return ok.host;
    }
    const pool = pools.filter((p) => p.spare >= peak).sort((a, b) => a.spare - b.spare)[0];
    if (pool) return pool.host;
    const single = spares
      .filter((h) => h.host.kind === 'server' && h.spare >= peak)
      .sort((a, b) => a.spare - b.spare)[0];
    if (single) return single.host;
    // Не влезает никуда с запасом — туда, где свободнее всего (будет перегруз, игрок увидит красное).
    return spares.sort((a, b) => b.spare - a.spare)[0].host;
  }

  /**
   * Проверка, что все клиенты живут на рабочих хостах.
   * @param immediate — переселять сразу (поставили/сняли балансировщик), без ожидания миграции
   */
  private validateHosts(immediate: boolean) {
    for (const c of this.contracts) {
      if (c.host && this.hostValid(c.host)) {
        c.downSince = null;
        continue;
      }
      // Сервер оказался в стойке с балансировщиком — клиент сразу вливается в пул.
      if (c.host?.kind === 'server') {
        const f = this.findServer(c.host.serverId);
        if (f && this.rackHasLB(f.rack)) {
          c.host = { kind: 'pool', rack: f.rack };
          c.downSince = null;
          continue;
        }
      }
      // Пул без балансировщика: клиенты переезжают на серверы этой же стойки сразу.
      if (c.host?.kind === 'pool' || immediate || c.host === null) {
        const h = this.chooseHost(c);
        if (h) {
          c.host = h;
          c.downSince = null;
          c.pinned = false; // прежнего места больше нет — закрепление снимаем
          continue;
        }
      }
      // Сервер сгорел или погас: клиент лежит, через migrationSec переезжает.
      if (c.downSince === null) c.downSince = this.time;
      if (this.time - c.downSince >= BALANCE.migrationSec) {
        const h = this.chooseHost(c);
        if (h) {
          c.host = h;
          c.downSince = null;
          c.pinned = false;
          this.push('info', `${c.name} переехал после сбоя`);
        }
      }
    }
  }

  /**
   * Автопереезд: если выделенный сервер перегружен дольше autoMigrateSec,
   * один его клиент переезжает туда, где он помещается с запасом 10%.
   * Клиенту больше одного сервера это не поможет — для него нужен балансировщик.
   */
  private autoMigrate(): boolean {
    let moved = false;
    const seen = new Set<number>();
    this.racks.forEach((rack, ri) => {
      if (this.rackHasLB(ri)) return;
      for (const s of rack) {
        if (!s || !this.isWorking(s) || SERVER_TYPES[s.type].isLB) continue;
        seen.add(s.id);
        const load = this.serverLoad[s.id] ?? 0;
        if (load <= 1) {
          delete this.overSince[s.id];
          continue;
        }
        const since = this.overSince[s.id];
        if (since === undefined) {
          this.overSince[s.id] = this.time;
          continue;
        }
        if (this.time - since < BALANCE.autoMigrateSec) continue;
        this.overSince[s.id] = this.time; // следующая попытка — не раньше чем через autoMigrateSec
        // Закреплённых руками не трогаем: раскладка игрока важнее автоматики.
        const clients = this.clientsOf(ri, s.id)
          .filter((c) => !c.pinned)
          .sort((a, b) => b.now - a.now);
        for (const c of clients) {
          const target = this.findRoom(c, s.id);
          if (!target) continue;
          c.host = target;
          c.downSince = null;
          moved = true;
          this.push('info', `${c.name} сам переехал: сервер был перегружен`);
          break;
        }
      }
    });
    for (const id of Object.keys(this.overSince)) if (!seen.has(Number(id))) delete this.overSince[Number(id)];
    return moved;
  }

  /** Где клиент поместится прямо сейчас с запасом 10% (кроме сервера exceptId). */
  private findRoom(c: Contract, exceptId: number): Host | null {
    const need = c.now * 1.1;
    let best: { host: Host; spare: number } | null = null;
    this.racks.forEach((rack, ri) => {
      if (this.rackHasLB(ri)) {
        const spare = this.rackCapacity(ri) - this.rackServed(ri).load;
        if (spare >= need && (!best || spare < best.spare)) best = { host: { kind: 'pool', rack: ri }, spare };
        return;
      }
      for (const s of rack) {
        if (!s || s.id === exceptId || !this.isWorking(s) || SERVER_TYPES[s.type].isLB) continue;
        const cap = SERVER_TYPES[s.type].capacity * (this.rackFactor[ri] ?? 1);
        const spare = cap - (this.serverLoad[s.id] ?? 0) * cap;
        if (spare >= need && (!best || spare < best.spare)) best = { host: { kind: 'server', serverId: s.id }, spare };
      }
    });
    return best ? (best as { host: Host }).host : null;
  }

  /** Ночное перераспределение: все клиенты заново, крупные и с резервом первыми. */
  private rebalanceAll() {
    // Закреплённые руками клиенты остаются на своих местах; остальных раскладываем заново вокруг них.
    const order = [...this.contracts]
      .filter((c) => !(c.pinned && c.host && this.hostValid(c.host)))
      .sort((a, b) => Number(b.redundant) - Number(a.redundant) || b.demand - a.demand);
    for (const c of order) c.host = null;
    for (const c of order) {
      c.host = this.chooseHost(c);
      c.downSince = null;
    }
  }

  // ---------- Тепло и износ ----------

  private stepThermal(dt: number) {
    const B = BALANCE;
    for (const c of this.coolers) c.dust = Math.min(1, c.dust + dt / (B.coolerDustDays * B.dayLengthSec));

    // У каждой стойки своя температура: лишнее тепло греет её быстро, остывает она медленно.
    this.racks.forEach((_, ri) => {
      let t = this.rackTemp[ri] ?? B.ambientTemp;
      const excess = (this.rackHeat[ri] ?? 0) - (this.rackCool[ri] ?? 0);
      const rate = excess > 0 ? B.tempPerKw : B.tempPerKw * B.coolDownShare;
      t += excess * rate * dt;
      this.rackTemp[ri] = Math.max(B.ambientTemp, Math.min(B.maxTemp, t));
    });
    this.temperature = Math.max(B.ambientTemp, ...this.rackTemp);

    this.racks.forEach((rack, ri) => {
      const rt = this.rackTemp[ri] ?? B.ambientTemp;
      const hot = rt > B.stressTemp ? (rt - B.stressTemp) / 10 : 0;
      rack.forEach((s) => {
        if (!this.isWorking(s) || SERVER_TYPES[s!.type].isLB) return;
        const server = s!;
        const load = this.serverLoad[server.id] ?? 0;
        const pressure = (load > 1 ? B.overloadStress * Math.min(2, load) : 0) + hot;
        if (pressure > 0) server.stress += pressure * server.fragility * dt;
        else server.stress = Math.max(0, server.stress - B.stressRecovery * dt);
        if (server.stress >= B.stressMax) {
          server.broken = true;
          server.stress = B.stressMax;
          this.push('warning', `Сгорел ${SERVER_TYPES[server.type].name} в стойке ${ri + 1}!`);
        }
      });
    });
  }

  // ---------- Цели ----------

  private stepGoals() {
    const goal = this.currentGoal;
    if (!goal) return;
    const done = (() => {
      switch (goal.id) {
        case 'first-contract':
          return this.acceptedAny;
        case 'second-server':
          return this.allServers().filter((s) => this.isWorking(s) && s.type !== 'lb').length >= 2;
        case 'clean-cooler':
          return this.cleanedOnce;
        case 'serve-60':
          return this.servedRps >= 60 && this.servedRatio >= 0.999;
        case 'install-lb':
          return this.racks.some((_, i) => this.rackHasLB(i));
        case 'redundant-contract':
          return this.acceptedRedundant;
        case 'close-3':
          return this.completedOk >= 3;
        case 'survive-event':
          return this.survivedEvent;
        case 'expand':
          return this.roomTier > 0;
        case 'serve-400':
          return this.servedRps >= 400;
        case 'close-15':
          return this.completedOk >= 15;
      }
    })();
    if (done) {
      this.goalsDone.push(goal.id);
      this.money += goal.reward;
      this.push('goal', `Цель выполнена: +$${goal.reward}`);
    }
  }

  private allServers(): Server[] {
    return this.racks.flat().filter((s): s is Server => s !== null);
  }

  // ---------- Пересчёт снимка ----------

  recalc(): void {
    const B = BALANCE;
    // Жара режет мощность серверов в каждой стойке по её собственной температуре.
    const factor = (t: number) =>
      t <= B.throttleFrom
        ? 1
        : t >= B.throttleTo
          ? B.throttleMin
          : 1 - ((t - B.throttleFrom) / (B.throttleTo - B.throttleFrom)) * (1 - B.throttleMin);
    this.rackFactor = this.racks.map((_, r) => factor(this.rackTemp[r] ?? B.ambientTemp));
    this.thermalFactor = Math.min(1, ...this.rackFactor);

    // Питание: при ремонте сети гасим самые новые серверы, пока не влезем в ввод.
    const outage = this.activeEvent('outage');
    this.supplyNow = outage ? this.supply * 0.7 : this.supply;
    this.shed = {};
    const coolerDraw = this.coolers.length * B.coolerDraw;
    let reserved = coolerDraw;
    let liveDraw = coolerDraw;
    const live: Server[] = [];
    for (const rack of this.racks) {
      for (const s of rack) {
        if (!s) continue;
        reserved += SERVER_TYPES[s.type].power;
        if (s.online) {
          liveDraw += SERVER_TYPES[s.type].power;
          live.push(s);
        }
      }
    }
    if (liveDraw > this.supplyNow) {
      const order = live.filter((s) => !SERVER_TYPES[s.type].isLB).sort((a, b) => b.installedAt - a.installedAt);
      for (const s of order) {
        if (liveDraw <= this.supplyNow) break;
        this.shed[s.id] = true;
        liveDraw -= SERVER_TYPES[s.type].power;
      }
    }
    this.powerReserved = reserved;

    // Нагрузка клиентов прямо сейчас.
    const dayK = this.dayFactor;
    for (const c of this.contracts) c.now = c.demand * dayK * this.eventMult(c);

    // Нагрузка и ёмкость каждого хоста.
    const hostKey = (h: Host) => (h.kind === 'pool' ? `p${h.rack}` : `s${h.serverId}`);
    const load: Record<string, number> = {};
    for (const c of this.contracts) {
      if (!c.host || !this.hostValid(c.host)) continue;
      const k = hostKey(c.host);
      load[k] = (load[k] ?? 0) + c.now;
    }
    const capOf = (h: Host): number => {
      if (h.kind === 'pool') return this.rackCapacity(h.rack);
      const f = this.findServer(h.serverId);
      return f && this.isWorking(f.s) ? SERVER_TYPES[f.s.type].capacity * (this.rackFactor[f.rack] ?? 1) : 0;
    };

    // Нагрузка на каждый сервер (для лампочек и износа).
    this.serverLoad = {};
    let capacity = 0;
    this.racks.forEach((rack, ri) => {
      if (this.rackHasLB(ri)) {
        const cap = this.rackCapacity(ri);
        capacity += cap;
        const l = load[`p${ri}`] ?? 0;
        for (const s of rack) if (s && this.isWorking(s)) this.serverLoad[s.id] = cap > 0 ? l / cap : l > 0 ? 2 : 0;
      } else {
        for (const s of rack) {
          if (!s || !this.isWorking(s) || SERVER_TYPES[s.type].isLB) continue;
          const cap = SERVER_TYPES[s.type].capacity * (this.rackFactor[ri] ?? 1);
          capacity += cap;
          const l = load[`s${s.id}`] ?? 0;
          this.serverLoad[s.id] = cap > 0 ? l / cap : 0;
        }
      }
    });

    // Сколько обслужено у каждого клиента.
    let demand = 0;
    let served = 0;
    this.incomePerSec = 0;
    this.penaltyPerSec = 0;
    for (const c of this.contracts) {
      demand += c.now;
      if (!c.host || !this.hostValid(c.host)) {
        c.served = 0;
        c.redundancyOk = false;
      } else {
        const k = hostKey(c.host);
        const cap = capOf(c.host);
        const l = load[k] ?? 0;
        c.served = l > 0 ? Math.min(1, cap / l) : 1;
        if (c.host.kind === 'pool') {
          const r = c.host.rack;
          const capNoLargest = Math.min(BALANCE.lbCapacity, (this.poolRaw(r) - this.poolLargest(r)) * (this.rackFactor[r] ?? 1));
          c.redundancyOk = capNoLargest >= l;
        } else {
          c.redundancyOk = false;
        }
      }
      served += c.now * c.served;
      const rate = this.contractRate(c);
      this.incomePerSec += rate * c.served;
      if (c.breached) this.penaltyPerSec += rate * B.slaPenaltyShare;
    }
    this.demand = demand;
    this.servedRps = served;
    this.capacity = Math.round(capacity);
    this.utilization = capacity > 0 ? demand / capacity : demand > 0 ? Infinity : 0;
    this.servedRatio = demand > 0 ? served / demand : 1;

    // Платим за всё включённое железо, даже за сломанное (оно всё ещё в розетке).
    this.costPerSec = liveDraw * B.pricePerKw + this.racks.length * B.rackUpkeep;

    // Тепло: простаивающий сервер греется на 40%, загруженный — на 100%; балансировщик — всегда на 100%.
    this.rackHeat = this.racks.map((rack) => {
      let h = 0;
      for (const s of rack) {
        if (!s || !this.isWorking(s)) continue;
        const p = SERVER_TYPES[s.type].power;
        h += SERVER_TYPES[s.type].isLB ? p : p * (0.4 + 0.6 * Math.min(1, this.serverLoad[s.id] ?? 0));
      }
      return h;
    });
    this.heat = this.rackHeat.reduce((a, b) => a + b, 0);

    // Холод: стены понемногу охлаждают все стойки, кондиционер — только стойки в своём радиусе,
    // ближние сильнее (его мощность делится между ними по близости).
    const passive = this.activeEvent('heatwave') ? 0 : B.passiveCooling;
    const n = Math.max(1, this.racks.length);
    this.rackCool = this.racks.map(() => passive / n);
    this.coolers.forEach((_, ci) => {
      for (const { rack, kw } of this.coolerShares(ci)) this.rackCool[rack] += kw;
    });
    this.cooling = this.rackCool.reduce((a, b) => a + b, 0);
  }

  // ---------- Мелочи ----------

  private fmtHour(t: number): string {
    const h = Math.floor(((t / BALANCE.dayLengthSec) * 24 + 8) % 24);
    return `в ${String(h).padStart(2, '0')}:00`;
  }

  private addNews(kind: NewsItem['kind'], text: string) {
    this.news.unshift({ day: this.day, kind, text });
    if (this.news.length > 40) this.news.length = 40;
  }

  /** Детерминированный ГПСЧ (mulberry32): состояние сохраняется вместе с игрой. */
  private rand(): number {
    let t = (this.rngState = (this.rngState + 0x6d2b79f5) >>> 0);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  }

  private newServer(type: ServerTypeId, online: boolean): Server {
    return {
      id: this.nextId++,
      type,
      online,
      broken: false,
      stress: 0,
      fragility: 0.75 + this.rand() * 0.5,
      installedAt: this.time,
    };
  }

  private addEmptyRack(pos: Pos): void {
    this.racks.push(new Array(BALANCE.rackSlots).fill(null));
    this.rackPos.push({ ...pos });
  }

  private push(kind: SimEventKind, text: string): void {
    this.out.push({ kind, text });
  }
}
