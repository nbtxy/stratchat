import { type Connection, type ConnectionContext, Server, type WSMessage } from "partyserver";
import type {
	ConversationMessage,
	DrawCardView,
	DrawResultEntry,
	MessageType,
	PollCardView,
	PollOptionView,
	SecretRoomCardView,
	SecretRoomMessage,
	WsEnvelope,
	WsReadCursorPayload,
	WsSendMessagePayload,
	WsSyncPullPayload,
} from "../../shared/protocol";
import type { Env } from "../env";
import { sendApnsPushToUser } from "../lib/apns";
import { prefixedId } from "../lib/crypto";
import { notifyOnlineMembers, notifyOnlineMembersPerUser } from "../lib/inbox";
import { MAX_MESSAGE_LENGTH, MAX_SYNC_BATCH } from "../limits";

interface ConnState {
	userId: string;
	sessionId: string;
	deviceId: string;
	conversationId: string;
}

interface MessageRow {
	[key: string]: SqlStorageValue;
	seq: number;
	message_id: string;
	client_msg_id: string;
	sender_id: string;
	type: string;
	content: string;
	metadata_json: string | null;
	created_at: number;
}

export interface AppendMessageInput {
	conversationId: string;
	clientMsgId: string;
	senderId: string;
	type?: MessageType;
	content: string;
	metadataJson?: string;
}

export interface CreateDrawInput {
	conversationId: string;
	clientMsgId: string;
	senderId: string;
	title: string;
	items: string[];
	isPublic: boolean;
	mentions?: string[];
}

export interface PickDrawInput {
	conversationId: string;
	drawId: string;
	userId: string;
}

export interface CreatePollInput {
	conversationId: string;
	clientMsgId: string;
	senderId: string;
	title: string;
	options: string[];
	isAnonymous: boolean;
	mentions?: string[];
}

export interface VotePollInput {
	conversationId: string;
	pollId: string;
	userId: string;
	optionIndex: number;
}

export interface CreateSecretRoomInput {
	conversationId: string;
	clientMsgId: string;
	senderId: string;
	title: string;
	memberUserIds: string[];
	durationMinutes: number;
}

export interface SendSecretRoomMessageInput {
	conversationId: string;
	roomId: string;
	clientMsgId: string;
	senderId: string;
	content: string;
}

interface SecretRoomRow {
	[key: string]: SqlStorageValue;
	room_id: string;
	message_id: string;
	creator_id: string;
	title: string;
	expires_at: number;
	created_at: number;
}

interface SecretRoomMessageRow {
	[key: string]: SqlStorageValue;
	seq: number;
	room_id: string;
	message_id: string;
	client_msg_id: string;
	sender_id: string;
	content: string;
	created_at: number;
}

interface PollRow {
	[key: string]: SqlStorageValue;
	poll_id: string;
	message_id: string;
	creator_id: string;
	title: string;
	is_anonymous: number;
	options_json: string;
	created_at: number;
}

interface PollVoteRow {
	[key: string]: SqlStorageValue;
	poll_id: string;
	user_id: string;
	option_index: number;
	voted_at: number;
}

interface DrawRow {
	[key: string]: SqlStorageValue;
	draw_id: string;
	message_id: string;
	creator_id: string;
	title: string;
	is_public: number;
	items_json: string;
	total_slots: number;
	created_at: number;
}

interface DrawResultRow {
	[key: string]: SqlStorageValue;
	draw_id: string;
	user_id: string;
	slot_index: number;
	result_label: string;
	drawn_at: number;
}

export class ConversationDO extends Server<Env> {
	static options = { hibernate: true };

	private schemaReady = false;

