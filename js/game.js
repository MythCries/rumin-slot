/* るみんスロット 本体
 * 目押しの決まり：
 *   - リールの位置 pos は「中段の線を通過した文字数」。時間に比例して増えるだけ
 *   - stop を押した瞬間に画面へ描かれていた pos を四捨五入した位置で止まる
 *     （= 押した瞬間に 中段へいちばん近く見えていた文字が中段に、その上下が上段・下段に止まる）
 *   - 抽選・すべり・結果の差し替えは一切ない
 * アゴの決まり：
 *   - かけたアゴで有効になる線が決まる。有効な線の3文字が「るみん」か words にあればアゴがもらえる
 */
(() => {
  'use strict';
  const C = window.RUMIN_SLOT_CONFIG;
  const T = C.text;
  const $ = (s) => document.querySelector(s);
  const mod = (n, m) => ((n % m) + m) % m;
  const fill = (tpl, vars) => tpl.replace(/\{(\w+)\}/g, (_, k) => vars[k] ?? '');
  const store = {
    get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
    set(k, v) { try { localStorage.setItem(k, v); } catch { /* 保存できなくても遊べる */ } },
  };
  // 配当を変えた版ごとに記録を分ける（古い配当のベストと混ぜない）
  const KEY = { level: 'rumin-slot:level', bet: 'rumin-slot:bet:v2', sound: 'rumin-slot:sound', best: (id) => `rumin-slot:best:v2:${id}` };
  const TARGET = C.target.join('');
  const WORDS = new Set(C.words);
  // 線ごとの行（0 上段 / 1 中段 / 2 下段）を 左・中央・右 の順に
  const LINES = { top: [0, 0, 0], mid: [1, 1, 1], bottom: [2, 2, 2], down: [0, 1, 2], up: [2, 1, 0] };

  const el = {
    machine: $('#machine'), fx: $('#fx'), status: document.querySelector('.status'), lines: $('#lines'),
    title: $('#status-title'), sub: $('#status-sub'), start: $('#start'), sound: $('#sound'),
    levels: $('#levels'), levelsRow: $('#levels-row'), bets: $('#bets'), betsRow: $('#bets-row'), betInfo: $('#bet-info'), shareNote: $('#share-note'),
    ago: $('#ago'), left: $('#left'), best: $('#best'),
    share: $('#share'), shareH: $('#share-h'), shareImg: $('#share-img'), shareX: $('#share-x'), shareSave: $('#share-save'),
  };

  /* ---------- リール ---------- */
  const SPAN = [-2, -1, 0, 1, 2]; // 中段から見て何コマ先まで描くか
  const reels = [...document.querySelectorAll('.reel')].map((root, i) => {
    const stripEl = root.querySelector('.reel__strip');
    const cells = SPAN.map((d) => {
      const c = document.createElement('div');
      c.className = 'reel__cell';
      c.dataset.d = d;
      stripEl.appendChild(c);
      return c;
    });
    return { i, root, stripEl, cells, btn: $(`#stop-${i}`),
      strip: C.reels[i], pos: 0, pos0: 0, t0: 0, state: 'idle', base: null, from: 0, to: 0, snapT0: 0 };
  });

  let cellPx = 70;
  function measure() {
    cellPx = reels[0].cells[2].getBoundingClientRect().height || cellPx;
    // 文字 d は 中段より d コマ「上」に置く（数字の大きい文字が上から降りてくる）
    for (const r of reels) r.cells.forEach((c, k) => { c.style.transform = `translateY(${-SPAN[k] * cellPx}px)`; });
    reels.forEach((r) => draw(r, true));
  }

  function draw(r, force) {
    const base = Math.round(r.pos);
    if (force || base !== r.base) {
      r.base = base;
      const n = r.strip.length;
      r.cells.forEach((c, k) => { c.textContent = r.strip[mod(base + SPAN[k], n)]; });
    }
    r.stripEl.style.transform = `translate3d(0,${(r.pos - base) * cellPx}px,0)`;
  }

  // 止まるときの動き：進む向きなら少し行きすぎて戻る。戻る向きなら行きすぎずに すっと収まる
  const easeOutBack = (k) => { const s = 1.6; const x = k - 1; return 1 + x * x * ((s + 1) * x + s); };
  const easeOutCubic = (k) => 1 - (1 - k) ** 3;

  let raf = 0;
  function frame(now) {
    raf = 0;
    let busy = false;
    for (const r of reels) {
      if (r.state === 'spin') {
        r.pos = r.pos0 + (speed * Math.max(0, now - r.t0)) / 1000;
        busy = true;
      } else if (r.state === 'snap') {
        const k = (now - r.snapT0) / C.timing.snap;
        if (k >= 1) { r.pos = r.to; r.state = 'stopped'; r.root.classList.add('is-stopped'); draw(r); settled(); continue; }
        r.pos = r.from + (r.to - r.from) * (r.to >= r.from ? easeOutBack : easeOutCubic)(Math.max(0, k));
        busy = true;
      } else continue;
      draw(r);
    }
    if (busy) raf = requestAnimationFrame(frame);
  }

  // 止まったリールの row 行目（0 上段 / 1 中段 / 2 下段）の文字と、そのセル
  const symbolAt = (r, row) => r.strip[mod(r.to + 1 - row, r.strip.length)];
  const cellAt = (r, row) => r.cells[SPAN.indexOf(1 - row)];
  const lineWord = (name) => reels.map((r) => symbolAt(r, LINES[name][r.i])).join('');

  /* ---------- 進行 ---------- */
  const savedBet = () => C.bets.find((b) => b.amount === Number(store.get(KEY.bet, C.defaultBet))) ||
    C.bets.find((b) => b.amount === C.defaultBet) || C.bets[0];
  let level = C.levels.find((l) => l.id === store.get(KEY.level, C.defaultLevel)) ||
    C.levels.find((l) => l.id === C.defaultLevel) || C.levels[0];
  let bet = savedBet(); // 選んでいる賭け
  let spinBet = bet; // 直前（いま）の回に実際に使った賭け
  let speed = level.speed;
  let phase = 'idle'; // idle | spin | result
  let round = 0;
  let resultTimer = 0;
  let ago = C.game.startAgo;
  let left = C.game.spins;
  let gameOver = false;
  let wonWords = [];
  let jackCount = 0;
  const minBet = Math.min(...C.bets.map((b) => b.amount));
  // 選んだ賭けが払えないとき、次に実際に使う賭け（払える中でいちばん高いもの）
  const payable = () => (bet.amount <= ago ? bet : [...C.bets].reverse().find((b) => b.amount <= ago) || bet);

  function setStatus(title, sub, pop) {
    el.title.textContent = title;
    el.sub.textContent = sub;
    el.status.classList.remove('is-pop');
    if (pop) { void el.status.offsetWidth; el.status.classList.add('is-pop'); }
  }
  function paintHud() {
    el.ago.textContent = ago;
    el.left.textContent = left;
    const best = Number(store.get(KEY.best(level.id), 0));
    el.best.textContent = best ? `${level.label} ベスト ${best}` : '';
    // bet は本人が選んだ賭け（ボタンはいつもこれを示す）。spinBet は その回に実際に使った賭け（盤面と配当はこれで決まる）。
    // アゴが足りない回は spinBet だけが下がり、bet は変えない。アゴが戻れば また bet で回る
    const next = payable();
    el.machine.dataset.bet = (phase === 'idle' ? next : spinBet).amount; // 盤面に効いている賭け
    for (const b of C.bets) {
      const input = $(`#bet-${b.amount}`);
      input.disabled = phase === 'spin' || gameOver || b.amount > ago;
      input.checked = b === bet;
    }
    // 説明：回っているあいだは その回の配当、止まっているあいだは 次の回の配当
    const info = phase === 'spin' ? spinBet : next;
    const note = gameOver || info === bet ? '' : fill(phase === 'spin' ? T.betNowNote : T.betNote, { bet: info.amount });
    el.betInfo.innerHTML = fill(T.betInfo, info) + (note ? `<small>${note}</small>` : '');
    // 難易度はゲームの途中で変えられない（スコアの条件をそろえるため）
    el.levels.disabled = phase === 'spin' || (!gameOver && left !== C.game.spins);
  }
  function clearMarks() {
    el.machine.classList.remove('is-jackpot');
    el.fx.replaceChildren();
    el.lines.querySelectorAll('.is-win').forEach((n) => n.classList.remove('is-win'));
    for (const r of reels) { r.root.classList.remove('is-reach'); r.cells.forEach((c) => c.classList.remove('is-win')); }
  }

  function newGame() {
    ago = C.game.startAgo; left = C.game.spins; gameOver = false; wonWords = []; jackCount = 0;
    phase = 'idle';
    round++;
    clearMarks();
    hideShare();
    bet = savedBet();
    spinBet = bet;
    el.start.textContent = 'start';
    setStatus(C.title, T.idleSub);
    paintHud();
  }

  function start() {
    if (phase === 'spin') return;
    if (gameOver) { newGame(); return; }
    const use = payable();
    if (use.amount > ago) return;
    spinBet = use; // 選んだ賭け（bet）は書きかえない
    phase = 'spin';
    round++;
    clearTimeout(resultTimer);
    ago -= use.amount;
    left--;
    speed = level.speed;
    clearMarks();
    hideShare();
    const now = performance.now();
    for (const r of reels) {
      r.pos0 = Math.random() * r.strip.length; // 開始位置はリールごとにランダム
      r.pos = r.pos0; r.t0 = now; r.state = 'spin';
      r.root.classList.remove('is-stopped');
      r.btn.disabled = false;
      draw(r, true);
    }
    el.start.disabled = true;
    setStatus(C.title, T.spinSub);
    paintHud();
    sfx.start();
    if (!raf) raf = requestAnimationFrame(frame);
  }

  function stop(i) {
    const r = reels[i];
    if (phase !== 'spin' || r.state !== 'spin') return;
    r.from = r.pos; // いま画面に描かれている位置
    r.to = Math.round(r.pos); // 中段にいちばん近い文字
    r.snapT0 = performance.now();
    r.state = 'snap';
    r.btn.disabled = true;
    r.btn.classList.add('is-pressed');
    setTimeout(() => r.btn.classList.remove('is-pressed'), 140);
    sfx.stop(i);
    checkReach();
    if (!raf) raf = requestAnimationFrame(frame);
  }

  function checkReach() {
    const spinning = reels.filter((r) => r.state === 'spin');
    if (spinning.length !== 1) return;
    const others = reels.filter((r) => r.state !== 'spin');
    const reach = spinBet.lines.some((name) => others.every((r) => symbolAt(r, LINES[name][r.i]) === C.target[r.i]));
    if (!reach) return;
    spinning[0].root.classList.add('is-reach'); // 見た目と音だけ。速度も判定も変えない
    el.sub.textContent = T.reachSub;
    sfx.reach();
  }

  function settled() {
    if (phase !== 'spin' || reels.some((r) => r.state !== 'stopped')) return;
    const myRound = round;
    resultTimer = setTimeout(() => { if (myRound === round) showResult(); }, C.timing.resultDelay);
  }

  function showResult() {
    phase = 'result';
    reels.forEach((r) => r.root.classList.remove('is-reach'));
    // この回に使った賭けの線を順に見て アゴがもらえる言葉をさがす
    const wins = [];
    for (const name of spinBet.lines) {
      const word = lineWord(name);
      const pay = word === TARGET ? spinBet.jackpot : WORDS.has(word) ? spinBet.word : 0;
      if (pay) wins.push({ name, word, ago: pay });
    }
    wins.sort((a, b) => b.ago - a.ago);
    const total = wins.reduce((s, w) => s + w.ago, 0);
    ago += total;
    for (const w of wins) {
      el.lines.querySelector(`[data-line="${w.name}"]`).classList.add('is-win');
      reels.forEach((r) => cellAt(r, LINES[w.name][r.i]).classList.add('is-win'));
      if (w.word === TARGET) jackCount++;
      else if (!wonWords.includes(w.word)) wonWords.push(w.word);
    }
    const hit = wins.some((w) => w.word === TARGET);
    if (hit) {
      setStatus(T.jackpotTitle, fill(T.jackpotSub, { ago: total }), true);
      el.machine.classList.add('is-jackpot');
      burst();
      sfx.fanfare();
    } else if (wins.length) {
      if (wins.length === 1) setStatus(fill(T.winTitle, { word: wins[0].word, ago: total }), T.winSub, true);
      else setStatus(fill(T.multiTitle, { ago: total }), wins.map((w) => w.word).join('　'), true);
      sfx.win();
    } else {
      setStatus(C.title, T.missSub);
      sfx.miss();
    }
    el.start.disabled = false;
    if (left <= 0 || ago < minBet) endGame();
    else if (hit) prepareShare('word'); // 途中の共有は「るみん」のときだけ
    paintHud();
  }

  function endGame() {
    gameOver = true;
    left = Math.max(0, left);
    if (ago > Number(store.get(KEY.best(level.id), 0))) store.set(KEY.best(level.id), ago);
    el.sub.textContent = fill(T.endSub, { ago });
    el.start.textContent = 'もういちど あそぶ';
    prepareShare('score').then((shown) => {
      if (shown) el.share.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    });
  }

  /* ---------- 「るみん」の星と月 ---------- */
  const SHAPES = {
    star: '<path d="M12 1.8l3 6.4 7 .9-5.1 4.8 1.3 6.9L12 17.4l-6.2 3.4 1.3-6.9L2 9.1l7-.9z"/>',
    heart: '<path d="M12 21C5 15.5 2 12 2 8.2 2 5.3 4.2 3.2 7 3.2c2 0 3.7 1 5 2.8 1.3-1.8 3-2.8 5-2.8 2.8 0 5 2.1 5 5 0 3.8-3 7.3-10 12.8z"/>',
    moon: '<path d="M15.5 2.5a9.5 9.5 0 1 0 6 16.2A8 8 0 0 1 15.5 2.5z"/>',
  };
  function burst() {
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    const colors = ['var(--honey)', 'var(--pink)', 'var(--aqua)'];
    const names = ['star', 'moon', 'star', 'heart'];
    let html = '';
    for (let k = 0; k < 26; k++) {
      const a = (k / 26) * Math.PI * 2 + Math.random() * 0.3;
      const dist = 110 + Math.random() * 130;
      html += `<svg viewBox="-2 -2 28 28" style="--x:${Math.cos(a) * dist}px;--y:${Math.sin(a) * dist * 0.8 - 30}px;` +
        `--r:${(Math.random() - 0.5) * 240}deg;--s:${22 + Math.random() * 22}px;--dl:${Math.random() * 0.25}s;` +
        `--t:${C.timing.jackpotFx / 1000 - 0.3}s" fill="${colors[k % 3]}" stroke="#fff" stroke-width="2.5" ` +
        `stroke-linejoin="round" paint-order="stroke">${SHAPES[names[k % 4]]}</svg>`;
    }
    el.fx.innerHTML = html;
    const myRound = round;
    setTimeout(() => { if (myRound === round) el.fx.replaceChildren(); }, C.timing.jackpotFx + 300);
  }

  /* ---------- 効果音（Web Audio で合成。音声ファイルは使わない） ---------- */
  let soundOn = store.get(KEY.sound, '1') === '1';
  let ac = null;
  // 音の出口は1回だけ作る。止まっていたら（別のタブから戻ったときなど）起こす
  function audioReady() {
    if (!ac) {
      try { ac = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' }); } catch { return false; }
    }
    if (ac.state !== 'running') ac.resume().catch(() => { /* 次の操作でもう一度ためす */ });
    return true;
  }
  // 最初の操作で先に作っておく（鳴らすときに作ると最初の音が遅れる）。作れたら この見張りは外す
  const UNLOCK = ['pointerdown', 'touchend', 'keydown'];
  function unlock() {
    if (!soundOn || !audioReady()) return;
    for (const ev of UNLOCK) removeEventListener(ev, unlock, true);
  }
  for (const ev of UNLOCK) addEventListener(ev, unlock, { capture: true, passive: true });
  document.addEventListener('visibilitychange', () => { if (!document.hidden && ac && soundOn) audioReady(); });

  function tone(freq, at, dur, type = 'triangle', vol = 0.16, slideTo = 0) {
    if (!soundOn || !audioReady()) return;
    try {
      const t = ac.currentTime + at;
      const o = ac.createOscillator();
      const g = ac.createGain();
      o.type = type;
      o.frequency.setValueAtTime(freq, t);
      if (slideTo) o.frequency.exponentialRampToValueAtTime(slideTo, t + dur);
      g.gain.setValueAtTime(vol, t); // 立ち上がりの待ちをなくして 押した瞬間に鳴らす
      g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
      o.connect(g).connect(ac.destination);
      o.start(t);
      o.stop(t + dur + 0.03);
    } catch { /* 音が出せなくても遊べる */ }
  }
  const sfx = {
    start() { tone(330, 0, 0.16, 'triangle', 0.14, 660); },
    stop(i) { tone([523, 659, 784][i], 0, 0.14, 'square', 0.08); tone([262, 330, 392][i], 0, 0.1, 'triangle', 0.14); },
    reach() { [0, 0.12, 0.24, 0.36].forEach((t, k) => tone(k % 2 ? 1175 : 988, t, 0.1, 'triangle', 0.12)); },
    miss() { tone(330, 0, 0.12, 'triangle', 0.1, 262); },
    win() { [784, 988, 1175, 1568].forEach((f, k) => tone(f, k * 0.08, 0.14, 'triangle', 0.13)); },
    fanfare() {
      [523, 659, 784, 1047].forEach((f, k) => tone(f, k * 0.11, 0.16, 'square', 0.08));
      [523, 659, 784, 1047, 1319].forEach((f) => tone(f, 0.48, 0.9, 'triangle', 0.09));
      tone(2093, 0.6, 0.5, 'sine', 0.05);
    },
  };
  function paintSound() {
    el.sound.setAttribute('aria-pressed', String(soundOn));
    el.sound.textContent = soundOn ? 'おと：あり' : 'おと：なし';
  }

  /* ---------- 共有（画像と投稿文） ----------
   * 画像は作るのに時間がかかる（書体の読みこみ待ち）。そのあいだにゲームが進んでも混ざらないように、
   * 作りはじめた時点の内容を snap に写し、絵を描く関数は snap だけを見る。
   * 作り終えたときに 別の回へ進んでいたら 何も書きかえずに捨てる。 */
  const css = getComputedStyle(document.documentElement);
  const tok = (n) => css.getPropertyValue(n).trim();
  const FONT = '"M PLUS Rounded 1c", "Hiragino Maru Gothic ProN", "Yu Gothic", sans-serif';
  const W = 1200; const H = 675;
  let shareToken = 0;
  let shareFile = null;
  let shareText = '';
  let blobUrl = '';
  let shareFailed = false; // 共有シートが失敗した端末では 以後リンクで投稿画面を開く

  function hideShare() {
    shareToken++; // 作りかけの画像があれば無効にする
    shareFile = null;
    shareText = '';
    el.share.hidden = true;
  }

  function rrect(g, x, y, w, h, r, keep) {
    if (!keep) g.beginPath();
    g.moveTo(x + r, y);
    g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
    g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r);
    g.closePath();
  }
  function star(g, cx, cy, R, rot = 0) {
    g.beginPath();
    for (let k = 0; k < 10; k++) {
      const a = rot + (k * Math.PI) / 5 - Math.PI / 2;
      const rr = k % 2 ? R * 0.48 : R;
      g.lineTo(cx + Math.cos(a) * rr, cy + Math.sin(a) * rr);
    }
    g.closePath();
  }
  function stickerStar(g, x, y, R, color, rot = 0) {
    star(g, x, y, R, rot);
    g.lineJoin = 'round'; g.strokeStyle = tok('--sticker-edge'); g.lineWidth = 10; g.stroke();
    g.fillStyle = tok(color); g.fill();
  }
  function moon(g, x, y, R) {
    g.save();
    g.beginPath(); g.arc(x, y, R, 0, Math.PI * 2); g.arc(x + R * 0.46, y - R * 0.35, R * 0.85, 0, Math.PI * 2, true);
    g.clip('evenodd');
    g.fillStyle = tok('--honey'); g.beginPath(); g.arc(x, y, R, 0, Math.PI * 2); g.fill();
    g.restore();
  }
  // 幅 maxW に収まるまで文字を小さくして、その大きさを返す
  function fitSize(g, text, size, maxW, weight = 800) {
    let s = size;
    for (; s > 24; s -= 4) { g.font = `${weight} ${s}px ${FONT}`; if (g.measureText(text).width <= maxW) break; }
    return s;
  }
  function sticker(g, text, x, y, size, maxW = W - 160) {
    const s = fitSize(g, text, size, maxW - size * 0.3);
    g.font = `800 ${s}px ${FONT}`;
    g.textAlign = 'center'; g.textBaseline = 'middle'; g.lineJoin = 'round';
    const edge = s * 0.17;
    g.strokeStyle = tok('--pink-deep'); g.lineWidth = edge + 8;
    g.strokeText(text, x, y + 5); g.strokeText(text, x, y);
    g.strokeStyle = tok('--sticker-edge'); g.lineWidth = edge;
    g.strokeText(text, x, y);
    g.fillStyle = tok('--pink');
    g.fillText(text, x, y);
  }
  function clouds(g, color) {
    g.fillStyle = tok(color);
    for (let k = 0; k <= 8; k++) { g.beginPath(); g.arc(k * 150, H + 12, k % 2 ? 58 : 82, 0, Math.PI * 2); g.fill(); }
  }
  const STARS = [[56, 172, 24, '--honey'], [180, 250, 34, '--pink'], [84, 430, 30, '--aqua'], [1120, 250, 30, '--honey'], [1040, 420, 36, '--pink'],
    [1136, 520, 22, '--aqua'], [150, 545, 20, '--honey'], [640, 84, 16, '--aqua'], [860, 100, 18, '--pink'], [1010, 560, 16, '--honey']];

  /* 地・柄・雲・タイトル・難易度・下の注記。
   * 雰囲気は難易度で変える：normal は白い地にうす紫の雲、hard はピンクの地に白い雲と三日月とリボン。
   * 豪華さはスコアで変える（config の cardTiers）：0 かざりなし／1 星がちらばる／2 光と飾り枠と四すみの星。 */
  function cardBase(g, snap) {
    const hard = snap.hard; const top = snap.tier === 2;
    g.fillStyle = tok(hard ? '--candy-soft' : '--surface'); g.fillRect(0, 0, W, H);
    if (top) {
      // スコアのうしろから光がひろがる（平らな塗りの放射）
      g.fillStyle = tok(hard ? '--surface' : '--candy-soft');
      const cx = W / 2; const cy = 310; const n = 28;
      for (let k = 0; k < n; k += 2) {
        const a0 = (k / n) * Math.PI * 2 - 0.05; const a1 = ((k + 1) / n) * Math.PI * 2 - 0.05;
        g.beginPath(); g.moveTo(cx, cy); g.lineTo(cx + Math.cos(a0) * 1400, cy + Math.sin(a0) * 1400);
        g.lineTo(cx + Math.cos(a1) * 1400, cy + Math.sin(a1) * 1400); g.closePath(); g.fill();
      }
    } else if (!hard && snap.tier === 0) {
      // normal のかざりなし：上にストライプの帯
      g.save(); g.beginPath(); g.rect(0, 0, W, 44); g.clip();
      g.fillStyle = tok('--ground-lilac'); g.fillRect(0, 0, W, 44);
      g.fillStyle = tok('--ground-lilac-stripe');
      for (let x = -40; x < W + 80; x += 48) {
        g.beginPath(); g.moveTo(x, 0); g.lineTo(x + 16, 0); g.lineTo(x + 16 - 25, 44); g.lineTo(x - 25, 44); g.closePath(); g.fill();
      }
      g.restore();
    }
    clouds(g, hard ? '--surface-raised' : '--ground-lilac');
    if (snap.tier >= 1) for (const [x, y, R, c] of STARS) stickerStar(g, x, y + (top ? 20 : 0), R, c, x * 0.01);
    if (hard) moon(g, 1052, top ? 150 : 132, 56);
    if (top) {
      // 飾り枠：濃いピンクの太枠＋内側の白フチ、四すみに星
      g.beginPath(); g.rect(0, 0, W, H); rrect(g, 22, 22, W - 44, H - 44, 34, true); g.fillStyle = tok('--pink-deep'); g.fill('evenodd');
      rrect(g, 27, 27, W - 54, H - 54, 30); g.strokeStyle = tok('--sticker-edge'); g.lineWidth = 8; g.stroke();
      rrect(g, 34, 34, W - 68, H - 68, 26); g.strokeStyle = tok('--pink'); g.lineWidth = 4; g.stroke();
      for (const [x, y] of [[40, 40], [W - 40, 40], [40, H - 40], [W - 40, H - 40]]) stickerStar(g, x, y, 30, '--honey', 0.2);
    }
    const tx = top ? 78 : 64; const ty = top ? 100 : 96;
    g.textBaseline = 'middle';
    g.font = `800 ${hard ? 34 : 40}px ${FONT}`; g.textAlign = 'left'; g.fillStyle = tok('--ink');
    g.fillText(C.title, tx, ty);
    if (hard) {
      // リボンの帯に hard
      const rw = 250; const rx = (W - rw) / 2; const ry = top ? 46 : 36;
      g.fillStyle = tok('--pink');
      for (const sgn of [-1, 1]) { // しっぽ
        const x = sgn < 0 ? rx : rx + rw;
        g.beginPath(); g.moveTo(x, ry + 16); g.lineTo(x + sgn * 56, ry + 16); g.lineTo(x + sgn * 38, ry + 44);
        g.lineTo(x + sgn * 56, ry + 72); g.lineTo(x, ry + 72); g.closePath(); g.fill();
      }
      rrect(g, rx, ry, rw, 64, 16); g.strokeStyle = tok('--sticker-edge'); g.lineWidth = 8; g.stroke();
      g.fillStyle = tok('--pink-deep'); g.fill();
      g.font = `800 40px ${FONT}`; g.textAlign = 'center'; g.fillStyle = tok('--on-pink-deep');
      g.fillText(snap.levelLabel, W / 2, ry + 31);
    } else {
      g.font = `800 28px ${FONT}`;
      const lw = g.measureText(snap.levelLabel).width + 56; const lx = tx + 330;
      rrect(g, lx, ty - 24, lw, 48, 24);
      g.strokeStyle = tok('--sticker-edge'); g.lineWidth = 8; g.stroke();
      g.fillStyle = tok('--lavender'); g.fill();
      g.fillStyle = tok('--on-pastel'); g.textAlign = 'center';
      g.fillText(snap.levelLabel, lx + lw / 2, ty + 1);
    }
    g.font = `700 26px ${FONT}`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = tok('--ink-muted');
    g.fillText(`${C.hashtag}　${T.cardNote}`, W / 2, top ? 560 : 566);
  }

  async function renderCard(draw, texts) {
    const cv = document.createElement('canvas');
    cv.width = W; cv.height = H;
    const g = cv.getContext('2d');
    try {
      const all = texts + C.title + C.hashtag + T.cardNote;
      await Promise.all([document.fonts.load(`800 80px "M PLUS Rounded 1c"`, all), document.fonts.load(`700 26px "M PLUS Rounded 1c"`, all)]);
    } catch { /* 代わりの丸ゴシックで描く */ }
    draw(g);
    return new Promise((res) => cv.toBlob(res, 'image/png'));
  }

  // 途中の画像（るみんがそろった回）：3文字を大きく
  function drawWordCard(g, snap) {
    cardBase(g, snap); const top = snap.tier === 2;
    const S = top ? 210 : 230; const gap = 36; const x0 = (W - (S * 3 + gap * 2)) / 2; const y0 = top ? 150 : 142;
    [...snap.word].forEach((ch, k) => {
      const x = x0 + k * (S + gap);
      rrect(g, x, y0 + 10, S, S, 36); g.fillStyle = '#e3abd8'; g.fill();
      rrect(g, x, y0, S, S, 36); g.fillStyle = tok('--surface-raised'); g.fill();
      g.strokeStyle = tok('--pink'); g.lineWidth = 8; g.stroke();
      sticker(g, ch, x + S / 2, y0 + S / 2 + 4, S * 0.65);
    });
    sticker(g, snap.message, W / 2, top ? 462 : 472, 88);
  }

  // ゲーム終了の画像：スコアを大きく。下に「るみん ×回数」と そろえた言葉を小さく
  function drawScoreCard(g, snap) {
    cardBase(g, snap); const top = snap.tier === 2;
    const label = fill(T.cardScoreLabel, { n: snap.played });
    g.font = `800 34px ${FONT}`; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillStyle = tok('--ink');
    if (top) { // 光の上でも読めるように白い板に載せる
      const lw = g.measureText(label).width + 48;
      rrect(g, (W - lw) / 2, 152, lw, 52, 26); g.fillStyle = tok('--surface-raised'); g.fill();
      g.strokeStyle = tok('--candy'); g.lineWidth = 4; g.stroke(); g.fillStyle = tok('--ink');
    }
    g.fillText(label, W / 2, top ? 179 : 178);
    sticker(g, `${snap.ago}${C.unit}`, W / 2, top ? 318 : 300, top ? 190 : 170, top ? 1000 : 1040);
    // 札：先頭に るみんの回数、つづけて言葉を4つまで。はみ出すときは文字を小さくする
    const chips = [];
    if (snap.jackCount) chips.push({ text: `${TARGET} ×${snap.jackCount}`, jack: true });
    for (const w of snap.words.slice(0, 4)) chips.push({ text: w, jack: false });
    if (!chips.length) return;
    const maxW = top ? 1000 : 1080; const gap = 16;
    let size = 40; let ws = [];
    for (; size >= 22; size -= 2) {
      g.font = `800 ${size}px ${FONT}`;
      ws = chips.map((c) => g.measureText(c.text).width + size * 1.5);
      if (ws.reduce((a, b) => a + b, 0) + gap * (chips.length - 1) <= maxW) break;
    }
    const h = size * 1.8; const y = (top ? 452 : 430) + (72 - h) / 2;
    let x = (W - (ws.reduce((a, b) => a + b, 0) + gap * (chips.length - 1))) / 2;
    chips.forEach((c, k) => {
      rrect(g, x, y + 6, ws[k], h, h / 2); g.fillStyle = '#e3abd8'; g.fill();
      rrect(g, x, y, ws[k], h, h / 2); g.fillStyle = tok('--surface-raised'); g.fill();
      g.strokeStyle = tok(c.jack ? '--pink' : '--candy'); g.lineWidth = 6; g.stroke();
      g.fillStyle = tok(c.jack ? '--pink-deep' : '--ink'); g.textAlign = 'center'; g.textBaseline = 'middle';
      g.fillText(c.text, x + ws[k] / 2, y + h / 2 + 2);
      x += ws[k] + gap;
    });
  }

  // kind: 'score'（ゲーム終了）か 'word'（途中のるみん）。画面に出せたら true
  async function prepareShare(kind) {
    const token = ++shareToken;
    // ここで内容を固定する。このあと ago や level が変わっても 画像と投稿文には影響しない
    const snap = { kind, ago, played: C.game.spins - left, words: [...wonWords], jackCount,
      levelLabel: level.label, hard: level.id === 'hard',
      tier: kind === 'word' ? 1 : C.cardTiers.filter((t) => ago >= t).length,
      word: TARGET, message: T.jackpotTitle };
    const url = C.publicUrl ? `\n${C.publicUrl}` : '';
    let text; let heading; let alt; let name; let blob;
    if (kind === 'score') {
      text = fill(T.postScore, { ago: snap.ago, level: snap.levelLabel, tags: C.postTags,
        rumin: snap.jackCount ? fill(T.postScoreRumin, { n: snap.jackCount }) : '' }) + url;
      heading = T.shareScore;
      alt = `${fill(T.cardScoreLabel, { n: snap.played })} ${snap.ago}${C.unit}（${C.title} ${snap.levelLabel}）`;
      name = `rumin-slot-${snap.levelLabel}-${snap.ago}ago.png`;
      blob = await renderCard((g) => drawScoreCard(g, snap),
        `${snap.ago}${C.unit}${T.cardScoreLabel}${snap.words.join('')}${TARGET}×0123456789${snap.levelLabel}`);
    } else {
      text = fill(T.postJackpot, { word: snap.word, tags: C.postTags, level: snap.levelLabel }) + url;
      heading = T.shareWord;
      alt = `${snap.message}（${C.title} ${snap.levelLabel}）`;
      name = `rumin-slot-${snap.word}.png`;
      blob = await renderCard((g) => drawWordCard(g, snap), snap.word + snap.message + snap.levelLabel);
    }
    if (token !== shareToken || !blob) return false; // 待っているあいだに次へ進んだ。古い内容で書きかえない
    // ここから先は待ち時間なし。画像・投稿文・リンク・ファイルをまとめて入れかえる
    if (blobUrl) URL.revokeObjectURL(blobUrl);
    blobUrl = URL.createObjectURL(blob);
    try { shareFile = new File([blob], name, { type: 'image/png' }); } catch { shareFile = null; }
    shareText = text;
    el.shareH.textContent = heading;
    el.shareX.href = `https://x.com/intent/post?text=${encodeURIComponent(text)}`;
    el.shareImg.src = blobUrl;
    el.shareImg.alt = alt;
    el.shareSave.href = blobUrl;
    el.shareSave.download = name;
    el.share.hidden = false;
    return true;
  }

  // スマホで画像つき共有ができる端末は共有シートを開く。できない端末は投稿画面へ移動（画像は保存ボタンで）
  el.shareX.addEventListener('click', (e) => {
    const touch = matchMedia('(pointer: coarse)').matches;
    if (!touch || !shareFile || !navigator.canShare || shareFailed) return;
    let ok = false;
    try { ok = navigator.canShare({ files: [shareFile] }); } catch { ok = false; }
    if (!ok) return;
    e.preventDefault();
    navigator.share({ files: [shareFile], text: shareText }).catch((err) => {
      if (err && err.name === 'AbortError') return; // 本人がやめた。何もしない
      // 端末の都合で共有できなかった。次からは投稿画面へのリンクとして働かせ、保存→手で投稿 を案内する
      shareFailed = true;
      el.shareNote.textContent = T.shareFailNote;
    });
  });

  /* ---------- 操作 ---------- */
  for (const r of reels) {
    const press = (e) => { if (r.state === 'spin') { e.preventDefault(); stop(r.i); } };
    r.btn.addEventListener('pointerdown', press);
    // リール自体で止められるのは マウスとペンだけ。指はスクロールしようとして触ることがあるので stop ボタンだけにする
    r.root.addEventListener('pointerdown', (e) => { if (e.pointerType !== 'touch') press(e); });
    r.btn.addEventListener('click', () => stop(r.i)); // キーボードや読み上げ操作用
  }
  el.start.addEventListener('click', start);

  // スペースキー：回転中は左から順に止める。止まっているときは start。
  // ほかのボタン（おと・むずかしさ など）にフォーカスがあるときは、そのボタン本来の動きだけにする
  let swallowSpaceUp = false;
  // いまフォーカスのあるボタンを キーボード（Tab や矢印）で選んだのかどうか。
  // :focus-visible は キーを押した時点で真になってしまうので使えない。自分で覚えておく
  let byKey = false; let keyFocus = false;
  document.addEventListener('pointerdown', () => { byKey = false; keyFocus = false; }, true);
  document.addEventListener('keydown', (e) => { if (e.code !== 'Space') byKey = true; }, true);
  document.addEventListener('focusin', () => { keyFocus = byKey; }, true);
  document.addEventListener('keydown', (e) => {
    if (e.code !== 'Space') return;
    const a = document.activeElement;
    const mine = a === el.start || reels.some((r) => r.btn === a);
    // 「ほかのボタンを操作中」とみなすのは キーボードで選んだときだけ（keyFocus）。
    // マウスや指で押したあとに残っているフォーカスは無視して、スペースキーはゲームの操作にする
    const other = !mine && a && a !== document.body && keyFocus && /^(BUTTON|INPUT|A|SUMMARY|SELECT|TEXTAREA)$/.test(a.tagName);
    if (other) return;
    if (phase === 'spin') {
      e.preventDefault();
      swallowSpaceUp = true; // フォーカス中のボタンが keyup で押されるのを止める
      if (!e.repeat) { const next = reels.find((r) => r.state === 'spin'); if (next) stop(next.i); }
      return;
    }
    e.preventDefault();
    swallowSpaceUp = true;
    if (!e.repeat) start();
  });
  document.addEventListener('keyup', (e) => {
    if (e.code === 'Space' && swallowSpaceUp) { e.preventDefault(); swallowSpaceUp = false; }
  });

  el.sound.addEventListener('click', () => {
    soundOn = !soundOn;
    store.set(KEY.sound, soundOn ? '1' : '0');
    paintSound();
    if (soundOn) tone(880, 0, 0.1);
  });

  function chip(row, name, id, html, checked, onPick) {
    const label = document.createElement('label');
    label.className = 'level';
    label.innerHTML = `<input type="radio" name="${name}" id="${id}"><span>${html}</span>`;
    label.firstChild.checked = checked;
    label.firstChild.addEventListener('change', onPick);
    row.appendChild(label);
  }
  for (const l of C.levels) {
    chip(el.levelsRow, 'level', `level-${l.id}`, l.label, l === level, () => {
      level = l; speed = l.speed; store.set(KEY.level, l.id); paintHud();
    });
  }
  for (const b of C.bets) {
    // どの線が有効かを 小さな図で見せる
    const P = { top: [3, 6, 23, 6], mid: [3, 13, 23, 13], bottom: [3, 20, 23, 20], down: [4, 4, 22, 22], up: [4, 22, 22, 4] };
    const map = `<svg class="betmap" viewBox="0 0 26 26" aria-hidden="true"><rect x="1" y="1" width="24" height="24" rx="6"/>` +
      b.lines.map((n) => `<line x1="${P[n][0]}" y1="${P[n][1]}" x2="${P[n][2]}" y2="${P[n][3]}"/>`).join('') + '</svg>';
    chip(el.betsRow, 'bet', `bet-${b.amount}`, `${map}${b.amount}<small>${C.unit}</small>`, b === bet, () => {
      bet = b; store.set(KEY.bet, b.amount); paintHud();
    });
  }

  // はじめの表示：目標の3文字を中段にならべておく
  reels.forEach((r) => { r.pos = Math.max(0, r.strip.indexOf(C.target[r.i])); r.to = r.pos; });
  setStatus(C.title, T.idleSub);
  paintSound();
  paintHud();
  measure();
  addEventListener('resize', measure);
  if (document.fonts?.ready) document.fonts.ready.then(measure);
})();
