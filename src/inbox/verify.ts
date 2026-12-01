/** conversations.history 가 돌려준 메시지에서 검증·실행에 쓰는 필드만 옮긴 것. */
export interface InboxMessage {
  channel: string;
  ts: string;
  threadTs?: string;
  user?: string;
  botId?: string;
  subtype?: string;
  text: string;
  /** 메시지에 달린 리액션과 단 사람들. history 가 줄 때만 있다. */
  reactions?: { name: string; users: string[] }[];
}

export interface VerifyContext {
  selfUserId: string;
  selfDm: string;
  now: Date;
  maxAgeSec: number;
}

/** expired 만 발신자 검증을 통과한 뒤의 사유다 — 호출자가 「만료」 답글을 달아도 되는 유일한 실패다. */
export type RejectReason = "channel" | "bot" | "sender" | "subtype" | "thread" | "timestamp" | "expired";

export type Verdict = { ok: true } | { ok: false; reason: RejectReason };

const reject = (reason: RejectReason): Verdict => ({ ok: false, reason });

/** 본인이 셀프 DM 에 직접 쓴 새 메시지인지, 아직 실행해도 될 만큼 최근인지 본다. */
export function verify(m: InboxMessage, ctx: VerifyContext): Verdict {
  if (m.channel !== ctx.selfDm) return reject("channel");
  if (m.botId) return reject("bot");
  if (m.user !== ctx.selfUserId) return reject("sender");
  if (m.subtype) return reject("subtype");
  if (m.threadTs && m.threadTs !== m.ts) return reject("thread");
  const sentAt = Number(m.ts);
  if (!Number.isFinite(sentAt) || sentAt <= 0) return reject("timestamp");
  if (ctx.now.getTime() / 1000 - sentAt > ctx.maxAgeSec) return reject("expired");
  return { ok: true };
}
