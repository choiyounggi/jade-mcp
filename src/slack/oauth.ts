import { execFile } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";

// Slack 로그인(PKCE). client_secret 없이 사용자 토큰만 받는다.

export const USER_SCOPES = ["im:history", "im:read", "chat:write", "reactions:write", "users.profile:read", "users.profile:write"];
const AUTHORIZE_URL = "https://slack.com/oauth/v2/authorize";
const TOKEN_URL = "https://slack.com/api/oauth.v2.access";
const AUTH_TIMEOUT_MS = 5 * 60_000;

export class SlackAuthError extends Error {}

export interface SlackClient {
  clientId: string;
  /** Slack 앱에 등록한 리다이렉트 주소의 포트. 등록한 값과 정확히 같아야 한다. */
  redirectPort: number;
}

export async function loadSlackClient(path: string): Promise<SlackClient> {
  let raw: { client_id?: unknown; redirect_port?: unknown };
  try {
    raw = JSON.parse(await readFile(path, "utf8")) as typeof raw;
  } catch {
    throw new SlackAuthError(`Slack 앱 설정 파일을 읽지 못했습니다: ${path}`);
  }
  const port = raw?.redirect_port;
  if (typeof raw?.client_id !== "string" || !/^[\w.-]+$/.test(raw.client_id)) {
    throw new SlackAuthError(`${path} 에 client_id 가 없습니다`);
  }
  if (typeof port !== "number" || !Number.isInteger(port) || port < 1024 || port > 65535) {
    throw new SlackAuthError(`${path} 의 redirect_port 는 1024~65535 사이 정수여야 합니다`);
  }
  return { clientId: raw.client_id, redirectPort: port };
}

export function redirectUri(client: SlackClient): string {
  return `http://localhost:${client.redirectPort}/callback`;
}

export function buildAuthorizeUrl(client: SlackClient, challenge: string, state: string): string {
  const url = new URL(AUTHORIZE_URL);
  url.search = new URLSearchParams({
    client_id: client.clientId,
    user_scope: USER_SCOPES.join(","),
    redirect_uri: redirectUri(client),
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  }).toString();
  return url.toString();
}

/** 길이가 달라도 예외 없이 상수시간으로 비교한다. */
export function sameSecret(a: string, b: string): boolean {
  const x = createHash("sha256").update(a).digest();
  const y = createHash("sha256").update(b).digest();
  return timingSafeEqual(x, y);
}

export type CallbackResult = { code: string } | { error: string };

/** 콜백 요청 하나를 판정한다. 콜백 경로가 아니면 undefined. */
export function readCallback(requestUrl: string, expectedState: string): CallbackResult | undefined {
  const url = new URL(requestUrl, "http://localhost");
  if (url.pathname !== "/callback") return undefined;
  if (!sameSecret(url.searchParams.get("state") ?? "", expectedState)) return { error: "state 불일치" };
  const code = url.searchParams.get("code");
  if (code) return { code };
  // Slack 이 준 error 값은 그대로 출력하지 않고 형식이 맞을 때만 옮긴다.
  const error = url.searchParams.get("error") ?? "";
  return { error: /^[a-z_]{1,40}$/.test(error) ? error : "code 없음" };
}