	private ensureSchema(): void {
		if (this.schemaReady) return;
		this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));

		this.ctx.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS messages (
				seq INTEGER PRIMARY KEY AUTOINCREMENT,
				message_id TEXT UNIQUE NOT NULL,
				client_msg_id TEXT UNIQUE NOT NULL,
				sender_id TEXT NOT NULL,
				type TEXT NOT NULL,
				content TEXT NOT NULL,
				metadata_json TEXT,
				visible_to_json TEXT,
				created_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS read_cursors (
				user_id TEXT PRIMARY KEY,
				last_read_seq INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS meta (
				key TEXT PRIMARY KEY,
				value TEXT NOT NULL
			);
			CREATE TABLE IF NOT EXISTS draws (
				draw_id TEXT PRIMARY KEY,
				message_id TEXT UNIQUE NOT NULL,
				creator_id TEXT NOT NULL,
				title TEXT NOT NULL,
				is_public INTEGER NOT NULL DEFAULT 0,
				items_json TEXT NOT NULL,
				total_slots INTEGER NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS draw_results (
				draw_id TEXT NOT NULL,
				user_id TEXT NOT NULL,
				slot_index INTEGER NOT NULL,
				result_label TEXT NOT NULL,
				drawn_at INTEGER NOT NULL,
				PRIMARY KEY (draw_id, user_id),
				UNIQUE (draw_id, slot_index)
			);
			CREATE TABLE IF NOT EXISTS polls (
				poll_id TEXT PRIMARY KEY,
				message_id TEXT UNIQUE NOT NULL,
				creator_id TEXT NOT NULL,
				title TEXT NOT NULL,
				is_anonymous INTEGER NOT NULL DEFAULT 0,
				options_json TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS poll_votes (
				poll_id TEXT NOT NULL,
				user_id TEXT NOT NULL,
				option_index INTEGER NOT NULL,
				voted_at INTEGER NOT NULL,
				PRIMARY KEY (poll_id, user_id)
			);
			CREATE TABLE IF NOT EXISTS secret_rooms (
				room_id TEXT PRIMARY KEY,
				message_id TEXT UNIQUE NOT NULL,
				creator_id TEXT NOT NULL,
				title TEXT NOT NULL,
				expires_at INTEGER NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS secret_room_members (
				room_id TEXT NOT NULL,
				user_id TEXT NOT NULL,
				PRIMARY KEY (room_id, user_id)
			);
			CREATE TABLE IF NOT EXISTS secret_room_messages (
				seq INTEGER PRIMARY KEY AUTOINCREMENT,
				room_id TEXT NOT NULL,
				message_id TEXT UNIQUE NOT NULL,
				client_msg_id TEXT UNIQUE NOT NULL,
				sender_id TEXT NOT NULL,
				content TEXT NOT NULL,
				created_at INTEGER NOT NULL
			);
			CREATE INDEX IF NOT EXISTS idx_secret_room_messages_room_seq
				ON secret_room_messages (room_id, seq);
		`);
		const cols = this.ctx.storage.sql
			.exec<{ name: string }>(`PRAGMA table_info(messages)`)
			.toArray();
		if (!cols.some((c) => c.name === "visible_to_json")) {
			this.ctx.storage.sql.exec(`ALTER TABLE messages ADD COLUMN visible_to_json TEXT`);
		}
		this.schemaReady = true;
	}

	onStart(): void {
		this.ensureSchema();
	}

	private getConversationId(fallback?: string): string {
		if (fallback) {
			this.ctx.storage.sql.exec(
				`INSERT INTO meta (key, value) VALUES ('conversation_id', ?)
				 ON CONFLICT (key) DO UPDATE SET value = excluded.value`,
				fallback,
			);
			return fallback;
		}
		const row = this.ctx.storage.sql
			.exec(`SELECT value FROM meta WHERE key = 'conversation_id'`)
			.toArray()[0] as { value: string } | undefined;
		return row?.value ?? this.name;
	}

	private getLatestSeq(): number {
		const row = this.ctx.storage.sql
			.exec(`SELECT COALESCE(MAX(seq), 0) AS latest_seq FROM messages`)
			.toArray()[0] as { latest_seq: number } | undefined;
		return Number(row?.latest_seq ?? 0);
	}

	private buildDrawView(draw: DrawRow, viewerUserId?: string): DrawCardView {
		const rows = this.ctx.storage.sql
			.exec<DrawResultRow>(
				`SELECT draw_id, user_id, slot_index, result_label, drawn_at
				 FROM draw_results
				 WHERE draw_id = ?
				 ORDER BY drawn_at ASC, slot_index ASC`,
				draw.draw_id,
			)
			.toArray();
		const drawnCount = rows.length;
		const totalSlots = Number(draw.total_slots);
		const isPublic = Number(draw.is_public) === 1;
		const creatorId = String(draw.creator_id);
		const myRow = viewerUserId ? rows.find((r) => String(r.user_id) === viewerUserId) : undefined;
		const canSeeAll = isPublic || (Boolean(viewerUserId) && viewerUserId === creatorId);
		const results: DrawResultEntry[] | null = canSeeAll
			? rows.map((r) => ({
					user_id: String(r.user_id),
					label: String(r.result_label),
					drawn_at: Number(r.drawn_at),
				}))
			: null;
		return {
			draw_id: String(draw.draw_id),
			creator_id: creatorId,
			title: String(draw.title),
			is_public: isPublic,
			total_slots: totalSlots,
			drawn_count: drawnCount,
			status: drawnCount >= totalSlots ? "closed" : "open",
			my_result: myRow
				? { label: String(myRow.result_label), drawn_at: Number(myRow.drawn_at) }
				: null,
			results,
		};
	}

	private buildPollView(poll: PollRow, viewerUserId?: string): PollCardView {
		let optionLabels: string[] = [];
		try {
			const parsed = JSON.parse(String(poll.options_json));
			if (Array.isArray(parsed)) {
				optionLabels = parsed.filter((v): v is string => typeof v === "string");
			}
		} catch {
			optionLabels = [];
		}
		const votes = this.ctx.storage.sql
			.exec<PollVoteRow>(
				`SELECT poll_id, user_id, option_index, voted_at
				 FROM poll_votes
				 WHERE poll_id = ?
				 ORDER BY voted_at ASC`,
				poll.poll_id,
			)
			.toArray();
		const isAnonymous = Number(poll.is_anonymous) === 1;
		let myOptionIndex: number | null = null;
		const counts = optionLabels.map(() => 0);
		const votersByOption: string[][] = optionLabels.map(() => []);
		for (const v of votes) {
			const idx = Number(v.option_index);
			if (idx >= 0 && idx < optionLabels.length) {
				counts[idx] += 1;
				if (!isAnonymous) votersByOption[idx].push(String(v.user_id));
				if (viewerUserId && String(v.user_id) === viewerUserId) {
					myOptionIndex = idx;
				}
			}
		}
		const options: PollOptionView[] = optionLabels.map((label, index) => ({
			index,
			label,
			count: counts[index],
			voters: isAnonymous ? null : votersByOption[index],
		}));
		return {
			poll_id: String(poll.poll_id),
			creator_id: String(poll.creator_id),
			title: String(poll.title),
			is_anonymous: isAnonymous,
			total_votes: votes.length,
			my_option_index: myOptionIndex,
			options,
		};
	}

	private buildSecretRoomView(room: SecretRoomRow, viewerUserId?: string): SecretRoomCardView {
		const memberRows = this.ctx.storage.sql
			.exec<{ user_id: string }>(
				`SELECT user_id FROM secret_room_members WHERE room_id = ? ORDER BY user_id ASC`,
				room.room_id,
			)
			.toArray();
		const memberIds = memberRows.map((r) => String(r.user_id));
		const canEnter = Boolean(viewerUserId) && memberIds.includes(viewerUserId!);
		let messageCount: number | null = null;
		if (canEnter) {
			const countRow = this.ctx.storage.sql
				.exec<{ cnt: number }>(
					`SELECT COUNT(*) AS cnt FROM secret_room_messages WHERE room_id = ?`,
					room.room_id,
				)
				.toArray()[0];
			messageCount = Number(countRow?.cnt ?? 0);
		}
		return {
			room_id: String(room.room_id),
			creator_id: String(room.creator_id),
			title: String(room.title),
			expires_at: Number(room.expires_at),
			created_at: Number(room.created_at),
			can_enter: canEnter,
			members: canEnter ? memberIds : null,
			message_count: messageCount,
		};
	}

	private toMessage(row: MessageRow, conversationId: string, viewerUserId?: string): ConversationMessage {
		let metadataJson = row.metadata_json ?? undefined;
		if (row.type === "draw" || row.type === "poll" || row.type === "secret_room") {
			let base: Record<string, unknown> = {};
			if (metadataJson) {
				try {
					const parsed = JSON.parse(metadataJson);
					if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
						base = parsed as Record<string, unknown>;
					}
				} catch {
					// Ignore malformed metadata JSON.
				}
			}
			if (row.type === "draw") {
				const draw = this.ctx.storage.sql
					.exec<DrawRow>(
						`SELECT draw_id, message_id, creator_id, title, is_public, items_json, total_slots, created_at
						 FROM draws WHERE message_id = ?`,
						String(row.message_id),
					)
					.toArray()[0];
				if (draw) {
					base.draw = this.buildDrawView(draw, viewerUserId);
					metadataJson = JSON.stringify(base);
				}
			} else if (row.type === "poll") {
				const poll = this.ctx.storage.sql
					.exec<PollRow>(
						`SELECT poll_id, message_id, creator_id, title, is_anonymous, options_json, created_at
						 FROM polls WHERE message_id = ?`,
						String(row.message_id),
					)
					.toArray()[0];
				if (poll) {
					base.poll = this.buildPollView(poll, viewerUserId);
					metadataJson = JSON.stringify(base);
				}
			} else if (row.type === "secret_room") {
				const room = this.ctx.storage.sql
					.exec<SecretRoomRow>(
						`SELECT room_id, message_id, creator_id, title, expires_at, created_at
						 FROM secret_rooms WHERE message_id = ?`,
						String(row.message_id),
					)
					.toArray()[0];
				if (room) {
					base.secret_room = this.buildSecretRoomView(room, viewerUserId);
					metadataJson = JSON.stringify(base);
				}
			}
		}
		return {
			seq: Number(row.seq),
			message_id: String(row.message_id),
			client_msg_id: String(row.client_msg_id),
			conversation_id: conversationId,
			sender_id: String(row.sender_id),
			sender_type: "user",
			type: row.type as MessageType,
			content: String(row.content),
			metadata_json: metadataJson,
			created_at: Number(row.created_at),
		};
	}

	private broadcastProjectedMessage(
		event: "message.created" | "message.updated",
		row: MessageRow,
		conversationId: string,
	): void {
		for (const conn of this.getConnections<ConnState>()) {
			const uid = conn.state?.userId;
			if (!uid) continue;
			const projected = this.toMessage(row, conversationId, uid);
			conn.send(this.envelope(event, projected));
		}
		this.ctx.waitUntil(
			notifyOnlineMembersPerUser(this.env, conversationId, event, (uid) =>
				this.toMessage(row, conversationId, uid),
			),
		);
	}

	private envelope<T>(event: string, payload: T): string {
		const msg: WsEnvelope<T> = {
			v: 1,
			event,
			ts: Date.now(),
			payload,
		};
		return JSON.stringify(msg);
	}

	async onConnect(connection: Connection<ConnState>, ctx: ConnectionContext): Promise<void> {
		const userId = ctx.request.headers.get("x-stratchat-user-id");
		const sessionId = ctx.request.headers.get("x-stratchat-session-id");
		const deviceId = ctx.request.headers.get("x-stratchat-device-id") ?? "";
		const conversationId = ctx.request.headers.get("x-stratchat-conversation-id") ?? this.name;

		if (!userId || !sessionId) {
			connection.close(4401, "Unauthorized");
			return;
		}

		this.getConversationId(conversationId);
		connection.setState({ userId, sessionId, deviceId, conversationId });

		const sinceParam = new URL(ctx.request.url).searchParams.get("since_seq");
		const latestSeq = this.getLatestSeq();
		connection.send(
			this.envelope("conversation.connected", {
				conversation_id: conversationId,
				latest_seq: latestSeq,
			}),
		);

		if (sinceParam !== null) {
			const sinceSeq = Math.max(0, Number.parseInt(sinceParam, 10) || 0);
			const messages = this.queryMessages(conversationId, sinceSeq, 100, false, userId);
			connection.send(
				this.envelope("sync.batch", {
					conversation_id: conversationId,
					since_seq: sinceSeq,
					latest_seq: latestSeq,
					messages,
				}),
			);
		}
	}

	async disconnectSession(sessionId: string) {
		for (const conn of this.getConnections<ConnState>()) {
			if (conn.state?.sessionId === sessionId) {
				conn.send(this.envelope("session.revoked", {}));
				conn.close(4401, "Session revoked");
			}
		}
	}

	async disconnectUser(userId: string) {
		for (const conn of this.getConnections<ConnState>()) {
			if (conn.state?.userId === userId) {
				conn.close(4403, "Removed from conversation");
			}
		}
	}

	private queryMessages(
		conversationId: string,
		cursor: number,
		limit: number,
		older = false,
		viewerUserId?: string,
	): ConversationMessage[] {
		const safeLimit = Math.min(Math.max(1, limit), MAX_SYNC_BATCH);
		const rows = this.ctx.storage.sql
			.exec<MessageRow>(
				`SELECT seq, message_id, client_msg_id, sender_id, type, content, metadata_json, created_at
				 FROM messages
				 WHERE seq ${older ? "<" : ">"} ?
				 ORDER BY seq ${older ? "DESC" : "ASC"}
				 LIMIT ?`,
				cursor,
				safeLimit,
			)
			.toArray();
		if (older) rows.reverse();
		return rows.map((r) => this.toMessage(r, conversationId, viewerUserId));
	}

	async listMessages(
		conversationId: string,
		sinceSeq = 0,
		limit = 50,
		beforeSeq?: number,
		viewerUserId?: string,
	): Promise<{ latest_seq: number; messages: ConversationMessage[] }> {
		this.ensureSchema();
		const cid = this.getConversationId(conversationId);
		return {
			latest_seq: this.getLatestSeq(),
			messages: this.queryMessages(
				cid,
				beforeSeq ?? sinceSeq,
				limit,
				beforeSeq !== undefined,
				viewerUserId,
			),
		};
	}

	async createDraw(input: CreateDrawInput): Promise<ConversationMessage & { duplicate?: boolean }> {
		this.ensureSchema();
		const conversationId = this.getConversationId(input.conversationId);
		const title = input.title.trim();
		const items = input.items.map((item) => item.trim()).filter(Boolean);
		if (!title || title.length > 80 || items.length < 2 || items.length > 100) {
			throw new Error("invalid_draw");
		}
		if (items.some((item) => item.length > 60)) {
			throw new Error("invalid_draw");
		}

		const denied = await this.env.DB.prepare(
			`SELECT 1 FROM conversations c LEFT JOIN friendships f ON c.dm_key='dm_human:' || f.pair_key
				 WHERE c.conversation_id=? AND c.type='dm_human' AND COALESCE(f.status, '')<>'accepted'`,
		)
			.bind(conversationId)
			.first();
		if (denied) throw new Error("friend_required");

		const existing = this.ctx.storage.sql
			.exec<MessageRow>(
				`SELECT seq, message_id, client_msg_id, sender_id, type, content, metadata_json, created_at
				 FROM messages WHERE client_msg_id = ?`,
				input.clientMsgId,
			)
			.toArray()[0];
		if (existing) {
			if (existing.sender_id !== input.senderId) throw new Error("Message identifier conflict.");
			return { ...this.toMessage(existing, conversationId, input.senderId), duplicate: true };
		}

		const now = Date.now();
		const messageId = prefixedId("msg");
		const drawId = prefixedId("drw");
		const content = `🎲 ${title}`;
		const mentions = input.mentions?.filter((id) => typeof id === "string" && id.trim().length > 0);
		const baseMeta = JSON.stringify(
			mentions?.length ? { draw_id: drawId, mentions } : { draw_id: drawId },
		);

		const inserted = this.ctx.storage.sql
			.exec<MessageRow>(
				`INSERT INTO messages (message_id, client_msg_id, sender_id, type, content, metadata_json, visible_to_json, created_at)
				 VALUES (?, ?, ?, 'draw', ?, ?, NULL, ?)
				 RETURNING seq, message_id, client_msg_id, sender_id, type, content, metadata_json, created_at`,
				messageId,
				input.clientMsgId,
				input.senderId,
				content,
				baseMeta,
				now,
			)
			.toArray()[0];

		this.ctx.storage.sql.exec(
			`INSERT INTO draws (draw_id, message_id, creator_id, title, is_public, items_json, total_slots, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			drawId,
			messageId,
			input.senderId,
			title,
			input.isPublic ? 1 : 0,
			JSON.stringify(items),
			items.length,
			now,
		);

		const message = this.toMessage(inserted, conversationId, input.senderId);
		await this.env.DB.prepare(
			`UPDATE conversations SET latest_seq=?, last_preview=?, last_sender_id=?, updated_at=?
			 WHERE conversation_id=? AND latest_seq < ?`,
		)
			.bind(message.seq, message.content.slice(0, 160), message.sender_id, now, conversationId, message.seq)
			.run();

		this.broadcastProjectedMessage("message.created", inserted, conversationId);
		if (this.env.APNS_KEY_ID) this.ctx.waitUntil(this.notifyAppleDevices(message));

		return message;
	}

	async pickDraw(
		input: PickDrawInput,
	): Promise<{ message: ConversationMessage; already_drawn: boolean }> {
		this.ensureSchema();
		const conversationId = this.getConversationId(input.conversationId);
		const draw = this.ctx.storage.sql
			.exec<DrawRow>(
				`SELECT draw_id, message_id, creator_id, title, is_public, items_json, total_slots, created_at
				 FROM draws WHERE draw_id = ?`,
				input.drawId,
			)
			.toArray()[0];
		if (!draw) {
			throw new Error("draw_not_found");
		}
		const msgRow = this.ctx.storage.sql
			.exec<MessageRow>(
				`SELECT seq, message_id, client_msg_id, sender_id, type, content, metadata_json, created_at
				 FROM messages WHERE message_id = ?`,
				String(draw.message_id),
			)
			.toArray()[0];
		if (!msgRow) {
			throw new Error("draw_not_found");
		}

		const existingPick = this.ctx.storage.sql
			.exec<DrawResultRow>(
				`SELECT draw_id, user_id, slot_index, result_label, drawn_at
				 FROM draw_results WHERE draw_id = ? AND user_id = ?`,
				input.drawId,
				input.userId,
			)
			.toArray()[0];
		if (existingPick) {
			return {
				message: this.toMessage(msgRow, conversationId, input.userId),
				already_drawn: true,
			};
		}

		let items: string[] = [];
		try {
			const parsed = JSON.parse(String(draw.items_json));
			if (Array.isArray(parsed)) {
				items = parsed.filter((v): v is string => typeof v === "string");
			}
		} catch {
			items = [];
		}

		const takenRows = this.ctx.storage.sql
			.exec<{ slot_index: number }>(
				`SELECT slot_index FROM draw_results WHERE draw_id = ?`,
				input.drawId,
			)
			.toArray();
		const taken = new Set(takenRows.map((r) => Number(r.slot_index)));
		const available: number[] = [];
		for (let i = 0; i < items.length; i++) {
			if (!taken.has(i)) available.push(i);
		}
		if (available.length === 0) {
			throw new Error("draw_closed");
		}

		const rand = new Uint32Array(1);
		crypto.getRandomValues(rand);
		const slotIndex = available[rand[0] % available.length];
		const label = items[slotIndex];
		const now = Date.now();

		this.ctx.storage.sql.exec(
			`INSERT INTO draw_results (draw_id, user_id, slot_index, result_label, drawn_at)
			 VALUES (?, ?, ?, ?, ?)`,
			input.drawId,
			input.userId,
			slotIndex,
			label,
			now,
		);

		this.broadcastProjectedMessage("message.updated", msgRow, conversationId);
		return {
			message: this.toMessage(msgRow, conversationId, input.userId),
			already_drawn: false,
		};
	}

	async createPoll(input: CreatePollInput): Promise<ConversationMessage & { duplicate?: boolean }> {
		this.ensureSchema();
		const conversationId = this.getConversationId(input.conversationId);
		const title = input.title.trim();
		const options = input.options.map((opt) => opt.trim()).filter(Boolean);
		if (!title || title.length > 80 || options.length < 2 || options.length > 20) {
			throw new Error("invalid_poll");
		}
		if (options.some((opt) => opt.length > 60)) {
			throw new Error("invalid_poll");
		}

		const denied = await this.env.DB.prepare(
			`SELECT 1 FROM conversations c LEFT JOIN friendships f ON c.dm_key='dm_human:' || f.pair_key
				 WHERE c.conversation_id=? AND c.type='dm_human' AND COALESCE(f.status, '')<>'accepted'`,
		)
			.bind(conversationId)
			.first();
		if (denied) throw new Error("friend_required");

		const existing = this.ctx.storage.sql
			.exec<MessageRow>(
				`SELECT seq, message_id, client_msg_id, sender_id, type, content, metadata_json, created_at
				 FROM messages WHERE client_msg_id = ?`,
				input.clientMsgId,
			)
			.toArray()[0];
		if (existing) {
			if (existing.sender_id !== input.senderId) throw new Error("Message identifier conflict.");
			return { ...this.toMessage(existing, conversationId, input.senderId), duplicate: true };
		}

		const now = Date.now();
		const messageId = prefixedId("msg");
		const pollId = prefixedId("pol");
		const content = `📊 ${title}`;
		const mentions = input.mentions?.filter((id) => typeof id === "string" && id.trim().length > 0);
		const baseMeta = JSON.stringify(
			mentions?.length ? { poll_id: pollId, mentions } : { poll_id: pollId },
		);

		const inserted = this.ctx.storage.sql
			.exec<MessageRow>(
				`INSERT INTO messages (message_id, client_msg_id, sender_id, type, content, metadata_json, visible_to_json, created_at)
				 VALUES (?, ?, ?, 'poll', ?, ?, NULL, ?)
				 RETURNING seq, message_id, client_msg_id, sender_id, type, content, metadata_json, created_at`,
				messageId,
				input.clientMsgId,
				input.senderId,
				content,
				baseMeta,
				now,
			)
			.toArray()[0];

		this.ctx.storage.sql.exec(
			`INSERT INTO polls (poll_id, message_id, creator_id, title, is_anonymous, options_json, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			pollId,
			messageId,
			input.senderId,
			title,
			input.isAnonymous ? 1 : 0,
			JSON.stringify(options),
			now,
		);

		const message = this.toMessage(inserted, conversationId, input.senderId);
		await this.env.DB.prepare(
			`UPDATE conversations SET latest_seq=?, last_preview=?, last_sender_id=?, updated_at=?
			 WHERE conversation_id=? AND latest_seq < ?`,
		)
			.bind(message.seq, message.content.slice(0, 160), message.sender_id, now, conversationId, message.seq)
			.run();

		this.broadcastProjectedMessage("message.created", inserted, conversationId);
		if (this.env.APNS_KEY_ID) this.ctx.waitUntil(this.notifyAppleDevices(message));

		return message;
	}

	async votePoll(
		input: VotePollInput,
	): Promise<{ message: ConversationMessage; already_voted: boolean }> {
		this.ensureSchema();
		const conversationId = this.getConversationId(input.conversationId);
		const poll = this.ctx.storage.sql
			.exec<PollRow>(
				`SELECT poll_id, message_id, creator_id, title, is_anonymous, options_json, created_at
				 FROM polls WHERE poll_id = ?`,
				input.pollId,
			)
			.toArray()[0];
		if (!poll) throw new Error("poll_not_found");

		const msgRow = this.ctx.storage.sql
			.exec<MessageRow>(
				`SELECT seq, message_id, client_msg_id, sender_id, type, content, metadata_json, created_at
				 FROM messages WHERE message_id = ?`,
				String(poll.message_id),
			)
			.toArray()[0];
		if (!msgRow) throw new Error("poll_not_found");

		let options: string[] = [];
		try {
			const parsed = JSON.parse(String(poll.options_json));
			if (Array.isArray(parsed)) options = parsed.filter((v): v is string => typeof v === "string");
		} catch {
			options = [];
		}
		if (!Number.isInteger(input.optionIndex) || input.optionIndex < 0 || input.optionIndex >= options.length) {
			throw new Error("invalid_poll_option");
		}

		const existingVote = this.ctx.storage.sql
			.exec<PollVoteRow>(
				`SELECT poll_id, user_id, option_index, voted_at
				 FROM poll_votes WHERE poll_id = ? AND user_id = ?`,
				input.pollId,
				input.userId,
			)
			.toArray()[0];
		if (existingVote) {
			return {
				message: this.toMessage(msgRow, conversationId, input.userId),
				already_voted: true,
			};
		}

		const now = Date.now();
		this.ctx.storage.sql.exec(
			`INSERT INTO poll_votes (poll_id, user_id, option_index, voted_at)
			 VALUES (?, ?, ?, ?)`,
			input.pollId,
			input.userId,
			input.optionIndex,
			now,
		);

		this.broadcastProjectedMessage("message.updated", msgRow, conversationId);
		return {
			message: this.toMessage(msgRow, conversationId, input.userId),
			already_voted: false,
		};
	}

	private toSecretRoomMessage(row: SecretRoomMessageRow, conversationId: string): SecretRoomMessage {
		return {
			seq: Number(row.seq),
			room_id: String(row.room_id),
			conversation_id: conversationId,
			message_id: String(row.message_id),
			client_msg_id: String(row.client_msg_id),
			sender_id: String(row.sender_id),
			content: String(row.content),
			created_at: Number(row.created_at),
		};
	}

	private getSecretRoomMembers(roomId: string): string[] {
		return this.ctx.storage.sql
			.exec<{ user_id: string }>(
				`SELECT user_id FROM secret_room_members WHERE room_id = ? ORDER BY user_id ASC`,
				roomId,
			)
			.toArray()
			.map((r) => String(r.user_id));
	}

	async createSecretRoom(
		input: CreateSecretRoomInput,
	): Promise<ConversationMessage & { duplicate?: boolean }> {
		this.ensureSchema();
		const conversationId = this.getConversationId(input.conversationId);
		const title = input.title.trim();
		const durationMinutes = Math.trunc(input.durationMinutes);
		const uniqueMembers = Array.from(new Set(input.memberUserIds.map((id) => id.trim()).filter(Boolean)));
		if (
			!title ||
			title.length > 80 ||
			uniqueMembers.length < 1 ||
			uniqueMembers.length > 100 ||
			!Number.isFinite(durationMinutes) ||
			durationMinutes < 1 ||
			durationMinutes > 1440
		) {
			throw new Error("invalid_secret_room");
		}

		const conv = await this.env.DB.prepare(
			`SELECT type FROM conversations WHERE conversation_id = ?`,
		)
			.bind(conversationId)
			.first<{ type: string }>();
		if (!conv || conv.type !== "group") {
			throw new Error("invalid_secret_room");
		}

		const { results: validRows } = await this.env.DB.prepare(
			`SELECT user_id FROM conversation_members
			 WHERE conversation_id = ?
			   AND user_id IN (SELECT value FROM json_each(?))`,
		)
			.bind(conversationId, JSON.stringify(uniqueMembers))
			.all<{ user_id: string }>();
		if (validRows.length !== uniqueMembers.length) {
			throw new Error("invalid_secret_room");
		}

		const existing = this.ctx.storage.sql
			.exec<MessageRow>(
				`SELECT seq, message_id, client_msg_id, sender_id, type, content, metadata_json, created_at
				 FROM messages WHERE client_msg_id = ?`,
				input.clientMsgId,
			)
			.toArray()[0];
		if (existing) {
			if (existing.sender_id !== input.senderId) throw new Error("Message identifier conflict.");
			return { ...this.toMessage(existing, conversationId, input.senderId), duplicate: true };
		}

		const now = Date.now();
		const expiresAt = now + durationMinutes * 60 * 1000;
		const messageId = prefixedId("msg");
		const roomId = prefixedId("srm");
		const content = `🕵️ ${title}`;
		const baseMeta = JSON.stringify({ room_id: roomId });

		const inserted = this.ctx.storage.sql
			.exec<MessageRow>(
				`INSERT INTO messages (message_id, client_msg_id, sender_id, type, content, metadata_json, visible_to_json, created_at)
				 VALUES (?, ?, ?, 'secret_room', ?, ?, NULL, ?)
				 RETURNING seq, message_id, client_msg_id, sender_id, type, content, metadata_json, created_at`,
				messageId,
				input.clientMsgId,
				input.senderId,
				content,
				baseMeta,
				now,
			)
			.toArray()[0];

		this.ctx.storage.sql.exec(
			`INSERT INTO secret_rooms (room_id, message_id, creator_id, title, expires_at, created_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
			roomId,
			messageId,
			input.senderId,
			title,
			expiresAt,
			now,
		);

		for (const uid of uniqueMembers) {
			this.ctx.storage.sql.exec(
				`INSERT OR IGNORE INTO secret_room_members (room_id, user_id) VALUES (?, ?)`,
				roomId,
				uid,
			);
		}

		const message = this.toMessage(inserted, conversationId, input.senderId);
		await this.env.DB.prepare(
			`UPDATE conversations SET latest_seq=?, last_preview=?, last_sender_id=?, updated_at=?
			 WHERE conversation_id=? AND latest_seq < ?`,
		)
			.bind(message.seq, message.content.slice(0, 160), message.sender_id, now, conversationId, message.seq)
			.run();

		this.broadcastProjectedMessage("message.created", inserted, conversationId);
		return message;
	}

	async listSecretRoomMessages(
		conversationId: string,
		roomId: string,
		userId: string,
		sinceSeq = 0,
		limit = 100,
	): Promise<{
		room: SecretRoomCardView;
		messages: SecretRoomMessage[];
	}> {
		this.ensureSchema();
		const cid = this.getConversationId(conversationId);
		const room = this.ctx.storage.sql
			.exec<SecretRoomRow>(
				`SELECT room_id, message_id, creator_id, title, expires_at, created_at
				 FROM secret_rooms WHERE room_id = ?`,
				roomId,
			)
			.toArray()[0];
		if (!room) throw new Error("secret_room_not_found");

		const members = this.getSecretRoomMembers(roomId);
		if (!members.includes(userId)) {
			throw new Error("forbidden");
		}

		const safeLimit = Math.min(Math.max(1, limit), MAX_SYNC_BATCH);
		const rows = this.ctx.storage.sql
			.exec<SecretRoomMessageRow>(
				`SELECT seq, room_id, message_id, client_msg_id, sender_id, content, created_at
				 FROM secret_room_messages
				 WHERE room_id = ? AND seq > ?
				 ORDER BY seq ASC
				 LIMIT ?`,
				roomId,
				Math.max(0, sinceSeq),
				safeLimit,
			)
			.toArray();

		return {
			room: this.buildSecretRoomView(room, userId),
			messages: rows.map((r) => this.toSecretRoomMessage(r, cid)),
		};
	}

	async sendSecretRoomMessage(
		input: SendSecretRoomMessageInput,
	): Promise<{ message: SecretRoomMessage; card_message: ConversationMessage; duplicate?: boolean }> {
		this.ensureSchema();
		const conversationId = this.getConversationId(input.conversationId);
		const content = input.content.trim();
		if (!content || content.length > MAX_MESSAGE_LENGTH) {
			throw new Error("invalid_request");
		}

		const room = this.ctx.storage.sql
			.exec<SecretRoomRow>(
				`SELECT room_id, message_id, creator_id, title, expires_at, created_at
				 FROM secret_rooms WHERE room_id = ?`,
				input.roomId,
			)
			.toArray()[0];
		if (!room) throw new Error("secret_room_not_found");

		const members = this.getSecretRoomMembers(input.roomId);
		if (!members.includes(input.senderId)) {
			throw new Error("forbidden");
		}

		const msgRow = this.ctx.storage.sql
			.exec<MessageRow>(
				`SELECT seq, message_id, client_msg_id, sender_id, type, content, metadata_json, created_at
				 FROM messages WHERE message_id = ?`,
				String(room.message_id),
			)
			.toArray()[0];
		if (!msgRow) throw new Error("secret_room_not_found");

		const existing = this.ctx.storage.sql
			.exec<SecretRoomMessageRow>(
				`SELECT seq, room_id, message_id, client_msg_id, sender_id, content, created_at
				 FROM secret_room_messages WHERE client_msg_id = ?`,
				input.clientMsgId,
			)
			.toArray()[0];
		if (existing) {
			if (existing.sender_id !== input.senderId) throw new Error("Message identifier conflict.");
			return {
				message: this.toSecretRoomMessage(existing, conversationId),
				card_message: this.toMessage(msgRow, conversationId, input.senderId),
				duplicate: true,
			};
		}

		const now = Date.now();
		if (now >= Number(room.expires_at)) {
			throw new Error("secret_room_expired");
		}

		const messageId = prefixedId("srm_msg");
		const inserted = this.ctx.storage.sql
			.exec<SecretRoomMessageRow>(
				`INSERT INTO secret_room_messages (room_id, message_id, client_msg_id, sender_id, content, created_at)
				 VALUES (?, ?, ?, ?, ?, ?)
				 RETURNING seq, room_id, message_id, client_msg_id, sender_id, content, created_at`,
				input.roomId,
				messageId,
				input.clientMsgId,
				input.senderId,
				content,
				now,
			)
			.toArray()[0];

		const secretMsg = this.toSecretRoomMessage(inserted, conversationId);
		const memberSet = new Set(members);

		// Deliver secret room events strictly to allowed members only.
		const secretFrame = this.envelope("secret_room.message", secretMsg);
		for (const conn of this.getConnections<ConnState>()) {
			const uid = conn.state?.userId;
			if (!uid || !memberSet.has(uid)) continue;
			conn.send(secretFrame);
			conn.send(this.envelope("message.updated", this.toMessage(msgRow, conversationId, uid)));
		}
		this.ctx.waitUntil(
			notifyOnlineMembers(this.env, conversationId, "secret_room.message", secretMsg, undefined, members),
		);
		this.ctx.waitUntil(
			notifyOnlineMembers(
				this.env,
				conversationId,
				"message.updated",
				this.toMessage(msgRow, conversationId, members[0]),
				undefined,
				members,
			),
		);

		return {
			message: secretMsg,
			card_message: this.toMessage(msgRow, conversationId, input.senderId),
		};
	}

	async appendMessage(input: AppendMessageInput): Promise<ConversationMessage & { duplicate?: boolean }> {
		this.ensureSchema();
		const conversationId = this.getConversationId(input.conversationId);
		const content = input.content.trim();
		if (!content || content.length > MAX_MESSAGE_LENGTH) {
			throw new Error("Invalid message length.");
		}

		const denied = await this.env.DB.prepare(
			`SELECT 1 FROM conversations c LEFT JOIN friendships f ON c.dm_key='dm_human:' || f.pair_key
				 WHERE c.conversation_id=? AND c.type='dm_human' AND COALESCE(f.status, '')<>'accepted'`,
		)
			.bind(conversationId)
			.first();
		if (denied) throw new Error("friend_required");
		const existing = this.ctx.storage.sql
			.exec<MessageRow>(
				`SELECT seq, message_id, client_msg_id, sender_id, type, content, metadata_json, created_at
				 FROM messages WHERE client_msg_id = ?`,
				input.clientMsgId,
			)
			.toArray()[0];

		if (existing) {
			if (existing.sender_id !== input.senderId) throw new Error("Message identifier conflict.");
			return { ...this.toMessage(existing, conversationId), duplicate: true };
		}

		const now = Date.now();
		const messageId = prefixedId("msg");
		const msgType: MessageType = input.type ?? "text";

		const inserted = this.ctx.storage.sql
			.exec<MessageRow>(
				`INSERT INTO messages (message_id, client_msg_id, sender_id, type, content, metadata_json, visible_to_json, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, NULL, ?)
				 RETURNING seq, message_id, client_msg_id, sender_id, type, content, metadata_json, created_at`,
				messageId,
				input.clientMsgId,
				input.senderId,
				msgType,
				content,
				input.metadataJson ?? null,
				now,
			)
			.toArray()[0];

		const message = this.toMessage(inserted, conversationId);
		await this.env.DB.prepare(
			`UPDATE conversations SET latest_seq=?, last_preview=?, last_sender_id=?, updated_at=?
			 WHERE conversation_id=? AND latest_seq < ?`,
		)
			.bind(message.seq, message.content.slice(0, 160), message.sender_id, now, conversationId, message.seq)
			.run();
		this.broadcast(this.envelope("message.created", message));
		this.ctx.waitUntil(notifyOnlineMembers(this.env, conversationId, "message.created", message));
		if (this.env.APNS_KEY_ID) this.ctx.waitUntil(this.notifyAppleDevices(message));

		return message;
	}

	async markRead(
		conversationId: string,
		userId: string,
		lastReadSeq: number,
	): Promise<{ last_read_seq: number }> {
		this.ensureSchema();
		const cid = this.getConversationId(conversationId);
		const latest = this.getLatestSeq();
		const old =
			this.ctx.storage.sql
				.exec<{ last_read_seq: number }>("SELECT last_read_seq FROM read_cursors WHERE user_id=?", userId)
				.toArray()[0]?.last_read_seq ?? 0;
		const clamped = Math.max(old, Math.min(Math.trunc(lastReadSeq), latest));
		if (!Number.isFinite(clamped) || clamped === old) return { last_read_seq: old };
		const now = Date.now();

		this.ctx.storage.sql.exec(
			`INSERT INTO read_cursors (user_id, last_read_seq, updated_at)
			 VALUES (?, ?, ?)
			 ON CONFLICT (user_id) DO UPDATE SET
			   last_read_seq = MAX(read_cursors.last_read_seq, excluded.last_read_seq),
			   updated_at = excluded.updated_at`,
			userId,
			clamped,
			now,
		);

		this.broadcast(
			this.envelope("conversation.read", {
				conversation_id: cid,
				user_id: userId,
				last_read_seq: clamped,
			}),
		);

		await this.env.DB.prepare(
			`UPDATE conversation_members
			 SET last_read_seq = MAX(last_read_seq, ?)
			 WHERE conversation_id = ? AND user_id = ?`,
		)
			.bind(clamped, cid, userId)
			.run();
		const inbox = this.env.USER_INBOX.get(this.env.USER_INBOX.idFromName(userId));
		this.ctx.waitUntil(
			inbox.pushEvent("conversation.read", {
				conversation_id: cid,
				user_id: userId,
				last_read_seq: clamped,
			}),
		);

		return { last_read_seq: clamped };
	}

	private async notifyAppleDevices(message: ConversationMessage): Promise<void> {
		const rows = await this.env.DB.prepare(
			`SELECT u.user_id, u.display_name, c.type, c.title FROM conversation_members m
			 JOIN users u ON m.user_id=u.user_id JOIN conversations c ON c.conversation_id=m.conversation_id
			 WHERE m.conversation_id=? AND m.user_id<>?`,
		)
			.bind(message.conversation_id, message.sender_id)
			.all<{ user_id: string; display_name: string | null; type: string; title: string }>();

		const mentionedIds = new Set<string>();
		let mentionAll = false;
		if (message.metadata_json) {
			try {
				const parsed = JSON.parse(message.metadata_json) as { mentions?: unknown };
				if (Array.isArray(parsed.mentions)) {
					for (const item of parsed.mentions) {
						if (item === "all") mentionAll = true;
						else if (typeof item === "string" && item) mentionedIds.add(item);
					}
				}
			} catch {
				// Ignore malformed metadata JSON.
			}
		}

		const mentions = message.content.toLowerCase().split(/(?:^|\s)@/u).slice(1);
		if (
			!mentionAll &&
			mentions.some((m) =>
				["所有人", "all"].some(
					(token) => m.startsWith(token) && !/^[\p{L}\p{N}_]/u.test(m.slice(token.length)),
				),
			)
		) {
			mentionAll = true;
		}

		for (const peer of rows.results) {
			const name = peer.display_name?.toLowerCase();
			const textMentioned = Boolean(
				name &&
					mentions.some(
						(m) => m.startsWith(name) && !/^[\p{L}\p{N}_]/u.test(m.slice(name.length)),
					),
			);
			if (
				peer.type === "dm_human" ||
				(peer.type === "group" && (mentionAll || mentionedIds.has(peer.user_id) || textMentioned))
			) {
				this.ctx.waitUntil(
					sendApnsPushToUser(this.env, peer.user_id, {
						kind: "message",
						title: peer.title || undefined,
						body: message.content.slice(0, 140),
						threadId: message.conversation_id,
						data: { conversation_id: message.conversation_id, message_id: message.message_id },
					}),
				);
			}
		}
	}

	async onMessage(connection: Connection<ConnState>, raw: WSMessage): Promise<void> {
		if (typeof raw !== "string") return;
		if (raw === "ping") {
			connection.send("pong");
			return;
		}
		const state = connection.state;
		if (!state) {
			connection.close(4401, "Unauthorized");
			return;
		}

		let parsed: WsEnvelope<unknown>;
		try {
			parsed = JSON.parse(raw) as WsEnvelope<unknown>;
		} catch {
			connection.send(this.envelope("error", { code: "invalid_json", message: "Invalid JSON frame." }));
			return;
		}

		try {
			if (parsed.event === "sync.pull") {
				const p = parsed.payload as WsSyncPullPayload;
				const sinceSeq = Math.max(0, Number(p?.since_seq ?? 0));
				const limit = Number(p?.limit ?? 50);
				const messages = this.queryMessages(state.conversationId, sinceSeq, limit, false, state.userId);
				connection.send(
					this.envelope("sync.batch", {
						conversation_id: state.conversationId,
						since_seq: sinceSeq,
						latest_seq: this.getLatestSeq(),
						messages,
					}),
				);
				return;
			}

			if (parsed.event === "message.send") {
				const p = parsed.payload as WsSendMessagePayload;
				if (
					typeof p?.client_msg_id !== "string" ||
					!p.client_msg_id.trim() ||
					p.client_msg_id.length > 128 ||
					(p.metadata_json !== undefined &&
						(typeof p.metadata_json !== "string" || p.metadata_json.length > 4096)) ||
					typeof p.content !== "string" ||
					!["text", "markdown"].includes(p.type ?? "text")
				) {
					connection.send(
						this.envelope("error", {
							code: "invalid_payload",
							message: "client_msg_id and content are required.",
						}),
					);
					return;
				}
				const msg = await this.appendMessage({
					conversationId: state.conversationId,
					clientMsgId: p.client_msg_id.trim(),
					senderId: state.userId,
					type: p.type ?? "text",
					content: p.content,
					metadataJson: p.metadata_json,
				});
				connection.send(
					this.envelope("message.ack", {
						client_msg_id: msg.client_msg_id,
						message_id: msg.message_id,
						seq: msg.seq,
					}),
				);
				return;
			}

			if (parsed.event === "conversation.read") {
				const p = parsed.payload as WsReadCursorPayload;
				await this.markRead(state.conversationId, state.userId, Number(p?.last_read_seq ?? 0));
				return;
			}
		} catch (err) {
			connection.send(
				this.envelope("error", {
					code: err instanceof Error && err.message === "friend_required" ? "friend_required" : "operation_failed",
				}),
			);
		}
	}
}
