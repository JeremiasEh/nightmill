import type { Pool } from "pg";
import type { Waiting } from "../factory/notify.js";
import type { PushView } from "./types.js";
import {
  type BrowserKeys,
  isPushService,
  sendPush,
  type VapidKeys,
  vapidKeys,
} from "./web-push.js";

type PushSubscriptionView = PushView["subscriptions"][number];

interface Logger {
  info(message: string, fields?: Record<string, unknown>): void;
  warn(message: string, fields?: Record<string, unknown>): void;
}

/** Who gets a push about a ticket that waits: the people who may do what it waits for. */
export type PushAudience = (waiting: Waiting, userIds: readonly string[]) => Promise<string[]>;

/** How many browsers one person may have; the oldest goes when there are more. */
const MOST_PER_PERSON = 10;

/**
 * Web Push to people's own browsers and phones, when a ticket waits for them.
 * Off without a key, that is without the secrets key, or without an HTTPS address.
 */
export class WebPush {
  readonly #pool: Pool;
  readonly #keys: VapidKeys | undefined;
  readonly #subject: string;
  readonly #logger: Logger;
  readonly #fetch: typeof fetch | undefined;
  #audience: PushAudience | undefined;
  /** For the metrics: messages sent and those that could not be. */
  readonly counts = { sent: 0, failed: 0 };

  constructor(options: {
    pool: Pool;
    /** 32 bytes, from the secrets key: the server's key pair follows from it. */
    seed: Uint8Array | undefined;
    /** The instance's address: push services contact it if something is wrong. */
    publicUrl: string;
    logger: Logger;
    fetch?: typeof fetch;
  }) {
    this.#pool = options.pool;
    const https = options.publicUrl.startsWith("https://");
    this.#keys = options.seed !== undefined && https ? vapidKeys(options.seed) : undefined;
    this.#subject = options.publicUrl;
    this.#logger = options.logger;
    this.#fetch = options.fetch;
  }

  /** The key browsers subscribe with; undefined when push is off. */
  get publicKey(): string | undefined {
    return this.#keys?.publicKey;
  }

  /** Who may get what: set by the API, which knows the roles. */
  setAudience(audience: PushAudience): void {
    this.#audience = audience;
  }

  async list(userId: string): Promise<PushSubscriptionView[]> {
    const { rows } = await this.#pool.query<{
      id: string;
      label: string;
      created_at: Date;
      last_sent_at: Date | null;
    }>(
      `select id, label, created_at, last_sent_at from push_subscriptions
       where user_id = $1 order by created_at`,
      [userId],
    );
    return rows.map((row) => ({
      id: row.id,
      label: row.label,
      createdAt: row.created_at.toISOString(),
      lastSentAt: row.last_sent_at?.toISOString() ?? null,
    }));
  }

  /** A browser of the person's; the same browser again replaces itself, also if it was someone else's. */
  async subscribe(
    userId: string,
    subscription: { endpoint: string; label: string } & BrowserKeys,
  ): Promise<string> {
    if (!isPushService(subscription.endpoint)) {
      throw new Error("that is not the address of a browser's push service");
    }
    const { rows } = await this.#pool.query<{ id: string }>(
      `insert into push_subscriptions (user_id, endpoint, p256dh, auth, label)
       values ($1, $2, $3, $4, $5)
       on conflict (endpoint) do update
         set user_id = $1, p256dh = $3, auth = $4, label = $5, created_at = now(), last_sent_at = null
       returning id`,
      [userId, subscription.endpoint, subscription.p256dh, subscription.auth, subscription.label],
    );
    await this.#pool.query(
      `delete from push_subscriptions where user_id = $1 and id not in
         (select id from push_subscriptions where user_id = $1 order by created_at desc limit $2)`,
      [userId, MOST_PER_PERSON],
    );
    return rows[0]?.id as string;
  }

  /** Whether there was such a browser of the person's. */
  async unsubscribe(userId: string, id: string): Promise<boolean> {
    const { rowCount } = await this.#pool.query(
      "delete from push_subscriptions where user_id = $1 and id = $2",
      [userId, id],
    );
    return (rowCount ?? 0) > 0;
  }

  /** Tells the people who may act that a ticket waits. Never throws. */
  async waiting(waiting: Waiting): Promise<void> {
    if (this.#keys === undefined || this.#audience === undefined) return;
    try {
      const { rows } = await this.#pool.query<{ user_id: string }>(
        "select distinct user_id from push_subscriptions",
      );
      if (rows.length === 0) return;
      const people = await this.#audience(
        waiting,
        rows.map(({ user_id }) => user_id),
      );
      const what = waiting.text.replaceAll("`", "");
      await this.#send(people, {
        title: `${waiting.ticket.externalId} ${what}`,
        body: `${waiting.project}: ${waiting.ticket.title}`,
        // Only a path: the browser opens it at nightmill's own address.
        url: `/tickets/${waiting.ticket.id}`,
        tag: waiting.ticket.id,
      });
    } catch (error) {
      this.#logger.warn("cannot send push messages", {
        ticketId: waiting.ticket.id,
        reason: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** A message to all of one person's browsers, to try it. */
  async test(userId: string): Promise<{ sent: number; failed: number }> {
    if (this.#keys === undefined) throw new Error("push messages are off on this instance");
    return this.#send([userId], {
      title: "nightmill can reach you here",
      body: "Tickets that wait for you will show here.",
      url: "/",
      tag: "test",
    });
  }

  async #send(
    userIds: readonly string[],
    message: { title: string; body: string; url: string; tag: string },
  ): Promise<{ sent: number; failed: number }> {
    const keys = this.#keys;
    if (keys === undefined || userIds.length === 0) return { sent: 0, failed: 0 };
    const { rows } = await this.#pool.query<{
      id: string;
      endpoint: string;
      p256dh: string;
      auth: string;
    }>("select id, endpoint, p256dh, auth from push_subscriptions where user_id = any($1)", [
      userIds,
    ]);
    let sent = 0;
    let failed = 0;
    await Promise.all(
      rows.map(async (row) => {
        const outcome = await sendPush(row, message, {
          keys,
          subject: this.#subject,
          ...(this.#fetch && { fetch: this.#fetch }),
        }).catch((error: unknown) => ({
          sent: false as const,
          gone: false,
          reason: error instanceof Error ? error.message : String(error),
        }));
        if (outcome.sent) {
          sent++;
          await this.#pool.query(
            "update push_subscriptions set last_sent_at = now() where id = $1",
            [row.id],
          );
          return;
        }
        failed++;
        // The address is the browser's secret: only the service's host goes to the log.
        this.#logger.warn("a push message could not be sent", {
          service: new URL(row.endpoint).hostname,
          reason: outcome.reason,
          ...(outcome.gone && { removed: true }),
        });
        if (outcome.gone) {
          await this.#pool.query("delete from push_subscriptions where id = $1", [row.id]);
        }
      }),
    );
    this.counts.sent += sent;
    this.counts.failed += failed;
    return { sent, failed };
  }
}
