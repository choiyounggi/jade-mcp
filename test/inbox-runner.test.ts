import { describe, expect, it } from "vitest";
import { classify, MAX_DELAY_MS, nextDelayMs, POLL_INTERVAL_MS, runLoop } from "../src/inbox/runner.js";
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

describe("runLoop", () => {
  function harness(results: (Error | undefined)[]) {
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
      },
    };
  }

  it("실패하면 간격을 늘리고 성공하면 기본 간격으로 돌아온다", async () => {
    const h = harness([undefined, new TypeError("fetch failed"), new SlackApiError("conversations.history", "ratelimited", 200), undefined]);
    expect(await runLoop(h.deps)).toBeUndefined();
    expect(h.waits).toEqual([30_000, 60_000, 200_000, 30_000]);
    expect(h.logs).toEqual(["폴링 실패 TypeError", "폴링 실패 ratelimited"]);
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
