/*
 * rng.js —— 带种子、可复现的伪随机数源。
 * 为什么自己实现：全工程禁止使用浏览器自带随机数，同一种子必须重放出同一张地图、同一批 AI 落位。
 * 派生子流用盐值把地图随机流和 AI 随机流彻底分开：AI 侧多调一次随机，不会改写后面的地图布局。
 */
(function (global) {
  'use strict';

  global.WB = global.WB || {};

  // mulberry32：状态压缩到 32 位、序列短而均匀，足够本工程 130 格的规模，且结果逐位可复现。
  function makeGenerator(seed) {
    let a = seed >>> 0;
    return function next() {
      a = (a + 0x6D2B79F5) | 0;
      let t = Math.imul(a ^ (a >>> 15), 1 | a);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  // 字符串盐值哈希：把 'map' / 'ai' 这类子流名混进种子，避免两条子流产出相同序列。
  function hashString(str) {
    let h = 1779033703 ^ str.length;
    for (let i = 0; i < str.length; i++) {
      h = Math.imul(h ^ str.charCodeAt(i), 3432918353);
      h = (h << 13) | (h >>> 19);
    }
    return h >>> 0;
  }

  function mixSeed(seed, salt) {
    let h = (seed >>> 0) ^ hashString(salt);
    h = Math.imul(h ^ (h >>> 16), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    return (h ^ (h >>> 16)) >>> 0;
  }

  global.WB.RNG = {
    // 以种子建一个随机源。seed 会被规整成 32 位无符号整数，负数/浮点种子也能稳定复现。
    create(seed) {
      const base = (typeof seed === 'number' && isFinite(seed)) ? seed >>> 0 : 0;
      const next = makeGenerator(base);

      const rng = {
        seed: base,

        // 返回 [0, 1) 浮点。
        next,

        // 返回 [0, n) 整数；n 必须为正整数。
        int(n) {
          return Math.floor(next() * n);
        },

        // 从数组里随机取一项；空数组返回 undefined。
        pick(arr) {
          return arr.length === 0 ? undefined : arr[this.int(arr.length)];
        },

        // 原地洗牌并返回原数组（Fisher–Yates），保证顺序可复现。
        shuffle(arr) {
          for (let i = arr.length - 1; i > 0; i--) {
            const j = this.int(i + 1);
            const tmp = arr[i];
            arr[i] = arr[j];
            arr[j] = tmp;
          }
          return arr;
        },

        // 派生子流：从父种子重新哈希出一条独立序列，而不是从父流当前状态接着取，
        // 这样父流后续调用次数增减，都不会影响子流（反之亦然）。
        derive(salt) {
          return global.WB.RNG.create(mixSeed(base, String(salt)));
        }
      };

      return rng;
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
