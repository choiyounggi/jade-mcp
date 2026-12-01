import type { SlackApi } from "../slack/api.js";
import type { Reply } from "./dispatch.js";
import { parse, type Command } from "./parse.js";
import { isProcessed, markProcessed, type InboxState } from "./state.js";
import { verify } from "./verify.js";

export const MAX_AGE_SEC = 600;
export const HISTORY_LIMIT = 20;
export const REACTION = { claimed: "hourglass_flowing_sand", done: "white_check_mark", failed: "x" } as const;

const EXPIRED: Reply = { ok: false, text: "만료된 명령입니다. 10분이 지나 실행하지 않았습니다. 다시 입력해 주세요." };

export interface PollDeps {
  api: SlackApi;
  /** 이번 폴링이 고친다. 끝날 때 save 로 넘긴다. */
  state: InboxState;
  selfUserId: string;
  selfDm: string;
  now(): Date;
  /** 예외를 던지지 않아야 한다 (dispatch 가 답글로 바꾼다). */
  run(cmd: Command): Promise<Reply>;
  save(state: InboxState): Promise<void>;
  /** 채널 ID·ts·사유만 남긴다. 메시지 본문은 넘기지 않는다. */
  log(line: string): void;
}

/**
 * 셀프 DM 을 한 번 읽어 새 명령을 실행한다. Slack 호출이 실패하면 SlackApiError 를 그대로 던진다 —
 * 그때도 그 시점까지의 커서·처리 기록은 저장한다.
 */
export async function pollOnce(deps: PollDeps): Promise<void> {
  const { api, state, selfDm: channel } = deps;
  const cursor = state.cursors[channel];
  if (cursor === undefined) {
    // 처음 실행이면 지금부터 읽는다. 설치 전에 써 둔 메시지를 명령으로 실행하지 않는다.
    state.cursors[channel] = (deps.now().getTime() / 1000).toFixed(6);
    await deps.save(state);
    return;
  }
  const messages = (await api.history(channel, cursor, HISTORY_LIMIT)).sort((a, b) => Number(a.ts) - Number(b.ts));
  try {
    for (const m of messages) {
      // 실행 여부와 무관하게 전진한다 — 실패한 명령을 다음 폴링이 다시 집지 않는다.
      state.cursors[channel] = m.ts;
      if (isProcessed(state, channel, m.ts)) continue;
      const cmd = parse(m.text);
      if (!cmd) continue;
      const verdict = verify(m, { selfUserId: deps.selfUserId, selfDm: channel, now: deps.now(), maxAgeSec: MAX_AGE_SEC });
      if (!verdict.ok && verdict.reason !== "expired") {
        deps.log(`거절 ${channel} ${m.ts} ${verdict.reason}`);
        continue;
      }
      // 리액션은 사용자당 하나라, 같은 계정의 다른 Mac 이나 재시작 전의 이 Mac 이 먼저 달았으면 건너뛴다.
      if ((await api.addReaction(channel, m.ts, REACTION.claimed)) === "already") continue;
      const reply = verdict.ok ? await deps.run(cmd) : EXPIRED;
      deps.log(`${verdict.ok ? cmd.kind : "만료"} ${channel} ${m.ts} ${reply.ok ? "ok" : "fail"}`);
      await api.postMessage(channel, reply.text, m.ts);
      await api.removeReaction(channel, m.ts, REACTION.claimed);
      await api.addReaction(channel, m.ts, reply.ok ? REACTION.done : REACTION.failed);
      markProcessed(state, channel, m.ts);
    }
  } finally {
    await deps.save(state);
  }
}