function listen(server: Server, port: number, host: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, host, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

/** 브라우저가 돌아올 때까지 루프백에서만 기다렸다가 code 를 돌려준다. */
async function waitForCode(client: SlackClient, state: string, open: () => void): Promise<string> {
  let settle: (result: CallbackResult) => void = () => {};
  const result = new Promise<CallbackResult>((resolve) => {
    settle = resolve;
  });
  const handler = (req: { url?: string }, res: { writeHead(code: number, headers?: Record<string, string>): { end(body?: string): void } }) => {
    const outcome = readCallback(req.url ?? "/", state);
    if (!outcome) {
      res.writeHead(404).end();
      return;
    }
    const ok = "code" in outcome;
    res
      .writeHead(ok ? 200 : 400, { "content-type": "text/plain; charset=utf-8" })
      .end(ok ? "인증 완료 — 이 창을 닫아도 됩니다." : "인증 실패 — 터미널을 확인해 주세요.");
    settle(outcome);
  };
  // 브라우저가 localhost 를 IPv6 로 풀 수 있어 두 루프백 주소에서 모두 받는다. 0.0.0.0 에는 열지 않는다.
  const v4 = createServer(handler);
  const v6 = createServer(handler);
  try {
    await listen(v4, client.redirectPort, "127.0.0.1");
  } catch {
    throw new SlackAuthError(`포트 ${client.redirectPort} 를 열지 못했습니다. 다른 프로그램이 쓰고 있는지 확인해 주세요`);
  }
  // IPv6 루프백이 꺼진 Mac 도 있다 — 실패해도 127.0.0.1 만으로 진행한다.
  await listen(v6, client.redirectPort, "::1").catch(() => {});
  const timer = setTimeout(() => settle({ error: "5분 안에 Slack 로그인이 끝나지 않았습니다" }), AUTH_TIMEOUT_MS);
  try {
    open();
    const outcome = await result;
    if ("error" in outcome) throw new SlackAuthError(`Slack 로그인 실패: ${outcome.error}`);
    return outcome.code;
  } finally {
    clearTimeout(timer);
    v4.close();
    v6.close();
  }
}

export interface SlackGrant {
  accessToken: string;
  userId: string;
  /** 만료되는 토큰일 때만 온다. 한 번 쓰면 새 값으로 바뀐다. */
  refreshToken?: string;
  /** Slack 이 만료 시간을 함께 줬으면 초 단위 */
  expiresInSec?: number;
}

interface TokenBody {
  ok?: boolean;
  error?: string;
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  authed_user?: { id?: string; access_token?: string; refresh_token?: string; expires_in?: number };
}

async function postToken(params: Record<string, string>, fetchImpl: typeof fetch): Promise<{ status: number; body: TokenBody }> {
  const res = await fetchImpl(TOKEN_URL, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
  return { status: res.status, body: (await res.json().catch(() => ({}))) as TokenBody };
}

/** Slack 이 준 error 값은 형식이 맞을 때만 옮긴다 — 응답 조각이 메시지에 섞이지 않게 한다. */
function slackError(body: TokenBody): string | undefined {
  return body.ok === false && typeof body.error === "string" && /^[a-z_]{1,40}$/.test(body.error) ? body.error : undefined;
}

function optional(token: { refresh_token?: string; expires_in?: number }): Pick<SlackGrant, "refreshToken" | "expiresInSec"> {
  return {
    ...(token.refresh_token ? { refreshToken: token.refresh_token } : {}),
    ...(typeof token.expires_in === "number" ? { expiresInSec: token.expires_in } : {}),
  };
}

export async function exchangeCode(client: SlackClient, code: string, verifier: string, fetchImpl: typeof fetch = fetch): Promise<SlackGrant> {
  const { status, body } = await postToken({ client_id: client.clientId, code, code_verifier: verifier, redirect_uri: redirectUri(client) }, fetchImpl);
  const user = body.authed_user;
  if (body.ok !== true || !user?.access_token || !user.id) throw new SlackAuthError(`Slack 토큰 발급 실패 (${slackError(body) ?? `HTTP ${status}`})`);
  return { accessToken: user.access_token, userId: user.id, ...optional(user) };
}

export interface RefreshedToken {
  accessToken: string;
  refreshToken?: string;
  expiresInSec?: number;
}

/**
 * refresh 토큰으로 새 사용자 토큰을 받는다. Slack 이 거절하면(만료·폐기) SlackAuthError — 다시 로그인해야 한다.
 * 네트워크·서버 오류는 일반 Error 로 던져 호출자가 다시 시도하게 한다.
 */
export async function refreshToken(client: SlackClient, refresh: string, fetchImpl: typeof fetch = fetch): Promise<RefreshedToken> {
  const { status, body } = await postToken({ client_id: client.clientId, grant_type: "refresh_token", refresh_token: refresh }, fetchImpl);
  const rejected = slackError(body);
  if (rejected) throw new SlackAuthError(`Slack 토큰 갱신 거절 (${rejected})`);
  // 사용자 토큰 갱신 응답은 최상위에 오지만, authed_user 아래에 오는 형태도 받아들인다.
  const token = body.authed_user?.access_token ? body.authed_user : body;
  if (body.ok !== true || !token.access_token) throw new Error(`Slack 토큰 갱신 실패 (HTTP ${status})`);
  return { accessToken: token.access_token, ...optional(token) };
}

/** 브라우저로 Slack 로그인을 받아 사용자 토큰을 돌려준다. 저장은 호출자가 한다. */
export async function authorize(client: SlackClient, log: (line: string) => void = console.log): Promise<SlackGrant> {
  const verifier = randomBytes(32).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomBytes(16).toString("base64url");
  const url = buildAuthorizeUrl(client, challenge, state);
  const code = await waitForCode(client, state, () => {
    log(`브라우저에서 Slack 로그인을 진행합니다. 창이 안 열리면 아래 주소를 열어 주세요:\n${url}\n`);
    execFile("open", [url], () => {});
  });
  return exchangeCode(client, code, verifier);
}
