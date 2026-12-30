import { type Connection, type ConnectionContext, Server, type WSMessage } from "partyserver";
import type {
	ConversationMessage,
	DrawCardView,
	DrawResultEntry,
	MessageType,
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
}

export interface PickDrawInput {
	conversationId: string;
	drawId: string;
	userId: string;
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

	private toMessage(row: MessageRow, conversationId: string, viewerUserId?: string): ConversationMessage {
		let metadataJson = row.metadata_json ?? undefined;
		if (row.type === "draw") {
			const draw = this.ctx.storage.sql
				.exec<DrawRow>(
					`SELECT draw_id, message_id, creator_id, title, is_public, items_json, total_slots, created_at
					 FROM draws WHERE message_id = ?`,
					String(row.message_id),
				)
				.toArray()[0];
			if (draw) {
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
				base.draw = this.buildDrawView(draw, viewerUserId);
				metadataJson = JSON.stringify(base);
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
		const baseMeta = JSON.stringify({ draw_id: drawId });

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
