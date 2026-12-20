// Общие типы между игрой, меню и сервером. Меняй осторожно: на них завязаны экраны меню и API.

/** Итог забега: уходит на экран итогов и в таблицу лидеров. */
export interface RunResult {
  /** Итоговые очки (формула — в docs/GAME_DESIGN.md, раздел «Очки») */
  score: number;
  /** Сколько игровых дней продержался (1..runDays) */
  days: number;
  /** Аптайм за всю игру, 0..1 */
  uptime: number;
  /** Контракты, закрытые без нарушений / с нарушениями */
  completedOk: number;
  completedBad: number;
  /** Пиковая обслуженная нагрузка за игру, rps */
  peakRps: number;
  /** Стоимость компании на конец: деньги + оборудование, $ */
  netWorth: number;
  /** Сколько целей выполнено */
  goalsDone: number;
  /** Банкрот (true) или доиграл до конца года (false) */
  bankrupt: boolean;
}

/** Одно действие игрока в журнале забега: [номер шага, имя действия, аргументы]. */
export type ReplayAction = [number, string, unknown[]];

/** Запись забега: по ней сервер переигрывает игру и сам считает очки. */
export interface Replay {
  /** Версия правил симуляции (SIM_VERSION) */
  version: string;
  seed: number;
  start: { rack: { x: number; y: number }; cooler: { x: number; y: number } };
  /** Сколько шагов по 0.1 с длился забег */
  ticks: number;
  actions: ReplayAction[];
}

/** Итог забега вместе с записью — то, что игра отдаёт экрану итогов. */
export interface RunSubmission extends RunResult {
  replay?: Replay;
}

/** Что передаёт меню в игровую сцену. */
export interface GameStartData {
  mode: 'new' | 'continue';
}
