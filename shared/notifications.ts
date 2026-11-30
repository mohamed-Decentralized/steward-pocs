export interface TrackedNotice {
  noticeId: string;
  key: string;
  memberId: string;
  reason: "action_needed" | "info";
  sentAt: string;
}

export interface NoticeCoreLike {
  notifyMember(
    business: string,
    body: {
      member: string;
      kind: "action_needed" | "info";
      title: string;
      body?: string;
      url?: string;
    },
  ): Promise<{ id: string }>;
  withdrawNotice(business: string, body: { id: string }): Promise<unknown>;
}

/**
 * Deduplicates Steward `notifyMember` calls by logical `key` and tracks active
 * `noticeId`s so completed or cancelled cases withdraw all outstanding alerts.
 */
export class NotificationManager {
  async sendOnce(
    core: NoticeCoreLike,
    business: string,
    registry: TrackedNotice[],
    params: {
      key: string;
      memberId: string;
      kind: "action_needed" | "info";
      title: string;
      body?: string;
      url?: string;
    },
  ): Promise<{ sent: boolean; notice?: TrackedNotice }> {
    const existing = registry.find((n) => n.key === params.key && n.memberId === params.memberId);
    if (existing) {
      return { sent: false, notice: existing };
    }

    const res = await core
      .notifyMember(business, {
        member: params.memberId,
        kind: params.kind,
        title: params.title,
        body: params.body,
        url: params.url,
      })
      .catch(() => null);

    if (!res?.id) return { sent: false };

    const tracked: TrackedNotice = {
      noticeId: res.id,
      key: params.key,
      memberId: params.memberId,
      reason: params.kind,
      sentAt: new Date().toISOString(),
    };
    registry.push(tracked);
    return { sent: true, notice: tracked };
  }

  async withdrawAll(
    core: NoticeCoreLike,
    business: string,
    registry: TrackedNotice[],
  ): Promise<number> {
    let withdrawn = 0;
    for (const item of [...registry]) {
      const ok = await core
        .withdrawNotice(business, { id: item.noticeId })
        .then(() => true)
        .catch(() => false);
      if (ok) withdrawn += 1;
    }
    registry.length = 0;
    return withdrawn;
  }
}
