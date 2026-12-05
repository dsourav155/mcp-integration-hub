import { z } from "zod";
import { htmlToText } from "../core/text.js";
import type { ItemInput } from "../db/items.js";
import type { HttpRequest, HttpResponse } from "../http/client.js";
import type { Logger } from "../log.js";
import { PermanentError } from "../queue/jobs.js";
import type { Connector, SyncContext } from "./types.js";

const EVENTS_URL =
	"https://www.googleapis.com/calendar/v3/calendars/primary/events";
const FIRST_SYNC_DAYS = 90;
const MAX_BODY_CHARS = 16 * 1024;

export interface GcalCursor {
	syncToken?: string;
}

const timestamp = z.iso.datetime({ offset: true });
const When = z.object({
	dateTime: timestamp.optional(),
	date: z.iso.date().optional(),
});

// Only the fields that get stored are read; attendees, organiser, creator
// and attachments are never looked at.
const Event = z.object({
	id: z.string().min(1).max(1024),
	status: z.string(),
	updated: timestamp,
	summary: z.string().optional(),
	description: z.string().optional(),
	htmlLink: z.url({ protocol: /^https$/ }).optional(),
	start: When.optional(),
	end: When.optional(),
});

const Page = z.object({
	items: z.array(z.unknown()).default([]),
	nextPageToken: z.string().optional(),
	nextSyncToken: z.string().optional(),
});

type Event = z.infer<typeof Event>;

const when = (w: z.infer<typeof When> | undefined) =>
	w?.dateTime ?? w?.date ?? null;

function toItem(e: Event, now: number): ItemInput {
	const start = when(e.start);
	return {
		naturalKey: e.id,
		kind: "event",
		title: e.summary ?? null,
		body: e.description
			? htmlToText(e.description, MAX_BODY_CHARS) || null
			: null,
		url: e.htmlLink ?? null,
		author: null,
		occurredAt: start ? new Date(start) : null,
		updatedAt: new Date(e.updated),
		raw: { status: e.status, start, end: when(e.end) },
		deletedAt: e.status === "cancelled" ? new Date(now) : null,
	};
}

class SyncTokenExpired extends Error {
	override name = "SyncTokenExpired";
}

function checkStatus(res: HttpResponse): void {
	if (res.status === 200) return;
	if (res.status === 410)
		throw new SyncTokenExpired("Google Calendar: 410 sync token expired");
	if (res.status === 401) {
		throw new PermanentError(
			"Google rejected the access token (401); reconnect the calendar",
		);
	}
	if (res.status === 403) {
		const body = res.body.toString("utf8");
		// Usage limits are temporary: the job retries with backoff.
		if (/"reason"\s*:\s*"(?:rate|userRate)LimitExceeded"/.test(body)) {
			throw new Error("Google Calendar usage limit reached (403)");
		}
		throw new PermanentError(
			"Google refused access to the calendar (403); reconnect the calendar",
		);
	}
	if (res.status === 404) {
		throw new PermanentError("primary calendar not found (404)", "failing");
	}
	throw new Error(`Google Calendar: HTTP ${res.status}`);
}

export function createGcalConnector(deps: {
	request: HttpRequest;
	accessToken: (
		ctx: Pick<SyncContext<unknown>, "creds" | "saveCreds">,
	) => Promise<string>;
	logger?: Logger;
	now?: () => number;
}): Connector<GcalCursor> {
	const now = deps.now ?? Date.now;

	// One pass over the event list: from the sync token if there is one,
	// otherwise everything since 90 days ago. Pages are stored as they
	// arrive; the new sync token is saved only with the last page.
	async function pass(
		ctx: SyncContext<GcalCursor>,
		emit: Parameters<Connector<GcalCursor>["sync"]>[1],
		token: string,
		syncToken: string | undefined,
	): Promise<void> {
		const base = new URLSearchParams({
			singleEvents: "true",
			showDeleted: "true",
			maxResults: "250",
		});
		if (syncToken) base.set("syncToken", syncToken);
		else
			base.set(
				"timeMin",
				new Date(now() - FIRST_SYNC_DAYS * 86_400_000).toISOString(),
			);
		const kept: GcalCursor = syncToken ? { syncToken } : {};

		let pageToken: string | undefined;
		do {
			if (ctx.signal.aborted) throw new Error("sync aborted");
			const params = new URLSearchParams(base);
			if (pageToken) params.set("pageToken", pageToken);
			const res = await deps.request(`${EVENTS_URL}?${params}`, {
				headers: {
					accept: "application/json",
					authorization: `Bearer ${token}`,
				},
			});
			checkStatus(res);
			const page = Page.parse(JSON.parse(res.body.toString("utf8")));

			const items: ItemInput[] = [];
			for (const record of page.items) {
				const parsed = Event.safeParse(record);
				if (parsed.success) items.push(toItem(parsed.data, now()));
			}
			const skipped = page.items.length - items.length;
			if (skipped > 0)
				deps.logger?.warn({ skipped }, "skipped malformed events");

			pageToken = page.nextPageToken;
			const next =
				!pageToken && page.nextSyncToken
					? { syncToken: page.nextSyncToken }
					: kept;
			await emit(items, next);
		} while (pageToken);
	}

	return {
		kind: "gcal",

		async sync(ctx, emit) {
			const token = await deps.accessToken(ctx);
			const syncToken = ctx.cursor?.syncToken;
			try {
				await pass(ctx, emit, token, syncToken);
			} catch (err) {
				// The token is too old: Google asks for one full resync. If that
				// is refused too, give up rather than loop.
				if (!(err instanceof SyncTokenExpired) || !syncToken) throw err;
				deps.logger?.info("calendar sync token expired; doing a full resync");
				await pass(ctx, emit, token, undefined);
			}
		},
	};
}
