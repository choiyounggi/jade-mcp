import { describe, expect, it } from "vitest";
import { parse } from "../src/inbox/parse.js";
import { verify, type InboxMessage, type VerifyContext } from "../src/inbox/verify.js";

describe("parse", () => {
  it("전체가 일치하는 명령만 읽는다", () => {
    expect(parse("오늘")).toEqual({ kind: "today" });
    expect(parse("  오늘\n")).toEqual({ kind: "today" });
    expect(parse("출근")).toEqual({ kind: "clock_in" });
    expect(parse(" 퇴근 ")).toEqual({ kind: "clock_out" });
  });

  it("부분 일치·변형·빈 입력은 명령이 아니다", () => {
    for (const text of ["오늘 회의 있음", "오늘?", "오 늘", "today", "", "   ", "퇴근하고 싶다", "출근!", "출근 퇴근", "출근\n퇴근", "칼퇴근"]) {
      expect(parse(text), text).toBeNull();
    }
  });

  it("객체 기본 속성 이름을 명령으로 읽지 않는다", () => {
    expect(parse("constructor")).toBeNull();
    expect(parse("__proto__")).toBeNull();
  });
});

const SENT_AT = 1_800_000_000;

function message(over: Partial<InboxMessage> = {}): InboxMessage {
  return { channel: "D1", ts: `${SENT_AT}.000100`, user: "U1", text: "오늘", ...over };
}

function ctx(ageSec = 10): VerifyContext {
  return { selfUserId: "U1", selfDm: "D1", now: new Date((SENT_AT + ageSec) * 1000), maxAgeSec: 600 };
}

describe("verify", () => {
  it("본인이 셀프 DM 에 쓴 새 메시지는 통과한다", () => {
    expect(verify(message(), ctx())).toEqual({ ok: true });
  });

  it("다른 채널·다른 사람·봇이 쓴 메시지는 거절한다", () => {
    expect(verify(message({ channel: "D2" }), ctx())).toEqual({ ok: false, reason: "channel" });
    expect(verify(message({ user: "U2" }), ctx())).toEqual({ ok: false, reason: "sender" });
    expect(verify(message({ user: undefined }), ctx())).toEqual({ ok: false, reason: "sender" });
    expect(verify(message({ botId: "B1" }), ctx())).toEqual({ ok: false, reason: "bot" });
  });

  it("수정·파일 같은 subtype 메시지와 스레드 답글은 거절한다", () => {
    expect(verify(message({ subtype: "file_share" }), ctx())).toEqual({ ok: false, reason: "subtype" });
    expect(verify(message({ threadTs: "1799999999.000100" }), ctx())).toEqual({ ok: false, reason: "thread" });
  });

  it("스레드의 첫 메시지(thread_ts 가 자기 ts)는 통과한다", () => {
    expect(verify(message({ threadTs: `${SENT_AT}.000100` }), ctx())).toEqual({ ok: true });
  });

  it("600초까지는 통과하고 그보다 오래되면 만료다", () => {
    expect(verify(message(), ctx(599))).toEqual({ ok: true });
    expect(verify(message(), ctx(601))).toEqual({ ok: false, reason: "expired" });
  });

  it("발신자가 틀리면 오래된 메시지여도 만료가 아니라 발신자 사유로 거절한다", () => {
    expect(verify(message({ user: "U2" }), ctx(9999))).toEqual({ ok: false, reason: "sender" });
  });

  it("ts 가 숫자가 아니면 거절한다", () => {
    expect(verify(message({ ts: "abc" }), ctx())).toEqual({ ok: false, reason: "timestamp" });
    expect(verify(message({ ts: "" }), ctx())).toEqual({ ok: false, reason: "timestamp" });
  });
});
