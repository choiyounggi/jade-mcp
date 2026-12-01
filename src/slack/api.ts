import type { InboxMessage } from "../inbox/verify.js";

// inbox 데몬이 쓰는 Slack Web API 만 감싼다. 사용자 토큰으로 호출한다.

const BASE = "https://slack.com/api";

/** Slack 이 돌려준 error 코드(예: invalid_auth)나 HTTP 상태를 담는다. 토큰·메시지 본문은 담지 않는다. */
export class SlackApiError extends Error {
  constructor(
    readonly method: string,
    readonly code: string,
    /** HTTP 429 일 때 Retry-After 초 */
    readonly retryAfterSec?: number,
  ) {
    super(`Slack ${method} 실패: ${code}`);
    this.name = "SlackApiError";
  }
}

export interface SlackApi {
  authTest(): Promise<{ userId: string }>;
  /** oldest 보다 뒤의 메시지(oldest 제외). 순서는 보장하지 않는다 — 호출자가 ts 로 정렬한다. */
  history(channel: string, oldest: string, limit: number): Promise<InboxMessage[]>;
  postMessage(channel: string, text: string, threadTs?: string): Promise<{ channel: string; ts: string }>;
  /** 이미 같은 리액션을 달았으면 "already" — 다른 기기가 먼저 선점했다는 신호로 쓴다. */
  addReaction(channel: string, ts: string, name: string): Promise<"added" | "already">;
  /** 리액션이 없어도 실패로 보지 않는다. */
  removeReaction(channel: string, ts: string, name: string): Promise<void>;
  /** 본인 프로필의 표시 이름과 실명. 표시 이름을 비워 뒀으면 빈 문자열 */
  getNames(): Promise<{ displayName: string; realName: string }>;
  setDisplayName(name: string): Promise<void>;
}

type Body = Record<string, unknown>;

function str(value: unknown): string | undefined {
  return typeof value === "string" && value ? value : undefined;
}

function toMessage(channel: string, raw: Body): InboxMessage | undefined {
  const ts = str(raw.ts);
  if (!ts) return undefined;
  const threadTs = str(raw.thread_ts);
  const user = str(raw.user);
  const botId = str(raw.bot_id);
  const subtype = str(raw.subtype);
  const reactions = (Array.isArray(raw.reactions) ? (raw.reactions as Body[]) : []).flatMap((r) => {
    const name = str(r.name);
    return name ? [{ name, users: Array.isArray(r.users) ? r.users.filter((u): u is string => typeof u === "string") : [] }] : [];
  });
  return {
    channel,
    ts,
    text: str(raw.text) ?? "",
    ...(threadTs ? { threadTs } : {}),
    ...(user ? { user } : {}),
    ...(botId ? { botId } : {}),
    ...(subtype ? { subtype } : {}),
    ...(reactions.length > 0 ? { reactions } : {}),
  };
}

export function createSlackApi(token: string, fetchImpl: typeof fetch = fetch): SlackApi {
  async function call(method: string, params: Record<string, string>, tolerate: string[] = []): Promise<Body> {
    const res = await fetchImpl(`${BASE}/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams(params),
    });
    if (res.status === 429) {
      const retryAfter = Number(res.headers.get("retry-after"));
      throw new SlackApiError(method, "ratelimited", Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter : undefined);
    }
    if (!res.ok) throw new SlackApiError(method, `http_${res.status}`);
    const body = (await res.json().catch(() => ({}))) as Body;
    if (body.ok !== true) {
      const code = str(body.error) ?? "unknown_error";
      if (!tolerate.includes(code)) throw new SlackApiError(method, code);
    }
    return body;
  }

  return {
    async authTest() {
      const userId = str((await call("auth.test", {})).user_id);
      if (!userId) throw new SlackApiError("auth.test", "missing_user_id");
      return { userId };
    },
    async history(channel, oldest, limit) {
      const body = await call("conversations.history", { channel, oldest, inclusive: "false", limit: String(limit) });
      const messages = Array.isArray(body.messages) ? (body.messages as Body[]) : [];
      return messages.flatMap((raw) => toMessage(channel, raw) ?? []);
    },
    async postMessage(channel, text, threadTs) {
      const body = await call("chat.postMessage", { channel, text, ...(threadTs ? { thread_ts: threadTs } : {}) });
      const ts = str(body.ts);
      if (!ts) throw new SlackApiError("chat.postMessage", "missing_ts");
      return { channel: str(body.channel) ?? channel, ts };
    },
    async addReaction(channel, ts, name) {
      const body = await call("reactions.add", { channel, timestamp: ts, name }, ["already_reacted"]);
      return body.ok === true ? "added" : "already";
    },
    async removeReaction(channel, ts, name) {
      await call("reactions.remove", { channel, timestamp: ts, name }, ["no_reaction"]);
    },
    async getNames() {
      const profile = ((await call("users.profile.get", {})).profile ?? {}) as Body;
      return { displayName: str(profile.display_name) ?? "", realName: str(profile.real_name) ?? "" };
    },
    async setDisplayName(name) {
      await call("users.profile.set", { profile: JSON.stringify({ display_name: name }) });
    },
  };
}
