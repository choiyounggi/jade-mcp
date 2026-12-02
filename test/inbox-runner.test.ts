import { describe, expect, it } from "vitest";
import { classify, FAST_POLL_INTERVAL_MS, MAX_DELAY_MS, nextDelayMs, POLL_INTERVAL_MS, pollIntervalMs, runLoop } from "../src/inbox/runner.js";
import { SlackApiError } from "../src/slack/api.js";

describe("classify", () => {
  it("다시 로그인해야 풀리는 오류는 멈추고, 죽은 토큰만 지운다", () => {
    expect(classify(new SlackApiError("m", "token_revoked"))).toEqual({ kind: "stop", code: "token_revoked", dropToken: true });
    expect(classify(new SlackApiError("m", "invalid_auth"))).toEqual({ kind: "stop", code: "invalid_auth", dropToken: true });
    expect(classify(new SlackApiError("m", "missing_scope"))).toEqual({ kind: "stop", code: "missing_scope", dropToken: false });
    expect(classify(new SlackApiError("m", "token_expired"))).toEqual({ kind: "stop", code: "token_expired", dropToken: false });
  });

  it("한도 초과·서버 오류·네트워크 오류는 다시 시도한다", () => {
    expect(classify(new SlackApiError("m", "ratelimited", 40))).toEqual({ kind: "retry", retryAfterSec: 40 });
    expect(classify(new SlackApiError("m", "http_503"))).toEqual({ kind: "retry" });
    expect(classify(new TypeError("fetch failed"))).toEqual({ kind: "retry" });
    expect(classify("이상한 값")).toEqual({ kind: "retry" });
  });
});

describe("nextDelayMs", () => {
  it("성공하면 기본 간격, 실패가 이어지면 2배씩 늘고 5분에서 멈춘다", () => {
    expect(nextDelayMs(0)).toBe(POLL_INTERVAL_MS);
    expect(nextDelayMs(1)).toBe(60_000);
    expect(nextDelayMs(2)).toBe(120_000);
    expect(nextDelayMs(4)).toBe(MAX_DELAY_MS);
    expect(nextDelayMs(1000)).toBe(MAX_DELAY_MS);
  });

  it("Retry-After 보다 짧게 잡지 않는다", () => {
    expect(nextDelayMs(1, 90)).toBe(90_000);
    expect(nextDelayMs(1, 5)).toBe(60_000);
    expect(nextDelayMs(4, 600)).toBe(600_000);
  });
});

describe("pollIntervalMs", () => {
  const kst = (hm: string) => new Date(`2026-12-02T${hm}:00+09:00`);

  it("출근 시간대 08:50~10:10 과 퇴근 시간대 18:00~19:10 에는 3초다", () => {
    for (const hm of ["08:50", "09:30", "10:09", "18:00", "18:45", "19:09"]) expect(pollIntervalMs(kst(hm)), hm).toBe(FAST_POLL_INTERVAL_MS);
  });

  it("그 밖의 시간과 구간이 끝나는 분부터는 30초다", () => {
    for (const hm of ["00:00", "08:49", "10:10", "12:30", "17:59", "19:10", "23:59"]) expect(pollIntervalMs(kst(hm)), hm).toBe(POLL_INTERVAL_MS);
  });

  it("Mac 의 시간대가 아니라 한국 시각으로 판단한다", () => {
    expect(pollIntervalMs(new Date("2026-12-02T00:00:00Z"))).toBe(FAST_POLL_INTERVAL_MS); // 09:00 KST
    expect(pollIntervalMs(new Date("2026-12-02T09:00:00Z"))).toBe(FAST_POLL_INTERVAL_MS); // 18:00 KST
    expect(pollIntervalMs(new Date("2026-12-02T03:00:00Z"))).toBe(POLL_INTERVAL_MS); // 12:00 KST
  });
});

describe("runLoop", () => {
  function harness(results: (Error | undefined)[], now = new Date("2026-12-02T12:00:00+09:00")) {
    const waits: number[] = [];
    const logs: string[] = [];
    let i = 0;
    return {
      waits,
      logs,
      deps: {
        poll: async () => {
          const r = results[i++];
          if (r) throw r;
        },
        log: (line: string) => logs.push(line),
        wait: async (ms: number) => {
          waits.push(ms);
        },
        keepGoing: () => i < results.length,
        now: () => now,
      },
    };
  }

  it("실패하면 간격을 늘리고 성공하면 기본 간격으로 돌아온다", async () => {
    const h = harness([undefined, new TypeError("fetch failed"), new SlackApiError("conversations.history", "ratelimited", 200), undefined]);
    expect(await runLoop(h.deps)).toBeUndefined();
    expect(h.waits).toEqual([30_000, 60_000, 200_000, 30_000]);
    expect(h.logs).toEqual(["폴링 실패 TypeError", "폴링 실패 ratelimited"]);
  });

  it("출퇴근 시간대에는 3초 간격으로 확인하되, 실패 뒤 백오프는 시간대와 무관하게 길다", async () => {
    const h = harness([undefined, undefined, new TypeError("fetch failed"), undefined], new Date("2026-12-02T09:00:00+09:00"));
    await runLoop(h.deps);
    expect(h.waits).toEqual([3_000, 3_000, 60_000, 3_000]);
  });

  it("토큰이 취소되면 기다리지 않고 멈춘다", async () => {
    const h = harness([undefined, new SlackApiError("conversations.history", "token_revoked"), undefined]);
    expect(await runLoop(h.deps)).toEqual({ kind: "stop", code: "token_revoked", dropToken: true });
    expect(h.waits).toEqual([30_000]);
  });

  it("오류 원문은 로그에 남기지 않는다", async () => {
    const h = harness([new Error("xoxp-secret https://jade.example")]);
    await runLoop(h.deps);
    expect(h.logs.join("\n")).not.toContain("xoxp-");
    expect(h.logs).toEqual(["폴링 실패 Error"]);
  });
});
