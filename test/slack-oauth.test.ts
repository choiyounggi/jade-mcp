import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { buildAuthorizeUrl, exchangeCode, refreshToken, loadSlackClient, readCallback, redirectUri, sameSecret, SlackAuthError, USER_SCOPES } from "../src/slack/oauth.js";

const client = { clientId: "123.456", redirectPort: 53682 };

describe("buildAuthorizeUrl", () => {
  it("사용자 scope 만 요청하고 PKCE 값과 등록한 리다이렉트 주소를 싣는다", () => {
    const url = new URL(buildAuthorizeUrl(client, "CHALLENGE", "STATE"));
    expect(`${url.origin}${url.pathname}`).toBe("https://slack.com/oauth/v2/authorize");
    expect(Object.fromEntries(url.searchParams)).toEqual({
      client_id: "123.456",
      user_scope: "im:history,im:read,chat:write,reactions:write,users.profile:read,users.profile:write",
      redirect_uri: "http://localhost:53682/callback",
      code_challenge: "CHALLENGE",
      code_challenge_method: "S256",
      state: "STATE",
    });
    expect(url.searchParams.has("scope")).toBe(false);
    expect(USER_SCOPES).toHaveLength(6);
  });
});

describe("readCallback", () => {
  it("state 가 맞고 code 가 있으면 code 를 돌려준다", () => {
    expect(readCallback("/callback?code=abc&state=S1", "S1")).toEqual({ code: "abc" });
  });

  it("state 가 다르거나 없으면 code 가 있어도 거절한다", () => {
    expect(readCallback("/callback?code=abc&state=S2", "S1")).toEqual({ error: "state 불일치" });
    expect(readCallback("/callback?code=abc", "S1")).toEqual({ error: "state 불일치" });
  });

  it("사용자가 거부하면 Slack 오류 코드를, 형식이 이상하면 일반 문구를 돌려준다", () => {
    expect(readCallback("/callback?error=access_denied&state=S1", "S1")).toEqual({ error: "access_denied" });
    expect(readCallback("/callback?error=%3Cscript%3E&state=S1", "S1")).toEqual({ error: "code 없음" });
    expect(readCallback("/callback?state=S1", "S1")).toEqual({ error: "code 없음" });
  });

  it("콜백 경로가 아니면 판정하지 않는다", () => {
    expect(readCallback("/favicon.ico", "S1")).toBeUndefined();
    expect(readCallback("/", "S1")).toBeUndefined();
  });
});

describe("sameSecret", () => {
  it("같은 값만 참이고 길이가 달라도 예외가 없다", () => {
    expect(sameSecret("abc", "abc")).toBe(true);
    expect(sameSecret("abc", "abd")).toBe(false);
    expect(sameSecret("abc", "")).toBe(false);
    expect(sameSecret("", "")).toBe(true);
  });
});

