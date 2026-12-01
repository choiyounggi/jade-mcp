import { describe, expect, it } from "vitest";
import { classify } from "../src/inbox/runner.js";
import { SlackAuthError } from "../src/slack/oauth.js";
import { freshSession, needsRefresh, REFRESH_MARGIN_MS, toSession } from "../src/slack/session.js";
import { parseSession, type SlackSession } from "../src/slack/token-store.js";

const NOW = 1_800_000_000_000;
const HALF_DAY = 43_200;

describe("toSession", () => {
  it("만료 시간을 절대 시각으로 바꾼다", () => {
    expect(toSession({ accessToken: "a", refreshToken: "r", expiresInSec: HALF_DAY }, NOW)).toEqual({ accessToken: "a", refreshToken: "r", expiresAt: NOW + HALF_DAY * 1000 });
  });

  it("만료되지 않는 토큰은 access 토큰만 남긴다", () => {
    expect(toSession({ accessToken: "a" }, NOW)).toEqual({ accessToken: "a" });
  });
});

describe("needsRefresh", () => {
  const session: SlackSession = { accessToken: "a", refreshToken: "r", expiresAt: NOW };

  it("만료 5분 전부터 갱신한다", () => {
    expect(needsRefresh(session, NOW - REFRESH_MARGIN_MS - 1)).toBe(false);
    expect(needsRefresh(session, NOW - REFRESH_MARGIN_MS)).toBe(true);
    expect(needsRefresh(session, NOW + 1)).toBe(true);
  });

  it("만료 시각이나 refresh 토큰이 없으면 갱신하지 않는다", () => {
    expect(needsRefresh({ accessToken: "a" }, NOW)).toBe(false);
    expect(needsRefresh({ accessToken: "a", expiresAt: NOW }, NOW)).toBe(false);
  });
});

describe("freshSession", () => {
  function deps(now: number, result: () => Promise<{ accessToken: string; refreshToken?: string; expiresInSec?: number }>) {
    const used: string[] = [];
    const saved: SlackSession[] = [];
    return {
      used,
      saved,
      deps: {
        now: () => now,
        refresh: async (r: string) => {
          used.push(r);
          return result();
        },
        save: async (s: SlackSession) => {
          saved.push(s);
        },
      },
    };
  }
  const session: SlackSession = { accessToken: "a1", refreshToken: "r1", expiresAt: NOW };

  it("아직 여유가 있으면 그대로 돌려주고 Slack 을 부르지 않는다", async () => {
    const h = deps(NOW - 60 * 60_000, async () => ({ accessToken: "x" }));
    expect(await freshSession(session, h.deps)).toBe(session);
    expect(h.used).toEqual([]);
    expect(h.saved).toEqual([]);
  });

  it("만료가 가까우면 갱신하고 새 토큰 쌍을 저장한다", async () => {
    const h = deps(NOW, async () => ({ accessToken: "a2", refreshToken: "r2", expiresInSec: HALF_DAY }));
    const next = await freshSession(session, h.deps);
    expect(next).toEqual({ accessToken: "a2", refreshToken: "r2", expiresAt: NOW + HALF_DAY * 1000 });
    expect(h.used).toEqual(["r1"]);
    expect(h.saved).toEqual([next]);
  });

  it("갱신이 실패하면 오류를 그대로 던지고 아무것도 저장하지 않는다", async () => {
    const h = deps(NOW, async () => Promise.reject(new SlackAuthError("Slack 토큰 갱신 거절 (invalid_refresh_token)")));
    await expect(freshSession(session, h.deps)).rejects.toBeInstanceOf(SlackAuthError);
    expect(h.saved).toEqual([]);
  });

  it("갱신이 거절되면 데몬은 멈추고 토큰을 지운다", () => {
    expect(classify(new SlackAuthError("x"))).toEqual({ kind: "stop", code: "refresh_rejected", dropToken: true });
  });
});

describe("parseSession", () => {
  it("저장한 형태를 그대로 읽는다", () => {
    const session = { accessToken: "a", refreshToken: "r", expiresAt: NOW };
    expect(parseSession(JSON.stringify(session))).toEqual(session);
    expect(parseSession(JSON.stringify({ accessToken: "a" }))).toEqual({ accessToken: "a" });
  });

  it("JSON 이 아니거나 access 토큰이 없으면 없는 것으로 본다", () => {
    for (const text of ["", "xoxp-plain-token", "null", "{}", JSON.stringify({ accessToken: "" }), JSON.stringify({ refreshToken: "r" })]) {
      expect(parseSession(text), text).toBeUndefined();
    }
  });

  it("형식이 다른 부가 값은 버린다", () => {
    expect(parseSession(JSON.stringify({ accessToken: "a", refreshToken: 5, expiresAt: "soon" }))).toEqual({ accessToken: "a" });
  });
});
