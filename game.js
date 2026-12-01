﻿﻿﻿(() => {
  'use strict';

  const COLS = 9;   // 九路
  const ROWS = 10;  // 十行

  // 棋盘坐标系与 index.html 中的 SVG viewBox 一致：880 × 980，格宽 100，四周留 40
  const VIEW_W = 880;
  const VIEW_H = 980;
  const PAD = 40;
  const CELL = 100;

  const state = {
    pieces: [],      // { id, type, side, col, row }
    turn: 0,
    score: 0,
    selectedId: null,
    legal: [],       // 当前选中棋子的可落点
    nextId: 1,
    over: false,
    killer: null,    // 吃掉你的那枚棋子
    deadRook: null,  // 被吃前车的引用（供结算文案查询炮架）
    trapped: false,  // 被彻底围死
    gens: 0,         // 已经生成过几波
    sinceSpawn: 0,   // 距离上一波过了几回合
    pendingFirstWave: false,  // 吃掉开局那枚兵后立刻放第一波
    lastFled: null,  // 本回合逃跑的棋子，用来做视觉提示
    nextWave: [],    // 下一波的棋子组成，提前摇好用来预告
    // 待播放「从预览列表飞入」动画的棋子
    // { pieceId, fromLeft, fromTop, chip, shown } — shown 控制入场动画只播一次
    spawnQueue: [],
    busy: false,     // 吃子动画期间锁住输入
    fxTimers: [],
    crossBeam: false,       // 十字火炮已解锁（真正生效中，下次车落地触发）
    pendingCrossBeam: false, // 待生效（刚吃了将，下一次 moveSelected 时转正）
    _endTurnTimer: null,    // endTurn 的 setTimeout ID，防止多个 timer 叠加导致卡死
    _bannerTimer: null,     // crossBeam banner 自动隐藏 timer
  };

  const layerEl = document.getElementById('layer');
  const boardEl = document.getElementById('board');
  const marksEl = document.getElementById('marks');
  const pieceEls = new Map();   // id -> DOM，复用元素才能有位移动画
  const turnEl = document.getElementById('turn');
  const scoreEl = document.getElementById('score');
  const hintEl = document.getElementById('hint');
  const crossBeamBannerEl = document.getElementById('cross-beam-banner');
  const restartEl = document.getElementById('restart');
  const overlayEl = document.getElementById('overlay');
  const deathTitleEl = document.getElementById('death-title');
  const finalScoreEl = document.getElementById('final-score');
  const finalTurnEl = document.getElementById('final-turn');
  const againEl = document.getElementById('again');
  const wavePiecesEl = document.getElementById('wave-pieces');
  const waveTurnsEl = document.getElementById('wave-turns');
  const waveEl = document.getElementById('wave');
  const bestScoreEl = document.getElementById('best-score');

  const BEST_KEY = 'rook-best-score';

  const readBest = () => Number(localStorage.getItem(BEST_KEY)) || 0;

  function saveBest() {
    if (state.score > readBest()) localStorage.setItem(BEST_KEY, String(state.score));
  }

  const HINT_IDLE = '点击「車」选中，再点击虚线格移动';

  const PIECE_CHAR = {
    rook: '車', pawn: '兵', advisor: '士', elephant: '象', horse: '馬', cannon: '砲', general: '將',
  };
  const PIECE_SCORE = { pawn: 10, advisor: 20, elephant: 30, horse: 40, cannon: 50, rook: 60, general: 200 };

  // 解锁顺序：每三波解锁下一种棋

  const posKey = (col, row) => col + ',' + row;
  const inBounds = (col, row) => col >= 0 && col < COLS && row >= 0 && row < ROWS;

  // piece 的 left/top % 基于 grid 实际尺寸，确保和 SVG 内部线条严格对齐
  function getGridMetrics() {
    const g = document.querySelector('.grid');
    if (!g) return { w: VIEW_W, h: VIEW_H };
    const r = g.getBoundingClientRect();
    return { w: r.width || VIEW_W, h: r.height || VIEW_H };
  }
  const xPct = (col) => {
    const { w } = getGridMetrics();
    return ((PAD + col * CELL) / VIEW_W) * 100;
  };
  const yPct = (row) => {
    const { h } = getGridMetrics();
    return ((PAD + row * CELL) / VIEW_H) * 100;
  };
  const randInt = (n) => Math.floor(Math.random() * n);

  function occupancy() {
    const map = new Map();
    for (const p of state.pieces) map.set(posKey(p.col, p.row), p);
    return map;
  }

  function addPiece(type, side, col, row) {
    const piece = { id: state.nextId++, type, side, col, row };
    state.pieces.push(piece);
    return piece;
  }

  function playerRook() {
    return state.pieces.find((p) => p.side === 'player') || null;
  }

  // 首枚兵：落在車的十字上（同行或同列），保证开局就能吃到
  function firstSpawnSpot(rook) {
    if (Math.random() < 0.5) {
      const col = randInt(COLS - 1);
      return { col: col < rook.col ? col : col + 1, row: rook.row };
    }
    const row = randInt(ROWS - 1);
    return { col: rook.col, row: row < rook.row ? row : row + 1 };
  }

  // 生成点：全棋盘随机空位，仅避开车自身占的那格
  function randomSpawnSpot() {
    const occ = occupancy();
    const rook = playerRook();
    const pool = [];

    for (let col = 0; col < COLS; col++) {
      for (let row = 0; row < ROWS; row++) {
        if (occ.has(posKey(col, row))) continue;
        if (rook && col === rook.col && row === rook.row) continue;
        pool.push({ col, row });
      }
    }
    if (!pool.length) return null;
    return pool[randInt(pool.length)];
  }

  /* ---------------- 走法 / 杀法 ---------------- */

  const ORTHO = [[0, -1], [1, 0], [0, 1], [-1, 0]];
  const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
  const ELEPHANT_STEPS = [[2, 2], [2, -2], [-2, 2], [-2, -2]];
  const HORSE_STEPS = [
    [1, -2], [-1, -2], [1, 2], [-1, 2],
    [2, -1], [2, 1], [-2, -1], [-2, 1],
  ];

  // 沿射线走：返回空的可落点；撞上第一枚棋子时，敌子记为可吃
  function rayMoves(piece, occ, dirs, allowCapture = true) {
    const spots = [];

    for (const [dc, dr] of dirs) {
      let col = piece.col + dc;
      let row = piece.row + dr;

      while (inBounds(col, row)) {
        const hit = occ.get(posKey(col, row));
        if (hit) {
          if (allowCapture && hit.side !== piece.side) {
            spots.push({ col, row, targetId: hit.id });
          }
          break;
        }
        spots.push({ col, row });
        col += dc;
        row += dr;
      }
    }
    return spots;
  }

  // 定步走：每个偏移最多一步，legOk 判定蹩马腿 / 塞象眼
  function stepMoves(piece, occ, offsets, legOk) {
    const spots = [];

    for (const [dc, dr] of offsets) {
      const col = piece.col + dc;
      const row = piece.row + dr;
      if (!inBounds(col, row)) continue;
      if (legOk && !legOk(dc, dr)) continue;

      const hit = occ.get(posKey(col, row));
      if (hit) {
        if (hit.side !== piece.side) spots.push({ col, row, targetId: hit.id });
        continue;
      }
      spots.push({ col, row });
    }
    return spots;
  }

  function horseLegOk(piece, occ) {
    return (dc, dr) => {
      const legCol = piece.col + (Math.abs(dc) === 2 ? dc / 2 : 0);
      const legRow = piece.row + (Math.abs(dr) === 2 ? dr / 2 : 0);
      return !occ.has(posKey(legCol, legRow));
    };
  }

  function elephantEyeOk(piece, occ) {
    return (dc, dr) => !occ.has(posKey(piece.col + dc / 2, piece.row + dr / 2));
  }

  // 炮吃子：越过一个炮架后，第一枚敌子可吃
  function cannonTargets(piece, occ) {
    const spots = [];

    for (const [dc, dr] of ORTHO) {
      let col = piece.col + dc;
      let row = piece.row + dr;
      let screened = false;

      while (inBounds(col, row)) {
        const hit = occ.get(posKey(col, row));
        if (!screened) {
          if (hit) screened = true;
        } else if (hit) {
          if (hit.side !== piece.side) spots.push({ col, row, targetId: hit.id });
          break;
        }
        col += dc;
        row += dr;
      }
    }
    return spots;
  }

  function getMoves(piece, occ) {
    switch (piece.type) {
      case 'rook':     return rayMoves(piece, occ, ORTHO);
      case 'general':  return stepMoves(piece, occ, ORTHO);   // 将军：跟兵一样每次一格十字
      case 'cannon':   return rayMoves(piece, occ, ORTHO, false);
      case 'horse':    return stepMoves(piece, occ, HORSE_STEPS, horseLegOk(piece, occ));
      case 'elephant': return stepMoves(piece, occ, ELEPHANT_STEPS, elephantEyeOk(piece, occ));
      case 'advisor':  return stepMoves(piece, occ, DIAG);
      case 'pawn':     return stepMoves(piece, occ, ORTHO);
      default:         return [];
    }
  }

  // 攻击范围：除炮以外，走法即杀法
  function getAttacks(piece, occ) {
    if (piece.type === 'cannon') return cannonTargets(piece, occ);
    return getMoves(piece, occ);
  }

  // 所有敌子威胁到的格子
  function dangerKeys() {
    const occ = occupancy();
    const keys = new Set();

    for (const p of state.pieces) {
      if (p.side !== 'enemy') continue;
      for (const spot of getAttacks(p, occ)) keys.add(posKey(spot.col, spot.row));
    }
    return keys;
  }

  // 精确判定：车落到 spot（可能吃掉敌子）后，是否安全（不会被任何敌子攻击）
  // 需要模拟落子后的棋盘状态再算敌人的攻击范围
  function spotIsSafe(spot) {
    const rook = findPiece(state.selectedId);
    if (!rook) return true;

    // 构造落子后的 occupancy：去掉车的旧位置、去掉被吃的敌子、车放到新位置
    const occ = new Map();
    for (const p of state.pieces) {
      if (p.id === rook.id) continue;               // 车旧位置拿掉
      if (spot.targetId && p.id === spot.targetId) continue; // 被吃的敌子拿掉
      occ.set(posKey(p.col, p.row), p);
    }
    // 车占位（可能成为敌人炮架、蹩马腿、塞象眼）
    occ.set(posKey(spot.col, spot.row), { ...rook, col: spot.col, row: spot.row });

    // 基于新棋盘状态算剩余敌子的攻击范围
    for (const p of state.pieces) {
      if (p.side !== 'enemy') continue;
      if (spot.targetId && p.id === spot.targetId) continue; // 被吃的敌子不算了
      for (const a of getAttacks(p, occ)) {
        if (a.col === spot.col && a.row === spot.row) return false;
      }
    }
    return true;
  }

  // 解锁顺序：每三波解锁下一种棋
  const UNLOCK_ORDER = ['pawn', 'advisor', 'elephant', 'horse', 'cannon', 'rook'];

  function unlockedTier() {
    return Math.min(Math.floor(state.gens / 3), UNLOCK_ORDER.length - 1);
  }

  // 每波生成后等多少回合来下一波 —— 用户嫌太慢，全部 -1
  //   兵阶段（gens 0,1,2）：3, 3, 4
  //   士阶段（gens 3,4,5）：4, 4, 4
  //   象及以后（gens 6+）：6
  function spawnInterval() {
    if (state.gens <= 1) return 3;    // 兵：gens 0/1 → 等 3
    if (state.gens === 2) return 4;   // 兵：gens 2 → 等 4
    if (state.gens <= 5) return 4;    // 士：gens 3,4,5 三波都 4
    return 6;                         // 象及以后：全 6
  }

  // 提前摇好下一波，界面要拿来预告
  function rollWave() {
    // 每 4 波出一个将（将军阵，中间一个將 + 四个斜角各一个士）
    // gens===3, 7, 11, 15... 都触发
    if (state.gens % 4 === 3) return ['general', 'advisor', 'advisor', 'advisor', 'advisor'];

    const pool = UNLOCK_ORDER.slice(0, unlockedTier() + 1);
    const count = state.gens < 6 ? 3 : 4;
    const wave = [];
    for (let i = 0; i < count; i += 1) wave.push(pool[randInt(pool.length)]);
    return wave;
  }

  function spawnWave() {
    // 在渲染刷新前，快照当前预览列表里每个 chip 的位置（飞入动画的起点）
    const oldChips = [...wavePiecesEl.querySelectorAll('.wave-chip')];
    const layerRect = layerEl.getBoundingClientRect();

    // 将军阵结构化放置
    if (state.nextWave.length >= 2 && state.nextWave[0] === 'general') {
      const rook = playerRook();
      const occ = occupancy();

      // 將：全棋盘随机一个空位
      const gSpot = randomSpawnSpot();
      if (!gSpot) return;
      const gCol = gSpot.col, gRow = gSpot.row;

      const dirs = [[-1, -1], [1, -1], [-1, 1], [1, 1]];
      const plan = [{ type: 'general', col: gCol, row: gRow }];
      for (const [dc, dr] of dirs) {
        const c = gCol + dc, r = gRow + dr;
        if (!inBounds(c, r)) continue;
        if (rook && (c === rook.col || r === rook.row)) continue;
        if (occ.has(posKey(c, r))) continue;
        plan.push({ type: 'advisor', col: c, row: r });
      }

      // Corner 保底：如果对角方向全被边界 / 车挡 / 占填满了（plan 只有将自己），
      // 退一步在 general 周围 2 格内找任何空位放一个士（保证至少有 1 个）
      if (plan.length === 1) {
        const fallbackSpots = [];
        for (let dc = -2; dc <= 2; dc += 1) {
          for (let dr = -2; dr <= 2; dr += 1) {
            if (!dc && !dr) continue;
            const c = gCol + dc, r = gRow + dr;
            if (!inBounds(c, r)) continue;
            if (rook && (c === rook.col || r === rook.row)) continue;
            if (occ.has(posKey(c, r))) continue;
            fallbackSpots.push({ col: c, row: r, dist: Math.abs(dc) + Math.abs(dr) });
          }
        }
        fallbackSpots.sort((a, b) => a.dist - b.dist);  // 最近的优先
        if (fallbackSpots.length) plan.push({ type: 'advisor', col: fallbackSpots[0].col, row: fallbackSpots[0].row });
      }

      for (let i = 0; i < plan.length; i += 1) {
        const { type, col, row } = plan[i];
        const piece = addPiece(type, 'enemy', col, row);
        const chip = oldChips[i];
        let fromLeft, fromTop;
        if (chip) {
          const r = chip.getBoundingClientRect();
          fromLeft = ((r.left + r.width / 2 - layerRect.left) / layerRect.width) * 100;
          fromTop = ((r.top + r.height / 2 - layerRect.top) / layerRect.height) * 100;
        } else { fromLeft = 50; fromTop = -18; }
        state.spawnQueue.push({ pieceId: piece.id, fromLeft, fromTop, chip, shown: false });
      }
    } else {
      for (let i = 0; i < state.nextWave.length; i += 1) {
        const type = state.nextWave[i];
        const spot = randomSpawnSpot();
        if (!spot) break;   // 棋盘快满就少放几个，不报错
        const piece = addPiece(type, 'enemy', spot.col, spot.row);

        const chip = oldChips[i];
        let fromLeft, fromTop;
        if (chip) {
          // chip 中心 → layer 内的百分比坐标（棋子用 translate(-50%,-50%) 居中，left/top 即中心）
          const r = chip.getBoundingClientRect();
          fromLeft = ((r.left + r.width / 2 - layerRect.left) / layerRect.width) * 100;
          fromTop = ((r.top + r.height / 2 - layerRect.top) / layerRect.height) * 100;
        } else {
          // 没有对应预览棋子：从棋盘上方中央飞入
          fromLeft = 50;
          fromTop = -18;
        }
        state.spawnQueue.push({ pieceId: piece.id, fromLeft, fromTop, chip, shown: false });
      }
    }
    state.gens += 1;
    // 注意：state.nextWave 暂不刷新——等飞入动画结束后再 rollWave + renderWave，
    // 旧 chip 保留在列表里做「弹出」效果
  }

  // 把 spawnQueue 里的棋子从预览 chip 位置滑入目标格，chip 同步弹出消失
  // 注意：render() 已经把这些棋子放在 chip 位置（而非目标格），并加了入场动画
  // 这里只需要：清入场 class → 开过渡 → 飞
  function playSpawnAnimation() {
    for (const item of state.spawnQueue) {
      const p = findPiece(item.pieceId);
      const el = pieceEls.get(item.pieceId);
      if (!p || !el) continue;

      // 清入场 class（piece-spawn-in 只在 render 首次创建时播过）
      el.classList.remove('is-spawning');

      // 用独立的更长过渡：飞行距离远大于棋盘内车滑动，1.1s 从容到位
      el.style.transition = 'left 1.1s cubic-bezier(.3,.7,.3,1), top 1.1s cubic-bezier(.3,.7,.3,1)';
      el.style.left = xPct(p.col) + '%';
      el.style.top = yPct(p.row) + '%';

      if (item.chip) item.chip.classList.add('is-flying');
    }

    const t = setTimeout(() => {
      for (const item of state.spawnQueue) {
        const el = pieceEls.get(item.pieceId);
        if (el) {
          el.classList.remove('is-spawning');
          el.style.transition = '';
        }
        if (item.chip && item.chip.parentNode) item.chip.remove();
      }
      state.spawnQueue = [];
      state.nextWave = rollWave();
      state.busy = false;
      renderWave();   // 刷新为新一波预览
    }, SPAWN_SLIDE_MS + 30);
    state.fxTimers.push(t);
  }

  function turnsUntilSpawn() {
    if (state.gens === 0) return Math.max(1, 3 - state.turn);
    return Math.max(1, spawnInterval() - state.sinceSpawn);
  }

  function renderWave() {
    wavePiecesEl.textContent = '';
    for (const type of state.nextWave) {
      const chip = document.createElement('span');
      chip.className = 'wave-chip';
      chip.textContent = PIECE_CHAR[type] || '?';
      wavePiecesEl.appendChild(chip);
    }

    waveTurnsEl.textContent = turnsUntilSpawn() + ' 回合后';
    waveEl.classList.toggle('is-hidden', state.gens === 0);
  }

  function findPiece(id) {
    return state.pieces.find((p) => p.id === id) || null;
  }

  /* ---------------- 渲染 ---------------- */

  function render() {
    turnEl.textContent = state.turn;
    scoreEl.textContent = state.score;

    marksEl.textContent = '';

    const targets = new Set();
    const safeTargets = new Set();   // 安全吃子目标
    const dangerTargets = new Set(); // 危险吃子目标

    // 15 回合后取消危险格提示，全按绿色算 —— 玩家应该已经摸透 AI 套路
    const allSafe = state.turn >= 15;

    // 可落点：安全绿色 / 危险红色（吃子目标在敌子上显示，不在 mark 层）
    for (const spot of state.legal) {
      const safe = allSafe || spotIsSafe(spot);
      if (spot.targetId) {
        targets.add(spot.targetId);
        (safe ? safeTargets : dangerTargets).add(spot.targetId);
        continue;
      }
      const el = document.createElement('button');
      el.type = 'button';
      el.className = 'mark' + (safe ? ' is-safe' : ' is-danger');
      el.dataset.col = spot.col;
      el.dataset.row = spot.row;
      el.style.left = xPct(spot.col) + '%';
      el.style.top = yPct(spot.row) + '%';
      el.setAttribute('aria-label', safe ? '安全落点' : '危险落点');
      // 角括号需要两个 inner span（::before / ::after 只够画左上+右下）
      el.appendChild(document.createElement('span'));
      el.appendChild(document.createElement('span'));
      marksEl.appendChild(el);
    }

    const rook = playerRook();
    const inCheck = !state.over && rook ? findKiller(rook) !== null : false;

    // 棋子元素复用，位置变化才能走过渡动画
    for (const [id, el] of pieceEls) {
      if (!state.pieces.some((p) => p.id === id)) {
        el.remove();
        pieceEls.delete(id);
      }
    }

    for (const p of state.pieces) {
      let el = pieceEls.get(p.id);
      if (!el) {
        el = document.createElement('button');
        el.type = 'button';
        el.dataset.id = p.id;
        layerEl.appendChild(el);
        pieceEls.set(p.id, el);
      }

      // 查 spawnQueue：该棋子是否处于"等飞行"阶段
      const sItem = state.spawnQueue.find((q) => q.pieceId === p.id);

      const isT = targets.has(p.id);
      const isSafeT = safeTargets.has(p.id);
      const isDangerT = dangerTargets.has(p.id);

      // 注意 is-spawning 只在 shown=false 时加一次 — 保证入场动画只播一轮
      el.className = 'piece'
        + (p.side === 'enemy' ? ' is-enemy' : '')
        + (p.id === state.selectedId ? ' is-selected' : '')
        + (isT ? (isSafeT ? ' is-target is-safe' : ' is-target is-danger') : '')
        + (state.killer && p.id === state.killer.id ? ' is-killer is-attacking' : '')
        + (p.id === state.lastFled ? ' is-fled' : '')
        + (sItem && !sItem.shown ? ' is-spawning' : '');
      if (sItem && !sItem.shown) sItem.shown = true;

      // 关键修复：spawnQueue 内的棋子显示在 chip 位置（而非目标格）——
      // 目标格要等 playSpawnAnimation 触发时才飞入
      if (sItem) {
        el.style.left = sItem.fromLeft + '%';
        el.style.top = sItem.fromTop + '%';
      } else {
        el.style.left = xPct(p.col) + '%';
        el.style.top = yPct(p.row) + '%';
      }
      el.textContent = PIECE_CHAR[p.type] || '?';
      el.setAttribute('aria-label', PIECE_CHAR[p.type] || '');
    }

    // 生成飞入动画进行中：保留旧 chip DOM 不重建（让 is-flying 弹出动画能挂上），
    // 只更新 wave 可见性；动画结束后由 playSpawnAnimation 调 renderWave 刷新
    if (state.spawnQueue.length) {
      waveEl.classList.toggle('is-hidden', state.gens === 0);
    } else {
      renderWave();
    }
  }

  /* ---------------- 交互 ---------------- */

  function clearSelection() {
    state.selectedId = null;
    state.legal = [];
    hintEl.textContent = HINT_IDLE;
  }

  function selectPiece(piece) {
    state.selectedId = piece.id;
    state.legal = getMoves(piece, occupancy());

    if (state.legal.some((s) => s.targetId)) hintEl.textContent = '点击红圈里的棋子，吃掉它';
    else hintEl.textContent = state.legal.length ? '点击虚线格落子' : '没有可走的方向';

    render();
  }

  // 车落地后，等敌子动的停顿
  const ENEMY_DELAY = 80;

  // clearSelection 后 transform transition 的下坠时长
  // .piece 的 transition: transform .3s ease-in-out
  const TRANSFORM_DOWN_MS = 300;

  // left/top slide transition 时长
  // .piece 的 transition: left .6s, top .6s
  const SLIDE_MS = 600;

  // 生成飞入：从棋盘外上方飞到格内
  const SPAWN_SLIDE_MS = 700;

  // 生成动画必须在敌人在棋盘内滑完后，再等一下才飞出——避免和敌人运动打架
  const SPAWN_AFTER_ENEMY_GAP = 100;

  // 点击目标后，车先原地停一下再滑出去 —— 有"顿一下再走"的重量感
  const START_PAUSE = 100;

  function moveSelected(col, row) {
    if (state.over || state.busy) return;

    // 十字火炮：上一次吃将后处于"待生效"，进入本次移动才正式解锁
    // 这样吃将本身的收尾流程不会误触发火炮
    if (state.pendingCrossBeam) {
      state.crossBeam = true;
      state.pendingCrossBeam = false;
    }

    const piece = findPiece(state.selectedId);
    if (!piece) return;

    const victim = state.pieces.find(
      (p) => p.col === col && p.row === row && p.side !== piece.side
    );

    piece.col = col;
    piece.row = row;
    state.lastFled = null;

    if (victim) {
      // 保持 is-selected 让车全程拿着飞，落地才放下
      state.busy = true;
      state.fxTimers.push(setTimeout(() => {
        playCapture(piece, victim);
      }, START_PAUSE));
      return;
    }

    // 保持 is-selected 让车全程拿着飞，落地才放下
    state.busy = true;
    state.fxTimers.push(setTimeout(() => {
      render();

      // slide 完：clearSelection 移除 is-selected → transform 下坠开始
      state.fxTimers.push(setTimeout(() => {
        clearSelection();
        render();

        // 等 transform 下坠完
        state.fxTimers.push(setTimeout(() => {
          // 十字火炮：吃掉将后解锁，车落地即刻引爆
          const hadBeam = state.crossBeam;
          if (hadBeam) triggerCrossBeam(col, row);

          // ★ 关键：如果触发了十字火炮，endTurn 必须等火炮完整播完（beam 生长 .3s + 湮灭 .85s + rubble 飞散湮灭 .95s）
          // 才能在 piece 数据已经被清掉之后再算剩下的敌子能不能吃車
          const beamWait = hadBeam ? 1200 : ENEMY_DELAY;
          scheduleEndTurn(beamWait);
        }, TRANSFORM_DOWN_MS));
      }, SLIDE_MS));
    }, START_PAUSE));
  }

  // 吃子：车保持 is-selected 放大飞过去，clearSelection 瞬间触发 JJ 风格吃子特效
  function playCapture(rook, victim) {
    state.busy = true;

    // 吃将 → 十字火炮"待生效"（不是立刻解锁，而是等下一次 moveSelected 转正）
    // banner 显示延后到车落地后（CLEANUP_MS）
    if (victim.type === 'general') {
      state.pendingCrossBeam = true;
    }

    const rookEl = pieceEls.get(rook.id);
    const victimEl = pieceEls.get(victim.id);

    // 保持 is-selected 不清除，让车全程放大飞
    render();

    // 无车元素的极端情况：直接清数据+DOM+得分
    if (!rookEl) {
      state.pieces = state.pieces.filter((p) => p.id !== victim.id);
      pieceEls.delete(victim.id);
      state.score += PIECE_SCORE[victim.type] || 0;
      if (victim.opening) state.pendingFirstWave = true;
      if (victimEl) victimEl.remove();
      clearSelection();
      if (victim.type === 'general' && crossBeamBannerEl) showBanner();
      // 十字火炮
      const hadBeam = state.crossBeam;
      if (hadBeam) triggerCrossBeam(victim.col, victim.row);
      scheduleEndTurn(hadBeam ? 1500 : ENEMY_DELAY);
      return;
    }

    // 让车盖在 victim 上面，避免动画时被遮住
    rookEl.style.zIndex = '3';

    // slide 完 → clearSelection（车开始下沉 transform .3s）+ 触发吃子特效
    state.fxTimers.push(setTimeout(() => {
      clearSelection();
      render();

      // ========== JJ 象棋风格吃子特效 ==========
      captureFx(rook.col, rook.row);
      victimEl.classList.add('captured');  // 旋转+放大+缩小消失（.42s）
      // ==========================================

      // 立即从数据层移除 victim —— render() 不会再访问它，但 DOM 保留做消失动画
      state.pieces = state.pieces.filter((p) => p.id !== victim.id);
      pieceEls.delete(victim.id);
      state.score += PIECE_SCORE[victim.type] || 0;
      if (victim.opening) state.pendingFirstWave = true;

      // 等下沉(.3s) 和 captured 动画(.42s) 都完成 → 清 victim DOM + 车 z-index
      const CAPTURED_MS = 420;
      const TRANSFORM_DOWN_MS = 300;
      const CLEANUP_MS = Math.max(TRANSFORM_DOWN_MS, CAPTURED_MS);
      state.fxTimers.push(setTimeout(() => {
        if (victimEl) victimEl.remove();
        rookEl.style.zIndex = '';

        // ★ banner 在车落地后才弹出（之前在入口弹太早，用户还没看到车飞过去吃掉将）
        if (victim.type === 'general' && crossBeamBannerEl) showBanner();

        // ★ 吃將后：banner 弹出来了，清 busy 让玩家能关 banner 继续操作
        // （这时候 beam 还没触发，要等下次 moveSelected 时再设 busy）
        if (victim.type === 'general') state.busy = false;

        // 十字火炮：吃掉将后解锁，车落地即刻引爆
        const hadBeam = state.crossBeam;
        if (hadBeam) triggerCrossBeam(victim.col, victim.row);

        // 从"清理完成"这一刻起算 —— 有火炮要等火炮播完再 endTurn
        const turnDelay = victim.type === 'general'
          ? 1500                                        // 吃將后快速进入敌方阶段
          : (hadBeam ? 1300 : ENEMY_DELAY);
        scheduleEndTurn(turnDelay);
      }, CLEANUP_MS));
    }, SLIDE_MS));
  }

  // JJ 象棋风格吃子瞬间特效：光环 + 木屑飞散 + 文字 + 棋盘震动
  // text 可选，默认 "吃!"；车被吃时传 "敗!"
  function captureFx(col, row, text) {
    const left = xPct(col) + '%';
    const top = yPct(row) + '%';

    // 光环爆炸（.5s）
    const ring = document.createElement('div');
    ring.className = 'burst-ring';
    ring.style.left = left;
    ring.style.top = top;
    layerEl.appendChild(ring);
    state.fxTimers.push(setTimeout(() => ring.remove(), 520));

    // 10 片木屑向四周围飞散（.6s）
    for (let i = 0; i < 10; i++) {
      const chip = document.createElement('div');
      chip.className = 'chip';
      chip.style.left = left;
      chip.style.top = top;
      const ang = (i / 10) * Math.PI * 2 + Math.random() * .5;
      const dist = 34 + Math.random() * 38;
      chip.style.setProperty('--dx', Math.cos(ang) * dist + 'px');
      chip.style.setProperty('--dy', Math.sin(ang) * dist - 10 + 'px');
      chip.style.setProperty('--rot', (Math.random() * 360 - 180) + 'deg');
      layerEl.appendChild(chip);
      state.fxTimers.push(setTimeout(() => chip.remove(), 620));
    }

    // 浮动文字（.85s，向上飘 + 淡出）
    const txt = document.createElement('div');
    txt.className = 'capture-text';
    txt.textContent = text || '吃!';
    txt.style.left = left;
    txt.style.top = top;
    layerEl.appendChild(txt);
    state.fxTimers.push(setTimeout(() => txt.remove(), 880));

    // 棋盘震动（.32s）
    boardEl.classList.add('shake');
    state.fxTimers.push(setTimeout(() => boardEl.classList.remove('shake'), 340));
  }

  // ★ 新效果：把一颗棋子崩成 14 片碎石（两阶段：飞散 → 湮灭）
  function smashIntoRubble(piece) {
    const lx = xPct(piece.col);
    const ly = yPct(piece.row);
    // 5 种颜色随机混合，模拟木头被烧焦 + 原木 + 焦黑
    const rubbleColors = ['#8b5a2b', '#5c3a1a', '#3d2614', '#a67840', '#2a1909'];
    for (let i = 0; i < 14; i++) {
      const r = document.createElement('div');
      r.className = 'rubble-piece';
      // 位置（百分比 —— 跟 captureFx 用的 xPct/yPct 一致）
      r.style.left = lx + '%';
      r.style.top  = ly + '%';
      r.style.setProperty('--lx', lx + '%');
      r.style.setProperty('--ly', ly + '%');
      // 碎石大小随机 6~14px
      const size = 6 + Math.random() * 8;
      r.style.setProperty('--size', size + 'px');
      // 方向均匀 + 抖动，飞的距离更远（比普通 chip 远 ~30%），稍微向上偏
      const ang  = (i / 14) * Math.PI * 2 + Math.random() * .3;
      const dist = 45 + Math.random() * 35;
      r.style.setProperty('--dx', Math.cos(ang) * dist + 'px');
      r.style.setProperty('--dy', Math.sin(ang) * dist - 15 + 'px');
      r.style.setProperty('--rot', (Math.random() * 720 - 360) + 'deg');
      // 颜色 + 轻微 stagger（0~60ms）让飞散更自然
      r.style.background = rubbleColors[Math.floor(Math.random() * rubbleColors.length)];
      r.style.setProperty('--fly-delay', (Math.random() * 60) + 'ms');
      layerEl.appendChild(r);
    }
  }

  // ========== Canvas 版十字火炮特效 ==========
  // 噪声函数 —— 用 sin 叠加做 pseudo value noise，给火焰边缘加湍流
  function _pNoise(x, y, seed) {
    const n = Math.sin(x * 12.9898 + y * 78.233 + seed * 43758.5453) * 43758.5453;
    return n - Math.floor(n);
  }
  function _sNoise(x, y, seed) {
    const ix = Math.floor(x), iy = Math.floor(y);
    const fx = x - ix, fy = y - iy;
    const a = _pNoise(ix, iy, seed);
    const b = _pNoise(ix + 1, iy, seed);
    const c = _pNoise(ix, iy + 1, seed);
    const d = _pNoise(ix + 1, iy + 1, seed);
    const ux = fx * fx * (3 - 2 * fx);
    const uy = fy * fy * (3 - 2 * fy);
    return a * (1 - ux) * (1 - uy) + b * ux * (1 - uy) + c * (1 - ux) * uy + d * ux * uy;
  }
  function _fbm(x, y, seed) {
    let v = 0, amp = 0.5, freq = 1;
    for (let i = 0; i < 4; i++) {
      v += amp * _sNoise(x * freq, y * freq, seed + i * 17);
      freq *= 2; amp *= 0.5;
    }
    return v;
  }

  /**
   * Canvas 十字火炮特效 —— 真实火焰 + 物理粒子
   * 生命周期：0-300ms 生长 → 300-1150ms 湮灭（含黑烟）→ 1150-1350ms 缓冲
   */
  // —— 十字火炮 SVG 特效：feTurbulence 滤波器 + 四层 beam（aura→envelope→core→burst）+ gDim 暗层 ——
  function drawCrossBeamFX(col, row) {
    const NS = 'http://www.w3.org/2000/svg';
    const cx = PAD + col * CELL;
    const cy = PAD + row * CELL;

    const svg = document.createElementNS(NS, 'svg');
    svg.setAttribute('viewBox', '0 0 ' + VIEW_W + ' ' + VIEW_H);
    svg.setAttribute('preserveAspectRatio', 'none');
    svg.style.cssText = 'position:absolute;inset:0;width:100%;height:100%;z-index:45;';
    svg.classList.add('beam-group', 'is-firing');
    layerEl.appendChild(svg);

    // 定位到落点中心
    const center = document.createElementNS(NS, 'g');
    center.setAttribute('transform', `translate(${cx}, ${cy})`);
    svg.appendChild(center);

    // 源头发光点（chargeOrb：蓄力 → 爆掉）
    const orb = document.createElementNS(NS, 'g');
    orb.classList.add('beam-source-orb');
    orb.innerHTML = `
      <ellipse rx="58" ry="44" fill="url(#beamWhiteHot)" filter="url(#soft3)"/>
      <ellipse rx="90" ry="70" fill="url(#beamYellow)" filter="url(#soft6)" opacity=".7"/>
      <circle r="16" fill="#ffffff" filter="url(#soft3)"/>`;
    center.appendChild(orb);

    // —— aura: 外焰（最大最模糊）——
    const aura = document.createElementNS(NS, 'g');
    aura.classList.add('ph-aura');
    aura.innerHTML = `
      <g><ellipse cx="0" cy="0" rx="410" ry="130" fill="url(#beamAura)" filter="url(#soft6)" class="screen" opacity=".92"/></g>
      <g transform="rotate(90)"><ellipse cx="0" cy="0" rx="410" ry="130" fill="url(#beamAura)" filter="url(#soft6)" class="screen" opacity=".92"/></g>
    `;
    center.appendChild(aura);

    // —— envelope: 中焰（黄色）——
    const env = document.createElementNS(NS, 'g');
    env.classList.add('ph-envelope');
    env.innerHTML = `
      <g>
        <ellipse cx="0" cy="0" rx="390" ry="52" fill="url(#beamYellow)" filter="url(#soft3)" class="screen"/>
        <ellipse cx="0" cy="0" rx="380" ry="20" fill="url(#beamWhiteHot)" filter="url(#soft3)" class="screen"/>
      </g>
      <g transform="rotate(90)">
        <ellipse cx="0" cy="0" rx="390" ry="52" fill="url(#beamYellow)" filter="url(#soft3)" class="screen"/>
        <ellipse cx="0" cy="0" rx="380" ry="20" fill="url(#beamWhiteHot)" filter="url(#soft3)" class="screen"/>
      </g>
    `;
    center.appendChild(env);

    // —— core: 白核（最亮）——
    const core = document.createElementNS(NS, 'g');
    core.classList.add('ph-core');
    core.innerHTML = `
      <g>
        <ellipse cx="0" cy="0" rx="380" ry="14" fill="url(#beamWhiteHot)" filter="url(#soft3)" class="screen"/>
        <path filter="url(#soft3)" class="screen" fill="#ffffff"
          d="M-410,0 L-330,-14 L-250,4 L-170,-10 L-100,8 L-30,-6 L0,0 L30,-6 L100,8 L170,-10 L250,4 L330,-14 L410,0 L330,14 L250,-4 L170,10 L100,-8 L30,6 L0,0 L-30,6 L-100,-8 L-170,10 L-250,-4 L-330,14 Z"/>
      </g>
      <g transform="rotate(90)">
        <ellipse cx="0" cy="0" rx="380" ry="14" fill="url(#beamWhiteHot)" filter="url(#soft3)" class="screen"/>
        <path filter="url(#soft3)" class="screen" fill="#ffffff"
          d="M0,-410 L-14,-330 L4,-250 L-10,-170 L8,-100 L-30,-30 L0,0 L60,-30 L8,-100 L-10,-170 L4,-250 L-14,-330 L0,-410 L14,-330 L-4,-250 L10,-170 L-8,-100 L30,-30 L0,0 L-30,30 L-8,100 L10,170 L-4,250 L14,330 Z"/>
      </g>
    `;
    center.appendChild(core);

    // —— burst: 爆核（源头爆光）——
    const burst = document.createElementNS(NS, 'g');
    burst.classList.add('ph-burst');
    burst.innerHTML = `
      <ellipse rx="60" ry="40" fill="url(#beamYellow)" filter="url(#soft6)" class="screen"/>
      <ellipse rx="22" ry="16" fill="url(#beamWhiteHot)" filter="url(#soft3)" class="screen"/>
    `;
    center.appendChild(burst);

    // —— ember + smoke（DOM 层，沿 beam 方向喷射）——
    const px = (PAD + col * CELL) / VIEW_W * 100 + '%';
    const py = (PAD + row * CELL) / VIEW_H * 100 + '%';

    for (let i = 0; i < 32; i++) {
      const axis = Math.random() < .5 ? 'h' : 'v';
      const dir  = Math.random() < .5 ? 1 : -1;
      const spread = (Math.random() - .5) * 18;
      const dist = 14 + Math.random() * 52;
      const el = document.createElement('div');
      el.className = 'beam-ember';
      el.style.left = px;
      el.style.top  = py;
      const ex = axis === 'h' ? dir * dist : spread * dist / 100;
      const ey = axis === 'v' ? dir * dist : spread * dist / 100;
      el.style.setProperty('--ex', ex + '%');
      el.style.setProperty('--ey', ey + '%');
      el.style.setProperty('--ember-delay', (Math.random() * 70) + 'ms');
      layerEl.appendChild(el);
      state.fxTimers.push(setTimeout(() => el.remove(), 700));
    }

    const spawnSmoke = () => {
      for (let i = 0; i < 12; i++) {
        const sx = (Math.random() - .5) * 16;
        const sy = 18 + Math.random() * 28;
        const el = document.createElement('div');
        el.className = 'beam-smoke';
        el.style.left = px;
        el.style.top  = py;
        el.style.setProperty('--sx', sx + '%');
        el.style.setProperty('--sy', sy + '%');
        el.style.setProperty('--smoke-delay', (Math.random() * 180) + 'ms');
        layerEl.appendChild(el);
        state.fxTimers.push(setTimeout(() => el.remove(), 1500));
      }
    };

    // —— 时序：beam 生长 600ms → 稳定 600ms → is-dying 收细 600ms 后移除 ——
    state.fxTimers.push(setTimeout(() => {
      svg.classList.remove('is-firing');
      svg.classList.add('is-dying');
      spawnSmoke();
    }, 1200));

    state.fxTimers.push(setTimeout(() => {
      svg.remove();
    }, 1200 + 600));
  }

  // ===== 十字火炮入口 =====
  function triggerCrossBeam(col, row) {
    if (!state.crossBeam) return;
    state.crossBeam = false;
    if (crossBeamBannerEl) {
      crossBeamBannerEl.classList.remove('crossbeam-in');
      crossBeamBannerEl.hidden = true;
    }

    const occ = occupancy();
    const killed = [];
    for (const [dc, dr] of ORTHO) {
      let c = col + dc, r = row + dr;
      while (inBounds(c, r)) {
        const hit = occ.get(posKey(c, r));
        if (hit && hit.side === 'enemy') killed.push(hit);
        c += dc; r += dr;
      }
    }

    // ★ Canvas 特效 —— 独立生命周期，自己渲染自己清理
    drawCrossBeamFX(col, row);

    // 中心文字
    captureFx(col, row, '⚡十字火炮⚡');

    // 200ms 后摧毁敌子
    if (killed.length) {
      state.fxTimers.push(setTimeout(() => {
        for (const target of killed) {
          smashIntoRubble(target);
          const el = pieceEls.get(target.id);
          if (el) { el.classList.add('captured'); }
          state.pieces = state.pieces.filter((p) => p.id !== target.id);
          pieceEls.delete(target.id);
        }
        state.score += killed.reduce((s, p) => s + (PIECE_SCORE[p.type] || 0), 0);
      }, 200));
    }

    // 碎石清理
    state.fxTimers.push(setTimeout(() => {
      layerEl.querySelectorAll('.rubble-piece').forEach((el) => el.remove());
    }, 200 + 500));
  }

  // 敌方棋子攻击车：killer 滑过来盖住 → 落地 → 爆炸 → 车消失（镜像 playCapture）
  // 开场先聚光灯 + 缩放聚焦 killer，让"大难临头"有仪式感
  function playKillerAttack(killer, rook) {
    const killerEl = pieceEls.get(killer.id);
    const rookEl = pieceEls.get(rook.id);

    // 极端情况：什么都不做直接弹面板
    if (!killerEl || !rookEl) {
      state.over = true;
      state.busy = false;
      showResult();
      return;
    }

    // 1) 聚光灯 overlay：全屏暗 + killer 位置挖洞 + 洞里暖色打光
    const spotlight = document.createElement('div');
    spotlight.className = 'spotlight-overlay';
    document.body.appendChild(spotlight);

    // 2) 棋盘缩放聚焦：以 killer 为 transform-origin → scale(1.22)
    //    这样 killer 在屏幕上原地不动，其他一切向外放大 → "镜头向它推近"
    const kRect = killerEl.getBoundingClientRect();
    const boardRect = boardEl.getBoundingClientRect();
    const cx = kRect.left + kRect.width / 2;
    const cy = kRect.top + kRect.height / 2;
    const kxInBoard = cx - boardRect.left;
    const kyInBoard = cy - boardRect.top;

    spotlight.style.setProperty('--sp-cx', cx + 'px');
    spotlight.style.setProperty('--sp-cy', cy + 'px');

    boardEl.style.transformOrigin = `${kxInBoard}px ${kyInBoard}px`;
    boardEl.style.transform = 'scale(1.22)';

    // 聚焦：killer 叠加 is-attacking-focus（红色双层光晕）
    killerEl.classList.add('is-attacking-focus');
    killerEl.style.zIndex = '3';

    // ★ 处决慢镜头：给 killer 临时覆盖更慢的 transition（比正常 SLIDE_MS 慢一倍）
    // 正常玩家/敌人滑动是 .6s，这里故意 .12s → 整个"走过来吃掉"的动作有仪式感
    const KILLER_SLIDE_MS = 1200;
    killerEl.style.transition = `left ${KILLER_SLIDE_MS}ms cubic-bezier(.22,.61,.36,1), top ${KILLER_SLIDE_MS}ms cubic-bezier(.22,.61,.36,1)`;

    // 非炮：等慢滑完成；炮：原位蓄势（也加长）
    const waitMs = killer.type === 'cannon' ? 800 : KILLER_SLIDE_MS;

    // 聚光灯跟随：滑动期间每帧同步 --sp-cx/--sp-cy + board transform-origin
    // （炮不移动，但保留相同循环以保证一致性）
    let rafId;
    const followSpotlight = () => {
      if (!document.body.contains(spotlight)) return;   // 已被清掉
      const r = killerEl.getBoundingClientRect();
      const cx = r.left + r.width / 2;
      const cy = r.top + r.height / 2;
      spotlight.style.setProperty('--sp-cx', cx + 'px');
      spotlight.style.setProperty('--sp-cy', cy + 'px');
      const br = boardEl.getBoundingClientRect();
      boardEl.style.transformOrigin = (cx - br.left) + 'px ' + (cy - br.top) + 'px';
      rafId = requestAnimationFrame(followSpotlight);
    };
    rafId = requestAnimationFrame(followSpotlight);

    state.fxTimers.push(setTimeout(() => {
      cancelAnimationFrame(rafId);   // 落地后停止跟随

      // ★ 清临时慢 transition（否则 killer 后续移动一直慢）
      killerEl.style.transition = '';

      // 落地：移除 is-attacking / is-attacking-focus → transform 过渡下沉（.3s），露出 is-killer 红脉冲
      killerEl.classList.remove('is-attacking', 'is-attacking-focus');

      // ★ 聚光灯 + 缩放同步还原
      spotlight.style.opacity = '0';
      boardEl.style.transform = '';
      boardEl.style.transformOrigin = '';

      // 爆炸 + 车消失（和车吃子时 victim 一致，用 .captured）
      captureFx(rook.col, rook.row, '敗!');
      rookEl.classList.add('captured');

      // 立即从数据层移除车，但 DOM 保留做消失动画
      state.pieces = state.pieces.filter((p) => p.id !== rook.id);
      pieceEls.delete(rook.id);

      // ★ 落地停留也加长：让"吃掉"的结果多停一下再弹面板
      const CLEANUP_MS = Math.max(TRANSFORM_DOWN_MS, 600);
      state.fxTimers.push(setTimeout(() => {
        if (rookEl) rookEl.remove();
        if (document.body.contains(spotlight)) spotlight.remove();
        killerEl.style.zIndex = '';

        state.over = true;
        state.busy = false;
        showResult();
      }, CLEANUP_MS));
    }, waitMs));
  }

  layerEl.addEventListener('click', (e) => {
    if (state.over || state.busy) return;

    const mark = e.target.closest('.mark');
    if (mark) {
      moveSelected(Number(mark.dataset.col), Number(mark.dataset.row));
      return;
    }

    const pieceEl = e.target.closest('.piece');
    if (pieceEl) {
      const piece = findPiece(Number(pieceEl.dataset.id));
      if (!piece) return;

      // 点红圈里的敌子 = 直接吃掉
      if (piece.side !== 'player') {
        if (pieceEl.classList.contains('is-target')) moveSelected(piece.col, piece.row);
        return;
      }

      if (piece.id === state.selectedId) {
        clearSelection();
        render();
      } else {
        selectPiece(piece);
      }
      return;
    }

    clearSelection();
    render();
  });

  /* ---------------- 回合流程 ---------------- */

  function shuffle(list) {
    for (let i = list.length - 1; i > 0; i -= 1) {
      const j = randInt(i + 1);
      [list[i], list[j]] = [list[j], list[i]];
    }
    return list;
  }

  // 在可走格里挑离车最远的一格；strict 时要求既不进车射程、也不将着车
  function bestSpotFor(piece, rook, occ, strict) {
    let best = null;
    let bestDist = -1;

    for (const spot of getMoves(piece, occ)) {
      if (spot.targetId) continue;

      const sim = new Map(occ);
      sim.delete(posKey(piece.col, piece.row));
      const moved = { ...piece, col: spot.col, row: spot.row };
      sim.set(posKey(spot.col, spot.row), moved);

      if (strict) {
        const hunted = getAttacks(rook, sim).some(
          (s) => s.col === spot.col && s.row === spot.row
        );
        if (hunted) continue;
      }

      const dist = Math.abs(spot.col - rook.col) + Math.abs(spot.row - rook.row);
      if (dist > bestDist) {
        bestDist = dist;
        best = spot;
      }
    }
    return best;
  }

  // 每回合固定动一枚：被车架住的优先，其次价值高的
  // 先找绝对安全的位置；全场都无路可逃时，也照样走一步
  function moveOneEnemy() {
    const rook = playerRook();
    if (!rook) return;

    const occ = occupancy();
    const hunted = new Set(
      getAttacks(rook, occ).map((s) => posKey(s.col, s.row))
    );

    const order = shuffle(state.pieces.filter((p) => p.side === 'enemy'));

    // 离车越近越先逃（不区分棋子类型 —— 兵和将谁离车近谁先跑）
    const distToRook = (p) => Math.abs(p.col - rook.col) + Math.abs(p.row - rook.row);
    order.sort((a, b) => {
      const ha = hunted.has(posKey(a.col, a.row)) ? 1 : 0;
      const hb = hunted.has(posKey(b.col, b.row)) ? 1 : 0;
      if (ha !== hb) return hb - ha;          // 被车攻击的优先
      return distToRook(a) - distToRook(b);    // 同被攻击时，离车近的先
    });

    // 只要有棋子被车架住，动的必须是它们中的一个，绝不让别的棋子代替
    const threatened = order.filter((p) => hunted.has(posKey(p.col, p.row)));
    const pool = threatened.length ? threatened : order;

    for (const strict of [true, false]) {
      for (const piece of pool) {
        const spot = bestSpotFor(piece, rook, occ, strict);
        if (!spot) continue;

        piece.col = spot.col;
        piece.row = spot.row;
        state.lastFled = piece.id;
        return;
      }
    }
  }

  // 找出攻击范围内包含某格的第一枚敌子
  function findKiller(rook) {
    const occ = occupancy();
    for (const p of state.pieces) {
      if (p.side !== 'enemy') continue;
      const hit = getAttacks(p, occ).some(
        (s) => s.col === rook.col && s.row === rook.row
      );
      if (hit) return p;
    }
    return null;
  }

  // 炮与目标之间隔着的炮架
  function cannonScreenOf(cannon, target) {
    const occ = occupancy();
    const dc = Math.sign(target.col - cannon.col);
    const dr = Math.sign(target.row - cannon.row);
    let col = cannon.col + dc;
    let row = cannon.row + dr;

    while (inBounds(col, row)) {
      const piece = occ.get(posKey(col, row));
      if (piece) return piece;
      col += dc;
      row += dr;
    }
    return null;
  }

  // 敌人回合：判定被吃 → 之后 M6/M7 在这里补「逃跑 → 生成」
  function resolveEnemyPhase() {
    const rook = playerRook();
    if (!rook) return;

    const killer = findKiller(rook);
    if (killer) {
      state.killer = killer;
      state.deadRook = rook;   // 保存车引用，供结算文案查炮架（车会在动画中从数据层移除）
      state.busy = true;   // 锁输入，动画期间不响应点击
      // 非炮：滑到车的位置盖住；炮：远程攻击，原位不动
      if (killer.type !== 'cannon') {
        killer.col = rook.col;
        killer.row = rook.row;
      }
      playKillerAttack(killer, rook);   // 异步动画链，结束后 showResult
      return;
    }

    if (getMoves(rook, occupancy()).length === 0) {
      state.trapped = true;
      state.over = true;
      return;
    }

    moveOneEnemy();

    // 开局那枚兵被吃掉后，立刻放第一波
    if (state.pendingFirstWave) {
      state.pendingFirstWave = false;
      state.sinceSpawn = 0;
      spawnWave();
      return;
    }

    // 开局兵一直没被吃，第 3 回合结束也直接放第一波
    if (state.gens === 0) {
      if (state.turn >= 3) {
        state.sinceSpawn = 0;
        spawnWave();
      }
      return;
    }

    state.sinceSpawn += 1;
    if (state.sinceSpawn >= spawnInterval()) {
      state.sinceSpawn = 0;
      spawnWave();
    }
  }

  function causeText() {
    if (state.trapped) return '你被自己的猎物围死了';

    const killer = state.killer;
    if (!killer) return '你被吃掉了';

    const name = PIECE_CHAR[killer.type] || '棋';
    if (killer.type === 'cannon') {
      // 动画中车已从数据层移除，优先用 deadRook 兜底查炮架
      const rook = state.deadRook || playerRook();
      const screen = rook ? cannonScreenOf(killer, rook) : null;
      return `被 ${name} 隔着 ${screen ? PIECE_CHAR[screen.type] : '一子'} 打死`;
    }
    return `被 ${name} 吃了`;
  }

  function showResult() {
    saveBest();
    deathTitleEl.textContent = causeText();
    finalScoreEl.textContent = state.score;
    finalTurnEl.textContent = state.turn;
    bestScoreEl.textContent = readBest();
    overlayEl.hidden = false;
    // 注意：聚光灯 + 缩放的还原已在 playKillerAttack 落地时同步开始（380ms 淡出），
    // 到 showResult 弹出时基本完成，不需要这里再做一次
  }

  // 调度 endTurn：每次调用前先取消已挂起的 endTurn timer，
  // 防止吃将后的 6s timer 和后续 crossBeam timer 叠加导致 endTurn 被执行两次
  function scheduleEndTurn(delay) {
    if (state._endTurnTimer) clearTimeout(state._endTurnTimer);
    state._endTurnTimer = setTimeout(() => {
      state._endTurnTimer = null;
      endTurn();
      if (!state.spawnQueue.length && !state.killer && !state.trapped) state.busy = false;
    }, delay);
  }

  function endTurn() {
    state.turn += 1;
    resolveEnemyPhase();   // 若被吃：启动 playKillerAttack（异步动画链），不立即 state.over
    render();
    // 有新波生成：敌人在棋盘内滑动（SLIDE_MS=600ms）结束后，
    // 再等 200ms 才开始从预览列表飞入——两层动画先后分明
    if (state.spawnQueue.length) {
      state.busy = true;
      state.fxTimers.push(setTimeout(() => {
        playSpawnAnimation();
      }, SLIDE_MS + SPAWN_AFTER_ENEMY_GAP));
    }
    // 围死（trapped）会在此处 state.over=true 且无 killer → 直接弹面板；
    // 被吃由 playKillerAttack 在动画结束后自行 state.over + showResult
    if (state.over && !state.killer) showResult();
  }

  /* ---------------- 开局 ---------------- */

  function resetState() {
    state.over = false;
    state.killer = null;
    state.deadRook = null;
    state.trapped = false;
    state.turn = 0;
    state.score = 0;
    state.gens = 0;
    state.sinceSpawn = 0;
    state.pendingFirstWave = false;
    state.lastFled = null;
    state.nextWave = rollWave();
    state.spawnQueue = [];
    state.busy = false;
    state.crossBeam = false;
    state.pendingCrossBeam = false;
    if (crossBeamBannerEl) {
      crossBeamBannerEl.classList.remove('crossbeam-in');
      crossBeamBannerEl.hidden = true;
    }
    // 清車被吃时的聚光灯 + 缩放
    document.querySelectorAll('.spotlight-overlay').forEach((el) => el.remove());
    boardEl.style.transform = '';
    boardEl.style.transformOrigin = '';
    overlayEl.hidden = true;

    state.fxTimers.forEach(clearTimeout);
    state.fxTimers = [];
    if (state._endTurnTimer) { clearTimeout(state._endTurnTimer); state._endTurnTimer = null; }
    if (state._bannerTimer) { clearTimeout(state._bannerTimer); state._bannerTimer = null; }

    layerEl.querySelectorAll('.piece, .burst-ring, .chip, .capture-text').forEach((el) => el.remove());
    boardEl.classList.remove('shake');
    pieceEls.clear();
  }

  function startGame() {
    resetState();
    state.pieces = [];
    const rook = addPiece('rook', 'player', randInt(COLS), randInt(ROWS));

    const first = firstSpawnSpot(rook);
    const openingPawn = addPiece('pawn', 'enemy', first.col, first.row);
    openingPawn.opening = true;

    clearSelection();
    render();
  }

  // ?lab 试摆：把六种棋子摆上棋盘，用来核对攻击范围
  function startLab() {
    resetState();
    state.pieces = [];
    addPiece('rook', 'player', 4, 5);
    addPiece('pawn', 'enemy', 2, 2);
    addPiece('advisor', 'enemy', 6, 2);
    addPiece('horse', 'enemy', 6, 7);
    addPiece('elephant', 'enemy', 2, 6);
    addPiece('cannon', 'enemy', 7, 4);
    addPiece('pawn', 'enemy', 7, 6);      // 炮架
    addPiece('elephant', 'enemy', 7, 8);  // 炮的靶子

    clearSelection();
    hintEl.textContent = '试摆模式：红色圆点是敌子的攻击范围';
    render();
  }

  const isLab = new URLSearchParams(location.search).has('lab');
  const newRound = isLab ? startLab : startGame;

  // ★ 测试模式包装：每次开新局都自动摆"车旁裸将 + 十字线上堆满敌子"
  function newRoundTest() {
    newRound();
    setTimeout(() => {
      const rook = state.pieces.find(p => p.side === 'player');
      if (!rook) return;
      state.pieces = state.pieces.filter(p => p.side === 'player');
      // 1. 车正上一格放将（优先上方，上方被边界挡就放下方）
      let genRow = rook.row - 1;
      if (genRow < 0) genRow = Math.min(9, rook.row + 1);
      const genCol = rook.col;
      addPiece('general', 'enemy', genCol, genRow);
      // 2. 将的十字线上散放几枚敌子（让十字火炮能炸到东西）
      const enemies = [
        { type: 'pawn',   col: genCol - 3, row: genRow },
        { type: 'pawn',   col: genCol + 3, row: genRow },
        { type: 'advisor',col: genCol, row: genRow - 2 },
        { type: 'cannon', col: genCol, row: genRow + 3 },
        { type: 'pawn',   col: genCol - 5, row: genRow },
        { type: 'pawn',   col: genCol + 5, row: genRow },
      ];
      for (const e of enemies) {
        if (inBounds(e.col, e.row) && !(e.col === rook.col && e.row === rook.row)) {
          addPiece(e.type, 'enemy', e.col, e.row);
        }
      }
      // 关闭一切 spawn 通道
      state.nextWave = [];
      state.pendingFirstWave = false;
      state.gens = 999;          // 让 gens === 0 的分支也不进
      state.sinceSpawn = 0;
      render();
      console.log('★ 测试模式：车在', rook.col, rook.row, '，将在', genCol, genRow);
    }, 50);
  }

  // 十字火炮 banner 的"我知道了"按钮：只隐藏 banner，不清 pendingCrossBeam（下次 moveSelected 仍会转正）
  const cbConfirm = document.getElementById('cb-confirm');
  if (cbConfirm) cbConfirm.addEventListener('click', () => {
    crossBeamBannerEl.classList.remove('crossbeam-in');
    crossBeamBannerEl.hidden = true;
    if (state._bannerTimer) { clearTimeout(state._bannerTimer); state._bannerTimer = null; }
  });

  // 统一弹 banner + 2.5s 自动隐藏
  function showBanner() {
    if (!crossBeamBannerEl) return;
    crossBeamBannerEl.hidden = false;
    void crossBeamBannerEl.offsetWidth;
    crossBeamBannerEl.classList.add('crossbeam-in');
    if (state._bannerTimer) clearTimeout(state._bannerTimer);
    state._bannerTimer = setTimeout(() => {
      crossBeamBannerEl.classList.remove('crossbeam-in');
      crossBeamBannerEl.hidden = true;
      state._bannerTimer = null;
    }, 2500);
  }

  restartEl.addEventListener('click', startGame);
  againEl.addEventListener('click', startGame);

  startGame();

  // —— 调试入口：在 Console 里直接触发十字火炮 ——
  window.__debugBeam = (col = 4, row = 4) => triggerCrossBeam(col, row);
  window.__debugTest = () => {
    state.crossBeam = true;
    triggerCrossBeam(4, 4);
  };
})();
