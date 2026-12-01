import { describe, expect, it } from "vitest";
import { createSlackApi, SlackApiError } from "../src/slack/api.js";

const TOKEN = "xoxp-test-token";

interface Sent {
  url: string;
  auth: string | null;
  params: Record<string, string>;
}

function fakeFetch(respond: (sent: Sent) => Response): { fetchImpl: typeof fetch; sent: Sent[] } {
  const sent: Sent[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const record: Sent = {
      url: String(input),
      auth: headers.get("authorization"),
      params: Object.fromEntries(new URLSearchParams(String(init?.body))),
    };
    sent.push(record);
    return respond(record);
  }) as typeof fetch;
  return { fetchImpl, sent };
}

const json = (body: unknown, init?: ResponseInit) => new Response(JSON.stringify(body), init);

describe("createSlackApi", () => {
  it("토큰은 Authorization 헤더로만 보내고 본문에는 넣지 않는다", async () => {
    const { fetchImpl, sent } = fakeFetch(() => json({ ok: true, user_id: "U1" }));
    expect(await createSlackApi(TOKEN, fetchImpl).authTest()).toEqual({ userId: "U1" });
    expect(sent[0]).toEqual({ url: "https://slack.com/api/auth.test", auth: `Bearer ${TOKEN}`, params: {} });
  });

  it("history 는 oldest 이후만 요청하고 필요한 필드만 옮긴다", async () => {
    const { fetchImpl, sent } = fakeFetch(() =>
      json({
        ok: true,
        messages: [
          { type: "message", user: "U1", text: "오늘", ts: "2.0", client_msg_id: "x" },
          { type: "message", bot_id: "B1", subtype: "bot_message", text: "hi", ts: "1.0", thread_ts: "0.5" },
          { type: "message", text: "ts 없음" },
        ],
      }),
    );
    const messages = await createSlackApi(TOKEN, fetchImpl).history("D1", "0.9", 20);
    expect(sent[0]?.params).toEqual({ channel: "D1", oldest: "0.9", inclusive: "false", limit: "20" });
    expect(messages).toEqual([
      { channel: "D1", ts: "2.0", text: "오늘", user: "U1" },
      { channel: "D1", ts: "1.0", text: "hi", threadTs: "0.5", botId: "B1", subtype: "bot_message" },
    ]);
  });

  it("리액션은 이름과 단 사람만 옮긴다", async () => {
    const { fetchImpl } = fakeFetch(() =>
      json({ ok: true, messages: [{ user: "U1", text: "퇴근", ts: "2.0", reactions: [{ name: "x", users: ["U1", 5], count: 2 }, { users: ["U1"] }] }] }),
    );
    expect(await createSlackApi(TOKEN, fetchImpl).history("D1", "0", 20)).toEqual([
      { channel: "D1", ts: "2.0", text: "퇴근", user: "U1", reactions: [{ name: "x", users: ["U1"] }] },
    ]);
  });

  it("messages 가 없는 응답은 빈 목록이다", async () => {
    const { fetchImpl } = fakeFetch(() => json({ ok: true }));
    expect(await createSlackApi(TOKEN, fetchImpl).history("D1", "0", 20)).toEqual([]);
  });

  it("postMessage 는 스레드에 답하고 ts 를 돌려준다", async () => {
    const { fetchImpl, sent } = fakeFetch(() => json({ ok: true, channel: "D1", ts: "3.0" }));
    expect(await createSlackApi(TOKEN, fetchImpl).postMessage("D1", "결과", "2.0")).toEqual({ channel: "D1", ts: "3.0" });
    expect(sent[0]?.params).toEqual({ channel: "D1", text: "결과", thread_ts: "2.0" });
  });

  it("이미 단 리액션은 already, 없는 리액션 제거는 오류가 아니다", async () => {
    const add = fakeFetch(() => json({ ok: false, error: "already_reacted" }));
    expect(await createSlackApi(TOKEN, add.fetchImpl).addReaction("D1", "2.0", "x")).toBe("already");
    expect(add.sent[0]?.params).toEqual({ channel: "D1", timestamp: "2.0", name: "x" });

    const added = fakeFetch(() => json({ ok: true }));
    expect(await createSlackApi(TOKEN, added.fetchImpl).addReaction("D1", "2.0", "x")).toBe("added");

    const remove = fakeFetch(() => json({ ok: false, error: "no_reaction" }));
    await expect(createSlackApi(TOKEN, remove.fetchImpl).removeReaction("D1", "2.0", "x")).resolves.toBeUndefined();
  });

  it("표시 이름과 실명을 읽고, 표시 이름만 고친다", async () => {
    const get = fakeFetch(() => json({ ok: true, profile: { display_name: "민정", real_name: "김민정", status_text: "x" } }));
    expect(await createSlackApi(TOKEN, get.fetchImpl).getNames()).toEqual({ displayName: "민정", realName: "김민정" });
    const blank = fakeFetch(() => json({ ok: true, profile: { real_name: "김민정" } }));
    expect(await createSlackApi(TOKEN, blank.fetchImpl).getNames()).toEqual({ displayName: "", realName: "김민정" });

    const set = fakeFetch(() => json({ ok: true }));
    await createSlackApi(TOKEN, set.fetchImpl).setDisplayName("[재택] 김민정");
    expect(set.sent[0]?.url).toBe("https://slack.com/api/users.profile.set");
    expect(JSON.parse(set.sent[0]?.params.profile ?? "")).toEqual({ display_name: "[재택] 김민정" });
  });

  it("Slack 오류 코드를 SlackApiError 로 던지고 메시지에 토큰을 싣지 않는다", async () => {
    const { fetchImpl } = fakeFetch(() => json({ ok: false, error: "invalid_auth" }));
    const error = await createSlackApi(TOKEN, fetchImpl).history("D1", "0", 20).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(SlackApiError);
    expect(error).toMatchObject({ method: "conversations.history", code: "invalid_auth" });
    expect(String((error as Error).message)).not.toContain(TOKEN);
  });

  it("429 는 Retry-After 초를 담아 던진다", async () => {
    const { fetchImpl } = fakeFetch(() => new Response("", { status: 429, headers: { "retry-after": "30" } }));
    await expect(createSlackApi(TOKEN, fetchImpl).history("D1", "0", 20)).rejects.toMatchObject({ code: "ratelimited", retryAfterSec: 30 });
  });

  it("5xx·JSON 이 아닌 응답·필수 값 누락도 오류다", async () => {
    const down = fakeFetch(() => new Response("oops", { status: 503 }));
    await expect(createSlackApi(TOKEN, down.fetchImpl).authTest()).rejects.toMatchObject({ code: "http_503" });

    const html = fakeFetch(() => new Response("<html>", { status: 200 }));
    await expect(createSlackApi(TOKEN, html.fetchImpl).authTest()).rejects.toMatchObject({ code: "unknown_error" });

    const noTs = fakeFetch(() => json({ ok: true, channel: "D1" }));
    await expect(createSlackApi(TOKEN, noTs.fetchImpl).postMessage("D1", "x")).rejects.toMatchObject({ code: "missing_ts" });
  });
});
