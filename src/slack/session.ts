import type { RefreshedToken } from "./oauth.js";
import type { SlackSession } from "./token-store.js";

/** 만료 이만큼 전부터 갱신한다 — 폴링 한 번이 끝나기 전에 토큰이 죽지 않게 한다. */
export const REFRESH_MARGIN_MS = 5 * 60_000;

export function toSession(token: RefreshedToken, now: number): SlackSession {
  return {
    accessToken: token.accessToken,
    ...(token.refreshToken ? { refreshToken: token.refreshToken } : {}),
    ...(token.expiresInSec !== undefined ? { expiresAt: now + token.expiresInSec * 1000 } : {}),
  };
}

export function needsRefresh(session: SlackSession, now: number): boolean {
  return session.expiresAt !== undefined && session.refreshToken !== undefined && now >= session.expiresAt - REFRESH_MARGIN_MS;
}

export interface FreshDeps {
  now(): number;
  refresh(refreshToken: string): Promise<RefreshedToken>;
  /** 새 토큰 쌍을 받자마자 저장한다. 이전 refresh 토큰은 이미 쓸 수 없다. */
  save(session: SlackSession): Promise<void>;
}

/** 만료가 가까우면 갱신해 저장하고, 쓸 세션을 돌려준다. */
export async function freshSession(session: SlackSession, deps: FreshDeps): Promise<SlackSession> {
  if (!needsRefresh(session, deps.now()) || !session.refreshToken) return session;
  const next = toSession(await deps.refresh(session.refreshToken), deps.now());
  await deps.save(next);
  return next;
}
