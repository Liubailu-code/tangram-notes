// ULID / HLC / 内容哈希 —— 所有"身份"相关的纯函数集中在这里
import { createHash, randomBytes } from "node:crypto";

// ---------- ULID：26 位 Crockford base32，字典序即时间序 ----------
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function ulid(now = Date.now()) {
  let time = "";
  let t = now;
  for (let i = 0; i < 10; i++) {
    time = CROCKFORD[t % 32] + time;
    t = Math.floor(t / 32);
  }
  const rand = randomBytes(10);
  let out = "";
  // 80 bit -> 16 chars
  let bits = 0n;
  for (const b of rand) bits = (bits << 8n) | BigInt(b);
  for (let i = 0; i < 16; i++) {
    out = CROCKFORD[Number(bits & 31n)] + out;
    bits >>= 5n;
  }
  return time + out;
}

/** 从 ULID 里读出毫秒时间戳（调试用，也让"字典序即时间序"可验证） */
export function ulidTime(id) {
  let t = 0;
  for (const ch of id.slice(0, 10)) t = t * 32 + CROCKFORD.indexOf(ch);
  return t;
}

// ---------- HLC：定宽十六进制，字符串比较 == 时间比较 ----------
export function createClock(deviceId, nowFn = Date.now) {
  let lastPhysical = 0;
  let counter = 0;

  function tick() {
    const now = nowFn();
    if (now > lastPhysical) {
      lastPhysical = now;
      counter = 0;
    } else {
      counter += 1;
      // counter 溢出时把物理时间推进一步，保证单调
      if (counter > 0xffff) {
        lastPhysical += 1;
        counter = 0;
      }
    }
    return format(lastPhysical, counter, deviceId);
  }

  /** 收到远端 HLC 时调用（v2 同步用；demo 里只被测试覆盖） */
  function observe(remote) {
    const [physHex, cntHex] = remote.split(":");
    const rp = parseInt(physHex, 16);
    const rc = parseInt(cntHex, 16);
    const now = nowFn();
    const phys = Math.max(now, lastPhysical, rp);
    if (phys === lastPhysical && phys === rp) counter = Math.max(counter, rc) + 1;
    else if (phys === lastPhysical) counter += 1;
    else if (phys === rp) counter = rc + 1;
    else counter = 0;
    lastPhysical = phys;
    return format(lastPhysical, counter, deviceId);
  }

  return { tick, observe, now: () => lastPhysical };
}

function format(physical, counter, deviceId) {
  return (
    physical.toString(16).padStart(16, "0") +
    ":" +
    (counter & 0xffff).toString(16).padStart(4, "0") +
    ":" +
    deviceId
  );
}

/**
 * LWW 比较：先比 HLC，再比 device_id 打破完全平局。
 * 返回 true 表示 a 应该胜出。这是 v2 同步的裁决函数，demo 里已被单测覆盖。
 */
export function lwwWins(a, b) {
  if (a.hlc !== b.hlc) return a.hlc > b.hlc;
  return (a.device_id || "") >= (b.device_id || "");
}

// ---------- 内容哈希 ----------
/**
 * 设计里是 blake3；Node 标准库没有，demo 用 sha256 以免引入原生依赖。
 * 接口刻意叫 contentHash，换算法只改这里 + assets.hash_algo 列。
 */
export function contentHash(buf, algo = "sha256") {
  return createHash(algo).update(buf).digest("hex");
}