describe("loadSlackClient", () => {
  const cache = join(import.meta.dirname, "..", "node_modules", ".cache");
  let dir = "";
  const write = async (name: string, body: string) => {
    if (!dir) {
      await mkdir(cache, { recursive: true });
      dir = await mkdtemp(join(cache, "jade-slack-"));
    }
    const path = join(dir, name);
    await writeFile(path, body);
    return path;
  };
  afterAll(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it("client_id 와 포트를 읽는다", async () => {
    const path = await write("ok.json", JSON.stringify({ client_id: "123.456", redirect_port: 53682 }));
    expect(await loadSlackClient(path)).toEqual(client);
    expect(redirectUri(client)).toBe("http://localhost:53682/callback");
  });

  it("파일이 없거나 값이 잘못됐으면 SlackAuthError 다", async () => {
    await expect(loadSlackClient(join(cache, "none.json"))).rejects.toBeInstanceOf(SlackAuthError);
    await expect(loadSlackClient(await write("null.json", "null"))).rejects.toThrow("client_id");
    await expect(loadSlackClient(await write("noid.json", JSON.stringify({ redirect_port: 53682 })))).rejects.toThrow("client_id");
    await expect(loadSlackClient(await write("badid.json", JSON.stringify({ client_id: "a b&c", redirect_port: 53682 })))).rejects.toThrow("client_id");
    for (const port of [0, 80, 65536, 1.5, "53682"]) {
      await expect(loadSlackClient(await write("port.json", JSON.stringify({ client_id: "1.2", redirect_port: port })))).rejects.toThrow("redirect_port");
    }
  });
});

describe("exchangeCode", () => {
  function fake(status: number, body: unknown) {
    const sent: Record<string, string>[] = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push(Object.fromEntries(new URLSearchParams(String(init?.body))));
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
    }) as typeof fetch;
    return { fetchImpl, sent };
  }

  it("client_secret 없이 verifier 로 교환하고 사용자 토큰을 꺼낸다", async () => {
    const { fetchImpl, sent } = fake(200, { ok: true, authed_user: { id: "U1", access_token: "xoxp-1" } });
    expect(await exchangeCode(client, "CODE", "VERIFIER", fetchImpl)).toEqual({ accessToken: "xoxp-1", userId: "U1" });
    expect(sent).toEqual([{ client_id: "123.456", code: "CODE", code_verifier: "VERIFIER", redirect_uri: "http://localhost:53682/callback" }]);
  });

  it("만료 시간·refresh 토큰이 오면 함께 돌려준다", async () => {
    const { fetchImpl } = fake(200, { ok: true, authed_user: { id: "U1", access_token: "xoxe.xoxp-1", refresh_token: "xoxe-1-r", expires_in: 43200 } });
    expect(await exchangeCode(client, "CODE", "VERIFIER", fetchImpl)).toEqual({ accessToken: "xoxe.xoxp-1", userId: "U1", refreshToken: "xoxe-1-r", expiresInSec: 43200 });
  });

  it("Slack 오류·사용자 토큰 누락·깨진 응답은 실패이고 응답 본문을 메시지에 옮기지 않는다", async () => {
    await expect(exchangeCode(client, "C", "V", fake(200, { ok: false, error: "invalid_code_verifier" }).fetchImpl)).rejects.toThrow("invalid_code_verifier");
    await expect(exchangeCode(client, "C", "V", fake(200, { ok: true, access_token: "xoxb-bot-only" }).fetchImpl)).rejects.toThrow("HTTP 200");
    await expect(exchangeCode(client, "C", "V", fake(200, { ok: false, error: "<b>secret leak</b>" }).fetchImpl)).rejects.toThrow("HTTP 200");
    await expect(exchangeCode(client, "C", "V", fake(502, "<html>").fetchImpl)).rejects.toThrow("HTTP 502");
  });
});

describe("refreshToken", () => {
  function fake(status: number, body: unknown) {
    const sent: Record<string, string>[] = [];
    const fetchImpl = (async (_url: string | URL | Request, init?: RequestInit) => {
      sent.push(Object.fromEntries(new URLSearchParams(String(init?.body))));
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
    }) as typeof fetch;
    return { fetchImpl, sent };
  }

  it("client_secret·PKCE 값 없이 refresh 토큰만 보내고 새 토큰 쌍을 받는다", async () => {
    const { fetchImpl, sent } = fake(200, { ok: true, access_token: "xoxe.xoxp-2", refresh_token: "xoxe-1-r2", expires_in: 43200, token_type: "user" });
    expect(await refreshToken(client, "xoxe-1-r1", fetchImpl)).toEqual({ accessToken: "xoxe.xoxp-2", refreshToken: "xoxe-1-r2", expiresInSec: 43200 });
    expect(sent).toEqual([{ client_id: "123.456", grant_type: "refresh_token", refresh_token: "xoxe-1-r1" }]);
  });

  it("authed_user 아래에 온 응답도 읽는다", async () => {
    const { fetchImpl } = fake(200, { ok: true, authed_user: { id: "U1", access_token: "xoxe.xoxp-3", refresh_token: "r3", expires_in: 100 } });
    expect(await refreshToken(client, "r", fetchImpl)).toEqual({ accessToken: "xoxe.xoxp-3", refreshToken: "r3", expiresInSec: 100 });
  });

  it("Slack 이 거절하면 SlackAuthError, 서버·형식 오류는 다시 시도할 수 있는 일반 오류다", async () => {
    const rejected = await refreshToken(client, "r", fake(200, { ok: false, error: "invalid_refresh_token" }).fetchImpl).catch((e: unknown) => e);
    expect(rejected).toBeInstanceOf(SlackAuthError);
    expect((rejected as Error).message).toContain("invalid_refresh_token");

    for (const f of [fake(503, "<html>"), fake(200, { ok: true })]) {
      const error = await refreshToken(client, "r", f.fetchImpl).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(Error);
      expect(error).not.toBeInstanceOf(SlackAuthError);
    }
  });

  it("오류 메시지에 refresh 토큰을 싣지 않는다", async () => {
    const error = await refreshToken(client, "xoxe-1-secret", fake(200, { ok: false, error: "invalid_refresh_token" }).fetchImpl).catch((e: unknown) => e);
    expect(String((error as Error).message)).not.toContain("xoxe-1-secret");
  });
});
