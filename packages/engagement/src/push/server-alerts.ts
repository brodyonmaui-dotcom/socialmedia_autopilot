// Alerts about the server itself, all of kind 'config'. The worker raises the backup and disk ones
// (server-check.ts), the web app the one about the worker. The texts are fixed, so the text is also the key.

export const SERVER_ALERTS = {
  workerDown: {
    title: "The worker has stopped, so nothing is being posted",
    message:
      'Posts, replies and edits wait until it runs again. On your laptop, run: ssh autopilot "cd /opt/autopilot/infra && docker compose restart worker". This alert closes by itself once the worker is back.',
  },
  backup: {
    title: "The nightly backup isn't working",
    message:
      'There has been no good backup for a day and a half. To try again now, run: ssh autopilot "cd /opt/autopilot/infra && docker compose restart backup". To see what went wrong, run the same with: docker compose logs --tail 20 backup.',
  },
  disk: {
    title: "The server's disk is almost full",
    message:
      'Less than 15% is free. When it runs out, edits, uploads and posting stop. To clear out old versions of the app, run: ssh autopilot "docker image prune -f".',
  },
} as const;

/** The title for any 'config' alert, from its message. */
export function configAlertTitle(message: string): string {
  const known = Object.values(SERVER_ALERTS).find((a) => a.message === message);
  if (known) return known.title;
  if (message.startsWith("PUBLIC_MEDIA_BASE")) return "Nothing is being posted: the server's video address is wrong"; // outbox.ts MEDIA_BASE_INVALID_MESSAGE
  return "A setting needs fixing";
}

interface Db {
  query(sql: string, params?: unknown[]): Promise<{ rows: unknown[] }>;
}

/** The problem is there: one open alert, and no second one if he dismissed one raised after `since`. True when raised. */
export async function raiseServerAlert(db: Db, message: string, since: Date, now: Date): Promise<boolean> {
  const { rows } = await db.query(
    `insert into alerts (kind, batch_item_id, platform, message, created_at)
     select 'config', null, 'all', $1, $2
      where not exists (select 1 from alerts where kind = 'config' and message = $1 and (acknowledged_at is null or created_at > $3))
     returning id`,
    [message, now, since],
  );
  return rows.length === 1;
}

/** The problem is gone: its alert goes too. */
export async function closeServerAlert(db: Db, message: string, now: Date): Promise<void> {
  await db.query(`update alerts set acknowledged_at = $2 where kind = 'config' and message = $1 and acknowledged_at is null`, [message, now]);
}
