/*
 * save.js —— localStorage 存档：只存种子号 + 语义化操作序列 + 两个开关的取值快照。
 * 不存整张地图状态：重放时由种子重建地图，再按操作序列走一遍，保证存档体积小、可复现。
 * 操作序列记的是「起手格 / 并入格 / 落点」三元组，不是像素轨迹，回放与手指滑过多快无关。
 */
(function (global) {
  'use strict';

  global.WB = global.WB || {};

  // 自检跑在 node 里没有 localStorage，这里给一个内存兜底，接口保持一致。
  function memoryStore() {
    const map = new Map();
    return {
      getItem(k) { return map.has(k) ? map.get(k) : null; },
      setItem(k, v) { map.set(k, String(v)); },
      removeItem(k) { map.delete(k); },
      _keys() { return Array.from(map.keys()); }
    };
  }

  let saveCounter = 0;

  const Save = {
    _store() {
      if (typeof localStorage !== 'undefined') return localStorage;
      if (!this._mem) this._mem = memoryStore();
      return this._mem;
    },

    _allKeys() {
      const store = this._store();
      const prefix = global.WB.CONFIG.save.keyPrefix;
      const keys = [];
      if (typeof store._keys === 'function') {
        for (const k of store._keys()) if (k.indexOf(prefix) === 0) keys.push(k);
      } else {
        for (let i = 0; i < store.length; i++) {
          const k = store.key(i);
          if (k && k.indexOf(prefix) === 0) keys.push(k);
        }
      }
      return keys;
    },

    // 存一局。entry: { seed, ops, settings, savedAt }；返回存档键名。
    save(state, ops, settings) {
      const cfg = global.WB.CONFIG;
      // 口径：操作序列必须是数组。上游误传非数组（字符串/空值）时归一为空数组，
      // 避免把字符串等脏类型落盘，导致恢复侧按数组遍历直接抛错；正确调用方不受影响。
      const opsArr = Array.isArray(ops) ? ops.slice() : [];
      const entry = {
        v: 1,
        seed: state.seed,
        ops: opsArr,
        // 设置快照深拷贝落盘：外部后续回写传入对象不会污染存档副本。
        settings: settings ? JSON.parse(JSON.stringify(settings)) : {},
        savedAt: Date.now()
      };
      // 键名唯一性靠时间戳加自增计数器；不引入随机数，规则路径保持完全可复现。
      saveCounter += 1;
      const key = cfg.save.keyPrefix + 'save.' + entry.savedAt + '.' + saveCounter;
      this._store().setItem(key, JSON.stringify(entry));
      this._trim();
      return key;
    },

    list() {
      return this._allKeys().map(key => {
        const raw = this._store().getItem(key);
        try { return { key, entry: JSON.parse(raw) }; }
        catch (e) { return { key, entry: null }; }
      }).sort((a, b) => (a.entry && b.entry) ? a.entry.savedAt - b.entry.savedAt : 0);
    },

    load(key) {
      const raw = this._store().getItem(key);
      if (!raw) return null;
      // 与 list() 口径一致：坏档（截断/手改/非 JSON）解析失败返回 null，
      // 不向上抛未捕获异常打断继续对局；调用方按 null 处理即可。
      try { return JSON.parse(raw); }
      catch (e) { return null; }
    },

    remove(key) {
      this._store().removeItem(key);
    },

    // 只保留最近 maxSlots 局，超出的最旧存档先删（契约 §2 save.maxSlots）。
    _trim() {
      const all = this.list();
      const excess = all.length - global.WB.CONFIG.save.maxSlots;
      for (let i = 0; i < excess; i++) this.remove(all[i].key);
    }
  };

  global.WB.Save = Save;
})(typeof window !== 'undefined' ? window : globalThis);
