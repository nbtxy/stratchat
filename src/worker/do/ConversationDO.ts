import { type Connection, type ConnectionContext, Server, type WSMessage } from "partyserver";
import type {
	ConversationMessage,
	DrawCardView,
	DrawResultEntry,
	HostSessionView,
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
import { buildAgentContext, type AgentSecretRoomContext, type ContextMember } from "../lib/agentContext";
import { callAgentLLM, getAgentTools, resolveAgentModel } from "../lib/agentRuntime";
import { sendApnsPushToUser } from "../lib/apns";
import { prefixedId } from "../lib/crypto";
import {
	getDealerSkill,
	listDealerSkillsSummary,
	OFFICIAL_DEALER_PERSONA_KEY,
} from "../lib/dealerSkills";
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
	sender_type: string;
	type: string;
	content: string;
	metadata_json: string | null;
	created_at: number;
}

export interface AppendMessageInput {
	conversationId: string;
	clientMsgId: string;
	senderId: string;
	senderType?: "user" | "agent";
	type?: MessageType;
	content: string;
	metadataJson?: string;
}

export interface CreateDrawInput {
	conversationId: string;
	clientMsgId: string;
	senderId: string;
	senderType?: "user" | "agent";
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
	senderType?: "user" | "agent";
	title: string;
	options: string[];
	isAnonymous: boolean;
	expectedVoters?: number;
	mentions?: string[];
	agentHopCount?: number;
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
	senderType?: "user" | "agent";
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
	hop?: number;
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

interface HostSessionRow {
	[key: string]: SqlStorageValue;
	session_id: string;
	agent_id: string;
	agent_name: string;
	goal: string;
	skill_id: string | null;
	state_json: string | null;
	observer_user_ids_json: string;
	eliminated_user_ids_json: string;
	last_event_at: number;
	idle_tick_count: number;
	status: string;
	started_at: number;
	updated_at: number;
	expires_at: number;
}

interface HostWaitRow {
	[key: string]: SqlStorageValue;
	wait_id: string;
	session_id: string;
	agent_id: string;
	action_type: string;
	target_user_ids_json: string;
	completed_user_ids_json: string;
	target_ref_id: string | null;
	reason: string;
	timeout_seconds: number;
	fire_at: number;
	remind_count: number;
	max_reminds: number;
	status: string;
	created_at: number;
	updated_at: number;
}

interface PollRow {
	[key: string]: SqlStorageValue;
	poll_id: string;
	message_id: string;
	creator_id: string;
	title: string;
	is_anonymous: number;
	expected_voters: number | null;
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
	private dealerTurnQueue: Promise<void> = Promise.resolve();
	private pendingHostEvents: string[] = [];
	private hostFlushTimer: ReturnType<typeof setTimeout> | null = null;
	private hostFlushPromise: Promise<void> | null = null;
	private hostFlushResolve: (() => void) | null = null;

	private enqueueDealerTurn(fn: () => Promise<void>): Promise<void> {
		const next = this.dealerTurnQueue.then(fn, fn);
		this.dealerTurnQueue = next.catch(() => {});
		return next;
	}

	private clearPendingHostEvents(): void {
		this.pendingHostEvents = [];
		if (this.hostFlushTimer !== null) {
			clearTimeout(this.hostFlushTimer);
			this.hostFlushTimer = null;
		}
		if (this.hostFlushResolve) {
			const res = this.hostFlushResolve;
			this.hostFlushResolve = null;
			this.hostFlushPromise = null;
			res();
		}
	}

	private ensureSchema(): void {
		if (this.schemaReady) return;
		this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));

		this.ctx.storage.sql.exec(`
			CREATE TABLE IF NOT EXISTS messages (
				seq INTEGER PRIMARY KEY AUTOINCREMENT,
				message_id TEXT UNIQUE NOT NULL,
				client_msg_id TEXT UNIQUE NOT NULL,
				sender_id TEXT NOT NULL,
				sender_type TEXT NOT NULL DEFAULT 'user',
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
				expected_voters INTEGER,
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
			CREATE TABLE IF NOT EXISTS agent_host_sessions (
				session_id TEXT PRIMARY KEY,
				agent_id TEXT NOT NULL,
				agent_name TEXT NOT NULL,
				goal TEXT NOT NULL,
				skill_id TEXT,
				state_json TEXT,
				observer_user_ids_json TEXT NOT NULL DEFAULT '[]',
				eliminated_user_ids_json TEXT NOT NULL DEFAULT '[]',
				last_event_at INTEGER NOT NULL DEFAULT 0,
				idle_tick_count INTEGER NOT NULL DEFAULT 0,
				status TEXT NOT NULL DEFAULT 'active',
				started_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL,
				expires_at INTEGER NOT NULL
			);
			CREATE TABLE IF NOT EXISTS agent_host_waits (
				wait_id TEXT PRIMARY KEY,
				session_id TEXT NOT NULL,
				agent_id TEXT NOT NULL,
				action_type TEXT NOT NULL,
				target_user_ids_json TEXT NOT NULL,
				completed_user_ids_json TEXT NOT NULL,
				target_ref_id TEXT,
				reason TEXT NOT NULL,
				timeout_seconds INTEGER NOT NULL DEFAULT 60,
				fire_at INTEGER NOT NULL,
				remind_count INTEGER NOT NULL DEFAULT 0,
				max_reminds INTEGER NOT NULL DEFAULT 2,
				status TEXT NOT NULL DEFAULT 'pending',
				created_at INTEGER NOT NULL,
				updated_at INTEGER NOT NULL
			);
		`);
		const cols = this.ctx.storage.sql
			.exec<{ name: string }>(`PRAGMA table_info(messages)`)
			.toArray();
		if (!cols.some((c) => c.name === "visible_to_json")) {
			this.ctx.storage.sql.exec(`ALTER TABLE messages ADD COLUMN visible_to_json TEXT`);
		}
		if (!cols.some((c) => c.name === "sender_type")) {
			this.ctx.storage.sql.exec(
				`ALTER TABLE messages ADD COLUMN sender_type TEXT NOT NULL DEFAULT 'user'`,
			);
		}
		const hostCols = this.ctx.storage.sql
			.exec<{ name: string }>(`PRAGMA table_info(agent_host_sessions)`)
			.toArray();
		if (!hostCols.some((c) => c.name === "skill_id")) {
			this.ctx.storage.sql.exec(`ALTER TABLE agent_host_sessions ADD COLUMN skill_id TEXT`);
		}
		if (!hostCols.some((c) => c.name === "state_json")) {
			this.ctx.storage.sql.exec(`ALTER TABLE agent_host_sessions ADD COLUMN state_json TEXT`);
		}
		if (!hostCols.some((c) => c.name === "observer_user_ids_json")) {
			this.ctx.storage.sql.exec(
				`ALTER TABLE agent_host_sessions ADD COLUMN observer_user_ids_json TEXT NOT NULL DEFAULT '[]'`,
			);
		}
		if (!hostCols.some((c) => c.name === "eliminated_user_ids_json")) {
			this.ctx.storage.sql.exec(
				`ALTER TABLE agent_host_sessions ADD COLUMN eliminated_user_ids_json TEXT NOT NULL DEFAULT '[]'`,
			);
		}
		if (!hostCols.some((c) => c.name === "last_event_at")) {
			this.ctx.storage.sql.exec(
				`ALTER TABLE agent_host_sessions ADD COLUMN last_event_at INTEGER NOT NULL DEFAULT 0`,
			);
		}
		if (!hostCols.some((c) => c.name === "idle_tick_count")) {
			this.ctx.storage.sql.exec(
				`ALTER TABLE agent_host_sessions ADD COLUMN idle_tick_count INTEGER NOT NULL DEFAULT 0`,
			);
		}
		const pollCols = this.ctx.storage.sql
			.exec<{ name: string }>(`PRAGMA table_info(polls)`)
			.toArray();
		if (!pollCols.some((c) => c.name === "expected_voters")) {
			this.ctx.storage.sql.exec(`ALTER TABLE polls ADD COLUMN expected_voters INTEGER`);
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
		const isObserver = this.isActiveHostObserverForItem(viewerUserId, creatorId, Number(draw.created_at));
		const canSeeAll = isPublic || (Boolean(viewerUserId) && viewerUserId === creatorId) || isObserver;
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
		const creatorId = String(poll.creator_id);
		const isObserver = this.isActiveHostObserverForItem(viewerUserId, creatorId, Number(poll.created_at));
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
		const expectedVoters = Number(poll.expected_voters || 0);
		const isRevealed =
			!isAnonymous || (expectedVoters > 0 ? votes.length >= expectedVoters : myOptionIndex !== null);
		const countsHidden = !isRevealed && viewerUserId !== creatorId && !isObserver;
		const options: PollOptionView[] = optionLabels.map((label, index) => ({
			index,
			label,
			count: countsHidden ? 0 : counts[index],
			voters: isAnonymous ? null : votersByOption[index],
		}));
		return {
			poll_id: String(poll.poll_id),
			creator_id: creatorId,
			title: String(poll.title),
			is_anonymous: isAnonymous,
			counts_hidden: countsHidden ? true : undefined,
			expected_voters: expectedVoters > 0 ? expectedVoters : undefined,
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
		const isMember = Boolean(viewerUserId) && memberIds.includes(viewerUserId!);
		const isObserver =
			!isMember &&
			this.isActiveHostObserverForItem(viewerUserId, String(room.creator_id), Number(room.created_at));
		const canEnter = isMember || isObserver;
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
			read_only: isObserver ? true : undefined,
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
						`SELECT poll_id, message_id, creator_id, title, is_anonymous, expected_voters, options_json, created_at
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
			sender_type: row.sender_type === "agent" ? "agent" : "user",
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
				`SELECT seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at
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
	): Promise<{ latest_seq: number; host: HostSessionView | null; messages: ConversationMessage[] }> {
		this.ensureSchema();
		const cid = this.getConversationId(conversationId);
		return {
			latest_seq: this.getLatestSeq(),
			host: this.getActiveHostView(),
			messages: this.queryMessages(
				cid,
				beforeSeq ?? sinceSeq,
				limit,
				beforeSeq !== undefined,
				viewerUserId,
			),
		};
	}

	private getActiveHostRow(): HostSessionRow | null {
		const now = Date.now();
		const row = this.ctx.storage.sql
			.exec<HostSessionRow>(
				`SELECT session_id, agent_id, agent_name, goal, skill_id, state_json,
				        observer_user_ids_json, eliminated_user_ids_json,
				        last_event_at, idle_tick_count, status, started_at, updated_at, expires_at
				 FROM agent_host_sessions
				 WHERE status = 'active' AND expires_at > ?
				 ORDER BY started_at DESC
				 LIMIT 1`,
				now,
			)
			.toArray()[0];
		return row ?? null;
	}

	private getActiveHostPlayerIds(host: HostSessionRow): string[] {
		const rows = this.ctx.storage.sql
			.exec<{ user_id: string }>(
				`SELECT DISTINCT dr.user_id
				 FROM draw_results dr
				 JOIN draws d ON d.draw_id = dr.draw_id
				 WHERE d.creator_id = ? AND d.created_at >= ?`,
				host.agent_id,
				Number(host.started_at),
			)
			.toArray();
		return rows.map((r) => String(r.user_id));
	}

	private isActiveHostObserverForItem(
		viewerUserId: string | undefined,
		creatorId: string,
		createdAt: number,
	): boolean {
		if (!viewerUserId) return false;
		const host = this.getActiveHostRow();
		if (!host) return false;
		if (String(host.agent_id) !== creatorId || createdAt < Number(host.started_at)) return false;
		const observers = this.parseStringArray(String(host.observer_user_ids_json || "[]"));
		return observers.includes(viewerUserId);
	}

	private pushHostCardsToObserver(
		conversationId: string,
		observerUserId: string,
		host: HostSessionRow,
	): ConversationMessage[] {
		const cardRows = this.ctx.storage.sql
			.exec<MessageRow>(
				`SELECT seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at
				 FROM messages
				 WHERE sender_id = ? AND created_at >= ? AND type IN ('draw', 'poll', 'secret_room')
				 ORDER BY seq ASC`,
				host.agent_id,
				Number(host.started_at),
			)
			.toArray();
		if (cardRows.length === 0) return [];
		const projectedList: ConversationMessage[] = [];
		for (const row of cardRows) {
			const projected = this.toMessage(row, conversationId, observerUserId);
			projectedList.push(projected);
			const frame = this.envelope("message.updated", projected);
			for (const conn of this.getConnections<ConnState>()) {
				if (conn.state?.userId === observerUserId) {
					conn.send(frame);
				}
			}
			this.ctx.waitUntil(
				notifyOnlineMembers(this.env, conversationId, "message.updated", projected, undefined, [
					observerUserId,
				]),
			);
		}
		return projectedList;
	}

	async setHostObserver(
		conversationId: string,
		userId: string,
		enabled: boolean,
	): Promise<{ ok: boolean; host: HostSessionView | null; updated_messages: ConversationMessage[] }> {
		this.ensureSchema();
		const cid = this.getConversationId(conversationId);
		const host = this.getActiveHostRow();
		if (!host) throw new Error("no_active_host");
		if (String(host.agent_id) === userId) throw new Error("forbidden");

		const observers = new Set(this.parseStringArray(String(host.observer_user_ids_json || "[]")));
		const eliminated = new Set(this.parseStringArray(String(host.eliminated_user_ids_json || "[]")));
		const players = this.getActiveHostPlayerIds(host);

		if (enabled) {
			// Only non-players OR already-eliminated players may enter God-View observer mode
			if (players.includes(userId) && !eliminated.has(userId)) {
				throw new Error("forbidden");
			}
			observers.add(userId);
		} else {
			// Once the Dealer has dealt cards or opened secret rooms, observers who had God-View cannot un-observe to join
			const dealtRow = this.ctx.storage.sql
				.exec<{ cnt: number }>(
					`SELECT COUNT(*) AS cnt FROM messages
					 WHERE sender_id = ? AND created_at >= ? AND type IN ('draw', 'secret_room')`,
					host.agent_id,
					Number(host.started_at),
				)
				.toArray()[0];
			if (Number(dealtRow?.cnt ?? 0) > 0 && observers.has(userId)) {
				throw new Error("forbidden");
			}
			observers.delete(userId);
		}

		const now = Date.now();
		this.ctx.storage.sql.exec(
			`UPDATE agent_host_sessions SET observer_user_ids_json = ?, updated_at = ? WHERE session_id = ?`,
			JSON.stringify(Array.from(observers)),
			now,
			host.session_id,
		);
		this.broadcastHostUpdated(cid);
		let updatedMessages: ConversationMessage[] = [];
		if (enabled) {
			const updated = this.getActiveHostRow();
			if (updated) updatedMessages = this.pushHostCardsToObserver(cid, userId, updated);
		}
		return { ok: true, host: this.getActiveHostView(), updated_messages: updatedMessages };
	}

	private summarizePendingWaits(sessionId: string): string | undefined {
		const rows = this.ctx.storage.sql
			.exec<HostWaitRow>(
				`SELECT wait_id, session_id, agent_id, action_type, target_user_ids_json,
				        completed_user_ids_json, target_ref_id, reason, timeout_seconds,
				        fire_at, remind_count, max_reminds, status, created_at, updated_at
				 FROM agent_host_waits
				 WHERE session_id = ? AND status = 'pending'
				 ORDER BY created_at ASC`,
				sessionId,
			)
			.toArray();
		if (rows.length === 0) return undefined;
		return rows
			.map((w) => {
				const targets = this.parseStringArray(String(w.target_user_ids_json));
				const done = new Set(this.parseStringArray(String(w.completed_user_ids_json)));
				const pending = targets.filter((id) => !done.has(id));
				return `- [${w.action_type}] ${w.reason}${w.target_ref_id ? ` (ref:${w.target_ref_id})` : ""}：已完成 ${done.size}/${targets.length}，待完成: ${pending.join(",") || "无"}`;
			})
			.join("\n");
	}

	private getActiveHostView(): HostSessionView | null {
		const row = this.getActiveHostRow();
		if (!row) return null;
		return {
			session_id: String(row.session_id),
			agent_id: String(row.agent_id),
			agent_name: String(row.agent_name),
			goal: String(row.goal),
			started_at: Number(row.started_at),
			expires_at: Number(row.expires_at),
			observer_user_ids: this.parseStringArray(String(row.observer_user_ids_json || "[]")),
			eliminated_user_ids: this.parseStringArray(String(row.eliminated_user_ids_json || "[]")),
			player_user_ids: this.getActiveHostPlayerIds(row),
		};
	}

	async getHostSession(conversationId: string): Promise<{ host: HostSessionView | null }> {
		this.ensureSchema();
		this.getConversationId(conversationId);
		return { host: this.getActiveHostView() };
	}

	private broadcastHostUpdated(conversationId: string): void {
		const payload = { conversation_id: conversationId, host: this.getActiveHostView() };
		this.broadcast(this.envelope("host.updated", payload));
		this.ctx.waitUntil(notifyOnlineMembers(this.env, conversationId, "host.updated", payload));
	}

	async endHostSession(conversationId: string): Promise<{ ok: boolean; host: null }> {
		this.ensureSchema();
		const cid = this.getConversationId(conversationId);
		const now = Date.now();
		this.clearPendingHostEvents();
		this.ctx.storage.sql.exec(
			`UPDATE agent_host_sessions SET status = 'ended', updated_at = ? WHERE status = 'active'`,
			now,
		);
		await this.rescheduleAlarm();
		this.broadcastHostUpdated(cid);
		return { ok: true, host: null };
	}

	private async rescheduleAlarm(): Promise<void> {
		const active = this.getActiveHostRow();
		if (!active) {
			await this.ctx.storage.deleteAlarm();
			return;
		}
		const times: number[] = [Number(active.expires_at)];
		const idleTicks = Number(active.idle_tick_count || 0);
		if (idleTicks < 3) {
			const baseAt = Math.max(Number(active.last_event_at || 0), Number(active.started_at));
			times.push(baseAt + 60_000);
		}
		const earliest = Math.min(...times);
		await this.ctx.storage.setAlarm(Math.max(Date.now() + 1000, earliest));
	}

	async alarm(): Promise<void> {
		this.ensureSchema();
		const conversationId = this.getConversationId();
		const now = Date.now();

		// 1. Expire timed-out host sessions
		const expiredSessions = this.ctx.storage.sql
			.exec<{ session_id: string }>(
				`SELECT session_id FROM agent_host_sessions WHERE status = 'active' AND expires_at <= ?`,
				now,
			)
			.toArray();
		if (expiredSessions.length > 0) {
			this.clearPendingHostEvents();
			this.ctx.storage.sql.exec(
				`UPDATE agent_host_sessions SET status = 'ended', updated_at = ? WHERE status = 'active' AND expires_at <= ?`,
				now,
				now,
			);
			this.broadcastHostUpdated(conversationId);
		}

		// 2. Heartbeat clock tick for active host (fires every 60s of inactivity, up to 3 idle ticks)
		const activeHost = this.getActiveHostRow();
		if (activeHost) {
			const idleTicks = Number(activeHost.idle_tick_count || 0);
			const lastAt = Math.max(Number(activeHost.last_event_at || 0), Number(activeHost.started_at));
			if (idleTicks < 3 && now >= lastAt + 55_000) {
				const nextTick = idleTicks + 1;
				this.ctx.storage.sql.exec(
					`UPDATE agent_host_sessions SET idle_tick_count = ?, last_event_at = ?, updated_at = ? WHERE session_id = ?`,
					nextTick,
					now,
					now,
					activeHost.session_id,
				);
				const finalHint =
					nextTick >= 3
						? "（已连续 3 次无动静，可考虑跳过超时玩家、按默认规则结算，或询问群友是否继续；若不再需要推进请调用 stay_silent）"
						: "";
				await this.wakeHostAgent(
					conversationId,
					activeHost,
					`[时钟心跳 第 ${nextTick}/3 次] 距离上次群内动静已过去约 60 秒。请对照主持记事本检查当前阶段是否有人超时未行动：若在主群等待发言/抽签/投票，请直接 @ 未完成玩家催促；若在天黑密室阶段，务必只用 send_secret_room_message 在对应密室内催促并立即调用 stay_silent 保持主群安静，严禁在主群暴露密室成员！若当前无需催促请调用 stay_silent。${finalHint}`,
				);
			}
		}

		await this.rescheduleAlarm();
	}

	private parseStringArray(raw: string): string[] {
		try {
			const parsed = JSON.parse(raw);
			return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === "string") : [];
		} catch {
			return [];
		}
	}

	private async lookupMemberLabels(conversationId: string, userIds: string[]): Promise<string[]> {
		if (!userIds.length) return [];
		const { results } = await this.env.DB.prepare(
			`SELECT u.user_id, u.display_name FROM conversation_members m
			 JOIN users u ON u.user_id = m.user_id
			 WHERE m.conversation_id = ? AND u.user_id IN (SELECT value FROM json_each(?))`,
		)
			.bind(conversationId, JSON.stringify(userIds))
			.all<{ user_id: string; display_name: string | null }>();
		const map = new Map(results.map((r) => [r.user_id, r.display_name?.trim() || r.user_id]));
		return userIds.map((id) => `${map.get(id) ?? id}(id:${id})`);
	}

	private emitHostEvent(conversationId: string, eventLine: string, debounceMs = 1500): Promise<void> {
		const activeHost = this.getActiveHostRow();
		if (!activeHost) return Promise.resolve();
		const now = Date.now();
		this.ctx.storage.sql.exec(
			`UPDATE agent_host_sessions SET last_event_at = ?, idle_tick_count = 0, updated_at = ? WHERE session_id = ?`,
			now,
			now,
			activeHost.session_id,
		);
		this.ctx.waitUntil(this.rescheduleAlarm());
		this.pendingHostEvents.push(eventLine);

		if (!this.hostFlushPromise) {
			this.hostFlushPromise = new Promise<void>((resolve) => {
				this.hostFlushResolve = resolve;
			});
		}
		if (this.hostFlushTimer !== null) {
			clearTimeout(this.hostFlushTimer);
		}
		this.hostFlushTimer = setTimeout(() => {
			this.hostFlushTimer = null;
			const events = this.pendingHostEvents.splice(0, this.pendingHostEvents.length);
			const resolve = this.hostFlushResolve;
			this.hostFlushResolve = null;
			this.hostFlushPromise = null;
			const freshHost = this.getActiveHostRow();
			if (!freshHost || events.length === 0) {
				resolve?.();
				return;
			}
			const batchNotice =
				`【群事件推送（共 ${events.length} 条）】\n` +
				events.map((e) => `- ${e}`).join("\n") +
				"\n请对照你的主持记事本判断：若本阶段条件已满足请立刻更新记事本并推进下一步；若还在等待其他成员（如投票/抽签未齐）或闲聊无需干预，请直接调用 stay_silent 保持安静。";
			this.wakeHostAgent(conversationId, freshHost, batchNotice).finally(() => {
				resolve?.();
			});
		}, debounceMs);

		return this.hostFlushPromise;
	}

	private async handleHostProgress(
		conversationId: string,
		actionType: "message" | "pick_draw" | "vote_poll" | "secret_room_message",
		actorUserId: string,
		refId?: string,
		options?: { skipImplicitDrawWake?: boolean; textPreview?: string; alreadyTriggeredHost?: boolean },
	): Promise<void> {
		if (options?.alreadyTriggeredHost) return;
		const activeHost = this.getActiveHostRow();
		if (!activeHost || String(activeHost.agent_id) === actorUserId) return;
		const observers = this.parseStringArray(String(activeHost.observer_user_ids_json || "[]"));
		if (observers.includes(actorUserId)) return;

		const [actorLabel] = await this.lookupMemberLabels(conversationId, [actorUserId]);

		if (actionType === "message") {
			const preview = (options?.textPreview || "").replace(/\s+/g, " ").trim().slice(0, 140);
			await this.emitHostEvent(
				conversationId,
				`主群发言：${actorLabel} 说：「${preview || "（发了一条消息）"}」`,
				1200,
			);
			return;
		}

		if (actionType === "pick_draw" && refId) {
			if (options?.skipImplicitDrawWake) return;
			const drawRow = this.ctx.storage.sql
				.exec<{ title: string; total_slots: number }>(
					`SELECT title, total_slots FROM draws WHERE draw_id = ?`,
					refId,
				)
				.toArray()[0];
			const cntRow = this.ctx.storage.sql
				.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM draw_results WHERE draw_id = ?`, refId)
				.toArray()[0];
			const drawn = Number(cntRow?.cnt ?? 0);
			const total = Number(drawRow?.total_slots ?? 0);
			const allDone = total > 0 && drawn >= total;
			await this.emitHostEvent(
				conversationId,
				allDone
					? `抽签完成：抽签卡「${drawRow?.title || refId}」(${refId}) 已全员抽完（${drawn}/${total}）！`
					: `抽签进度：${actorLabel} 抽了「${drawRow?.title || refId}」(${refId})，当前 ${drawn}/${total}`,
				allDone ? 1000 : 2500,
			);
			return;
		}

		if (actionType === "vote_poll" && refId) {
			const pollRow = this.ctx.storage.sql
				.exec<{ title: string }>(`SELECT title FROM polls WHERE poll_id = ?`, refId)
				.toArray()[0];
			const cntRow = this.ctx.storage.sql
				.exec<{ cnt: number }>(`SELECT COUNT(*) AS cnt FROM poll_votes WHERE poll_id = ?`, refId)
				.toArray()[0];
			const totalVotes = Number(cntRow?.cnt ?? 0);
			await this.emitHostEvent(
				conversationId,
				`投票进度：${actorLabel} 在投票「${pollRow?.title || refId}」(${refId}) 完成了投票，当前共 ${totalVotes} 票`,
				2200,
			);
			return;
		}

		if (actionType === "secret_room_message" && refId) {
			const roomRow = this.ctx.storage.sql
				.exec<{ title: string }>(`SELECT title FROM secret_rooms WHERE room_id = ?`, refId)
				.toArray()[0];
			const preview = (options?.textPreview || "").replace(/\s+/g, " ").trim().slice(0, 160);
			await this.emitHostEvent(
				conversationId,
				`密室发言（room_id=${refId}「${roomRow?.title || "密室"}」）：${actorLabel} 回复：「${preview}」`,
				2200,
			);
		}
	}

	private async wakeHostAgent(
		conversationId: string,
		hostSession: HostSessionRow,
		eventNotice: string,
	): Promise<void> {
		await this.enqueueDealerTurn(async () => {
			// Re-read freshest active host session inside serialized turn queue
			const freshHost = this.getActiveHostRow();
			if (!freshHost || String(freshHost.session_id) !== String(hostSession.session_id)) return;
			const latestRow = this.ctx.storage.sql
				.exec<MessageRow>(
					`SELECT seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at
					 FROM messages ORDER BY seq DESC LIMIT 1`,
				)
				.toArray()[0];
			if (!latestRow) return;
			const triggerMessage = this.toMessage(latestRow, conversationId, String(freshHost.agent_id));
			await this.runAgentTurn(conversationId, String(freshHost.agent_id), triggerMessage, 1, {
				isActiveHost: true,
				canStartHosting: false,
				goal: String(freshHost.goal),
				skillId: freshHost.skill_id ? String(freshHost.skill_id) : null,
				stateJson: freshHost.state_json ? String(freshHost.state_json) : null,
				eventNotice,
			});
			const now = Date.now();
			this.ctx.storage.sql.exec(
				`UPDATE agent_host_sessions SET last_event_at = ?, updated_at = ? WHERE session_id = ? AND status = 'active'`,
				now,
				now,
				freshHost.session_id,
			);
			await this.rescheduleAlarm();
		});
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
				 WHERE c.conversation_id=? AND c.type='dm_human' AND c.dm_key LIKE 'dm_human:%' AND COALESCE(f.status, '')<>'accepted'`,
		)
			.bind(conversationId)
			.first();
		if (denied) throw new Error("friend_required");

		const existing = this.ctx.storage.sql
			.exec<MessageRow>(
				`SELECT seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at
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
				`INSERT INTO messages (message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, visible_to_json, created_at)
				 VALUES (?, ?, ?, ?, 'draw', ?, ?, NULL, ?)
				 RETURNING seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at`,
				messageId,
				input.clientMsgId,
				input.senderId,
				input.senderType ?? "user",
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
		// Mentioned agents on a draw card immediately auto-pick without invoking an LLM
		await this.autoPickDrawForMentionedAgents(conversationId, drawId, message);

		return this.toMessage(inserted, conversationId, input.senderId);
	}

	async pickDraw(
		input: PickDrawInput & { skipImplicitDrawWake?: boolean },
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
		if (this.isActiveHostObserverForItem(input.userId, String(draw.creator_id), Number(draw.created_at))) {
			throw new Error("forbidden");
		}
		const msgRow = this.ctx.storage.sql
			.exec<MessageRow>(
				`SELECT seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at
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
		const activeHostForPick = this.getActiveHostRow();
		if (
			activeHostForPick &&
			String(draw.creator_id) === String(activeHostForPick.agent_id) &&
			Number(draw.created_at) >= Number(activeHostForPick.started_at)
		) {
			this.broadcastHostUpdated(conversationId);
		}
		this.ctx.waitUntil(
			this.handleHostProgress(conversationId, "pick_draw", input.userId, input.drawId, {
				skipImplicitDrawWake: input.skipImplicitDrawWake,
			}),
		);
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
				 WHERE c.conversation_id=? AND c.type='dm_human' AND c.dm_key LIKE 'dm_human:%' AND COALESCE(f.status, '')<>'accepted'`,
		)
			.bind(conversationId)
			.first();
		if (denied) throw new Error("friend_required");

		const existing = this.ctx.storage.sql
			.exec<MessageRow>(
				`SELECT seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at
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
		const pollMeta: Record<string, unknown> = { poll_id: pollId };
		if (mentions?.length) pollMeta.mentions = mentions;
		if (typeof input.agentHopCount === "number" && input.agentHopCount > 0) {
			pollMeta.agent_hop_count = input.agentHopCount;
		}
		const baseMeta = JSON.stringify(pollMeta);

		const inserted = this.ctx.storage.sql
			.exec<MessageRow>(
				`INSERT INTO messages (message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, visible_to_json, created_at)
				 VALUES (?, ?, ?, ?, 'poll', ?, ?, NULL, ?)
				 RETURNING seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at`,
				messageId,
				input.clientMsgId,
				input.senderId,
				input.senderType ?? "user",
				content,
				baseMeta,
				now,
			)
			.toArray()[0];

		let expectedVoters: number | null = null;
		if (input.isAnonymous) {
			if (typeof input.expectedVoters === "number" && input.expectedVoters > 0) {
				expectedVoters = Math.trunc(input.expectedVoters);
			} else if (mentions && mentions.length > 0) {
				expectedVoters = mentions.length;
			} else {
				const { results: mRows } = await this.env.DB.prepare(
					`SELECT user_id FROM conversation_members WHERE conversation_id = ?`,
				)
					.bind(conversationId)
					.all<{ user_id: string }>();
				const activeHost = this.getActiveHostRow();
				const excluded = new Set<string>();
				if (activeHost) {
					excluded.add(String(activeHost.agent_id));
					for (const uid of this.parseStringArray(String(activeHost.observer_user_ids_json || "[]"))) {
						excluded.add(uid);
					}
					for (const uid of this.parseStringArray(String(activeHost.eliminated_user_ids_json || "[]"))) {
						excluded.add(uid);
					}
				}
				const eligible = mRows.filter((r) => !excluded.has(r.user_id)).length;
				expectedVoters = Math.max(1, eligible || mRows.length);
			}
		}

		this.ctx.storage.sql.exec(
			`INSERT INTO polls (poll_id, message_id, creator_id, title, is_anonymous, expected_voters, options_json, created_at)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
			pollId,
			messageId,
			input.senderId,
			title,
			input.isAnonymous ? 1 : 0,
			expectedVoters,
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
		if ((input.agentHopCount ?? 0) < 2) {
			this.ctx.waitUntil(this.maybeTriggerAgents(conversationId, message));
		}

		return message;
	}

	async votePoll(
		input: VotePollInput,
	): Promise<{ message: ConversationMessage; already_voted: boolean }> {
		this.ensureSchema();
		const conversationId = this.getConversationId(input.conversationId);
		const poll = this.ctx.storage.sql
			.exec<PollRow>(
				`SELECT poll_id, message_id, creator_id, title, is_anonymous, expected_voters, options_json, created_at
				 FROM polls WHERE poll_id = ?`,
				input.pollId,
			)
			.toArray()[0];
		if (!poll) throw new Error("poll_not_found");
		if (this.isActiveHostObserverForItem(input.userId, String(poll.creator_id), Number(poll.created_at))) {
			throw new Error("forbidden");
		}

		const msgRow = this.ctx.storage.sql
			.exec<MessageRow>(
				`SELECT seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at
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
		this.ctx.waitUntil(this.handleHostProgress(conversationId, "vote_poll", input.userId, input.pollId));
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
				`SELECT seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at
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
				`INSERT INTO messages (message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, visible_to_json, created_at)
				 VALUES (?, ?, ?, ?, 'secret_room', ?, ?, NULL, ?)
				 RETURNING seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at`,
				messageId,
				input.clientMsgId,
				input.senderId,
				input.senderType ?? "user",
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
		const isObserver = this.isActiveHostObserverForItem(
			userId,
			String(room.creator_id),
			Number(room.created_at),
		);
		if (!members.includes(userId) && !isObserver) {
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
				`SELECT seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at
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
		const activeHostForRoom = this.getActiveHostRow();
		const roomObservers =
			activeHostForRoom &&
			String(room.creator_id) === String(activeHostForRoom.agent_id) &&
			Number(room.created_at) >= Number(activeHostForRoom.started_at)
				? this.parseStringArray(String(activeHostForRoom.observer_user_ids_json || "[]"))
				: [];
		const viewerIds = Array.from(new Set([...members, ...roomObservers]));
		const viewerSet = new Set(viewerIds);

		// Deliver secret room events to allowed members and active God-View observers only.
		const secretFrame = this.envelope("secret_room.message", secretMsg);
		for (const conn of this.getConnections<ConnState>()) {
			const uid = conn.state?.userId;
			if (!uid || !viewerSet.has(uid)) continue;
			conn.send(secretFrame);
			conn.send(this.envelope("message.updated", this.toMessage(msgRow, conversationId, uid)));
		}
		this.ctx.waitUntil(
			notifyOnlineMembers(this.env, conversationId, "secret_room.message", secretMsg, undefined, viewerIds),
		);
		this.ctx.waitUntil(
			Promise.allSettled(
				viewerIds.map((uid) =>
					notifyOnlineMembers(
						this.env,
						conversationId,
						"message.updated",
						this.toMessage(msgRow, conversationId, uid),
						undefined,
						[uid],
					),
				),
			),
		);
		this.ctx.waitUntil(
			this.maybeTriggerSecretRoomAgents(conversationId, room, secretMsg, input.hop ?? 0),
		);
		this.ctx.waitUntil(
			this.handleHostProgress(conversationId, "secret_room_message", input.senderId, input.roomId, {
				textPreview: content,
			}),
		);

		return {
			message: secretMsg,
			card_message: this.toMessage(msgRow, conversationId, input.senderId),
		};
	}

	private extractMentionedAgentIds(
		content: string,
		metadataJson: string | undefined,
		agents: Array<{ agent_id: string; name: string }>,
		excludeSenderId: string,
	): string[] {
		const agentIds = new Set(agents.map((a) => a.agent_id));
		const found: string[] = [];
		const seen = new Set<string>();
		const push = (id: string) => {
			if (id !== excludeSenderId && agentIds.has(id) && !seen.has(id)) {
				seen.add(id);
				found.push(id);
			}
		};
		if (metadataJson) {
			try {
				const parsed = JSON.parse(metadataJson) as { mentions?: unknown };
				if (Array.isArray(parsed.mentions)) {
					for (const item of parsed.mentions) {
						if (typeof item === "string") push(item);
					}
				}
			} catch {
				// Ignore malformed metadata
			}
		}
		const chunks = content.toLowerCase().split(/(?:^|[^a-z0-9._-])@/iu).slice(1);
		if (chunks.length) {
			const sortedAgents = [...agents].sort((a, b) => b.name.trim().length - a.name.trim().length);
			for (const agent of sortedAgents) {
				const name = agent.name.trim().toLowerCase();
				if (!name) continue;
				const endsWithAsciiWord = /[a-z0-9_]$/i.test(name);
				const matched = chunks.some((m) => {
					if (!m.startsWith(name)) return false;
					if (!endsWithAsciiWord) return true;
					return !/^[a-z0-9_]/i.test(m.slice(name.length));
				});
				if (matched) {
					push(agent.agent_id);
				}
			}
		}
		return found;
	}

	private loadCandidateMessagesForAgent(
		conversationId: string,
		triggerMessage: ConversationMessage,
		agentId: string,
	): ConversationMessage[] {
		const recentRows = this.ctx.storage.sql
			.exec<MessageRow>(
				`SELECT seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at
				 FROM messages
				 WHERE seq <= ?
				 ORDER BY seq DESC
				 LIMIT 120`,
				triggerMessage.seq,
			)
			.toArray();
		recentRows.reverse();
		const byId = new Map<string, ConversationMessage>();
		for (const row of recentRows) {
			const msg = this.toMessage(row, conversationId, agentId);
			byId.set(msg.message_id, msg);
		}
		// Ensure full reply_to ancestor chain is loaded even if older than 120 messages
		let cur: ConversationMessage | undefined = byId.get(triggerMessage.message_id) ?? triggerMessage;
		for (let step = 0; step < 10 && cur; step++) {
			let parentId = "";
			if (cur.metadata_json) {
				try {
					const parsed = JSON.parse(cur.metadata_json) as { reply_to?: unknown };
					if (typeof parsed.reply_to === "string") parentId = parsed.reply_to;
				} catch {
					// ignore
				}
			}
			if (!parentId) break;
			if (!byId.has(parentId)) {
				const row = this.ctx.storage.sql
					.exec<MessageRow>(
						`SELECT seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at
						 FROM messages WHERE message_id = ?`,
						parentId,
					)
					.toArray()[0];
				if (!row) break;
				byId.set(parentId, this.toMessage(row, conversationId, agentId));
			}
			cur = byId.get(parentId);
		}
		return Array.from(byId.values()).sort((a, b) => a.seq - b.seq);
	}

	private loadAgentSecretRooms(conversationId: string, agentId: string): AgentSecretRoomContext[] {
		const roomRows = this.ctx.storage.sql
			.exec<SecretRoomRow>(
				`SELECT r.room_id, r.message_id, r.creator_id, r.title, r.expires_at, r.created_at
				 FROM secret_rooms r
				 JOIN secret_room_members m ON m.room_id = r.room_id
				 WHERE m.user_id = ?
				 ORDER BY r.created_at DESC
				 LIMIT 6`,
				agentId,
			)
			.toArray();
		return roomRows.map((roomRow) => {
			const msgRows = this.ctx.storage.sql
				.exec<SecretRoomMessageRow>(
					`SELECT seq, room_id, message_id, client_msg_id, sender_id, content, created_at
					 FROM secret_room_messages
					 WHERE room_id = ?
					 ORDER BY seq DESC
					 LIMIT 20`,
					roomRow.room_id,
				)
				.toArray();
			msgRows.reverse();
			return {
				room: this.buildSecretRoomView(roomRow, agentId),
				messages: msgRows.map((r) => this.toSecretRoomMessage(r, conversationId)),
			};
		});
	}

	private async maybeTriggerAgents(
		conversationId: string,
		triggerMessage: ConversationMessage,
	): Promise<boolean> {
		this.ensureSchema();
		let hop = 0;
		let replyToId = "";
		if (triggerMessage.metadata_json) {
			try {
				const parsed = JSON.parse(triggerMessage.metadata_json) as {
					agent_hop_count?: unknown;
					reply_to?: unknown;
				};
				if (typeof parsed.agent_hop_count === "number" && Number.isFinite(parsed.agent_hop_count)) {
					hop = Math.max(0, Math.trunc(parsed.agent_hop_count));
				}
				if (typeof parsed.reply_to === "string") replyToId = parsed.reply_to;
			} catch {
				// ignore
			}
		}

		// Hard stop: agents triggered by another agent (hop >= 2) cannot trigger further agents.
		if (hop >= 2) return false;

		const conv = await this.env.DB.prepare(
			`SELECT type, title, dm_key FROM conversations WHERE conversation_id = ?`,
		)
			.bind(conversationId)
			.first<{ type: string; title: string | null; dm_key: string | null }>();
		const effectiveType = conv?.dm_key?.startsWith("dm_agent:") ? "dm_agent" : conv?.type;
		if (!conv || (effectiveType !== "group" && effectiveType !== "dm_agent")) return false;

		const { results: memberRows } = await this.env.DB.prepare(
			`SELECT u.user_id, u.display_name, u.principal_type, a.persona_key, a.system_prompt
			 FROM conversation_members m
			 JOIN users u ON u.user_id = m.user_id
			 LEFT JOIN agents a ON a.agent_id = u.user_id
			 WHERE m.conversation_id = ?`,
		)
			.bind(conversationId)
			.all<{
				user_id: string;
				display_name: string | null;
				principal_type: string;
				persona_key: string | null;
				system_prompt: string | null;
			}>();

		const agentRows = memberRows
			.filter((m) => m.principal_type === "agent" && m.system_prompt)
			.map((m) => ({
				agent_id: m.user_id,
				name: m.display_name?.trim() || "Agent",
				persona_key: m.persona_key || "",
				system_prompt: m.system_prompt!,
			}));
		if (agentRows.length === 0) return false;

		let targetIds: string[] = [];
		if (effectiveType === "dm_agent") {
			if (triggerMessage.sender_type === "agent") return false;
			targetIds = agentRows.map((a) => a.agent_id).slice(0, 1);
		} else {
			const mentioned = this.extractMentionedAgentIds(
				triggerMessage.content,
				triggerMessage.metadata_json,
				agentRows,
				triggerMessage.sender_id,
			);
			const set = new Set<string>(mentioned);
			if (replyToId) {
				const parent = this.ctx.storage.sql
					.exec<{ sender_id: string; sender_type: string }>(
						`SELECT sender_id, sender_type FROM messages WHERE message_id = ?`,
						replyToId,
					)
					.toArray()[0];
				if (
					parent &&
					parent.sender_type === "agent" &&
					parent.sender_id !== triggerMessage.sender_id &&
					agentRows.some((a) => a.agent_id === parent.sender_id)
				) {
					set.add(parent.sender_id);
				}
			}
			const cap = triggerMessage.type === "poll" ? 6 : hop === 0 ? 3 : 2;
			targetIds = Array.from(set).slice(0, cap);
		}

		if (targetIds.length === 0) return false;
		console.log("agent_trigger", { conversationId, targetIds, hop, type: triggerMessage.type });
		const nextHop = hop + 1;
		const activeHostBefore = this.getActiveHostRow();
		const triggeredActiveHost = Boolean(
			activeHostBefore && targetIds.includes(String(activeHostBefore.agent_id)),
		);
		const pollEventNotice =
			triggerMessage.type === "poll"
				? "群里发起了一张投票卡片并 @ 了你。请结合当前群聊上下文（以及你掌握的所有信息）自主判断最合理的选项，立即调用 vote_poll 完成投票，然后简短回应或说明你的判断。"
				: undefined;

		await Promise.allSettled(
			targetIds.map(async (agentId) => {
				const targetAgent = agentRows.find((a) => a.agent_id === agentId);
				const isDealer = targetAgent?.persona_key === OFFICIAL_DEALER_PERSONA_KEY;
				const runOne = async () => {
					try {
						const freshHost = this.getActiveHostRow();
						const isActiveHost = Boolean(freshHost && String(freshHost.agent_id) === agentId);
						// Only the official Game Dealer triggered by a human user (nextHop === 1) in a group can start hosting.
						const canStartHosting =
							isDealer &&
							effectiveType === "group" &&
							nextHop === 1 &&
							!freshHost &&
							triggerMessage.type !== "poll";
						await this.runAgentTurn(conversationId, agentId, triggerMessage, nextHop, {
							isActiveHost,
							canStartHosting,
							goal: isActiveHost ? String(freshHost!.goal) : undefined,
							skillId: isActiveHost && freshHost!.skill_id ? String(freshHost!.skill_id) : null,
							stateJson: isActiveHost && freshHost!.state_json ? String(freshHost!.state_json) : null,
							eventNotice: pollEventNotice,
						});
					} catch (err) {
						console.error("agent_turn_error", { conversationId, agentId, isDealer, err });
					}
				};
				if (isDealer) {
					await this.enqueueDealerTurn(runOne);
				} else {
					await runOne();
				}
			}),
		);
		return triggeredActiveHost;
	}

	private async autoPickDrawForMentionedAgents(
		conversationId: string,
		drawId: string,
		drawMessage: ConversationMessage,
	): Promise<string[]> {
		const { results: agentRows } = await this.env.DB.prepare(
			`SELECT u.user_id AS agent_id, COALESCE(u.display_name, u.user_id) AS name
			 FROM conversation_members m
			 JOIN users u ON u.user_id = m.user_id
			 WHERE m.conversation_id = ? AND u.principal_type = 'agent'`,
		)
			.bind(conversationId)
			.all<{ agent_id: string; name: string }>();
		if (!agentRows.length) return [];

		const activeHost = this.getActiveHostRow();
		const observerSet = new Set(
			activeHost ? this.parseStringArray(String(activeHost.observer_user_ids_json || "[]")) : [],
		);
		const targetIds = this.extractMentionedAgentIds(
			drawMessage.content,
			drawMessage.metadata_json,
			agentRows,
			drawMessage.sender_id,
		).filter((id) => !observerSet.has(id));
		if (!targetIds.length) return [];

		const picked: string[] = [];
		for (const targetAgentId of targetIds) {
			try {
				await this.pickDraw({
					conversationId,
					drawId,
					userId: targetAgentId,
					skipImplicitDrawWake: true,
				});
				picked.push(targetAgentId);
			} catch (err) {
				// Stop gracefully if slots are exhausted
				console.warn("agent_auto_pick_draw_skipped", {
					drawId,
					targetAgentId,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
		return picked;
	}

	private async runAgentTurn(
		conversationId: string,
		agentId: string,
		triggerMessage: ConversationMessage,
		nextHop: number,
		hostContext: {
			isActiveHost: boolean;
			canStartHosting: boolean;
			goal?: string;
			skillId?: string | null;
			stateJson?: string | null;
			pendingWaitsSummary?: string;
			eventNotice?: string;
			secretRoomOnlyId?: string;
		},
	): Promise<void> {
		const conv = await this.env.DB.prepare(
			`SELECT type, title, dm_key FROM conversations WHERE conversation_id = ?`,
		)
			.bind(conversationId)
			.first<{ type: string; title: string | null; dm_key: string | null }>();
		const effectiveType = conv?.dm_key?.startsWith("dm_agent:") ? "dm_agent" : conv?.type;
		if (!conv || (effectiveType !== "group" && effectiveType !== "dm_agent")) return;

		const { results: memberRows } = await this.env.DB.prepare(
			`SELECT u.user_id, u.display_name, u.principal_type, a.persona_key, a.system_prompt
			 FROM conversation_members m
			 JOIN users u ON u.user_id = m.user_id
			 LEFT JOIN agents a ON a.agent_id = u.user_id
			 WHERE m.conversation_id = ?`,
		)
			.bind(conversationId)
			.all<{
				user_id: string;
				display_name: string | null;
				principal_type: string;
				persona_key: string | null;
				system_prompt: string | null;
			}>();

		const agentRows = memberRows
			.filter((m) => m.principal_type === "agent" && m.system_prompt)
			.map((m) => ({
				agent_id: m.user_id,
				name: m.display_name?.trim() || "Agent",
				persona_key: m.persona_key || "",
				system_prompt: m.system_prompt!,
			}));
		const agent = agentRows.find((a) => a.agent_id === agentId);
		if (!agent) return;

		const isDealer = agent.persona_key === OFFICIAL_DEALER_PERSONA_KEY;
		const contextMembers: ContextMember[] = memberRows.map((m) => ({
			user_id: m.user_id,
			display_name: m.display_name,
			principal_type: m.principal_type || "user",
		}));
		const candidates = this.loadCandidateMessagesForAgent(conversationId, triggerMessage, agentId);
		const secretRooms =
			effectiveType === "group" ? this.loadAgentSecretRooms(conversationId, agentId) : [];
		const loadedSkill = isDealer ? getDealerSkill(hostContext.skillId) : null;
		const activeHostForContext = isDealer ? this.getActiveHostRow() : null;
		const observerIdsForContext = activeHostForContext
			? this.parseStringArray(String(activeHostForContext.observer_user_ids_json || "[]"))
			: [];
		const observerNamesForContext = observerIdsForContext.map((uid) => {
			const m = contextMembers.find((item) => item.user_id === uid);
			return `${m?.display_name?.trim() || uid}(id:${uid})`;
		});
		const llmMessages = buildAgentContext({
			agentId,
			agentName: agent.name,
			personaPrompt: agent.system_prompt,
			conversationType: effectiveType,
			groupTitle: conv.title,
			members: contextMembers,
			candidates,
			triggerMessage,
			hop: nextHop,
			isDealer,
			secretRooms,
			hostContext: {
				...hostContext,
				skillInstructions: loadedSkill?.instructions ?? null,
				availableSkillsSummary: isDealer ? listDealerSkillsSummary() : undefined,
				observerNames: observerNamesForContext.length ? observerNamesForContext : undefined,
			},
		});

		const tools = getAgentTools(effectiveType === "group", {
			isDealer,
			canStartHosting: isDealer && hostContext.canStartHosting,
			isActiveHost: isDealer && hostContext.isActiveHost,
		});
		let createdDrawsThisTurn = 0;
		let createdPollsThisTurn = 0;
		let createdSecretRoomsThisTurn = 0;
		let startedHostingThisTurn = false;
		let endedHostingSummary = "";
		const sentSecretRoomsThisTurn = new Set<string>();
		const postDealerIntroIfProvided = async (rawIntro: unknown): Promise<boolean> => {
			if (typeof rawIntro !== "string") return false;
			const intro = rawIntro.trim();
			if (!intro) return false;
			await this.appendMessage({
				conversationId,
				clientMsgId: prefixedId("agt_intro"),
				senderId: agentId,
				senderType: "agent",
				type: "markdown",
				content: intro,
				metadataJson: JSON.stringify({ agent_hop_count: nextHop }),
			});
			return true;
		};
		const resolveMemberId = (raw: string): string | null => {
			const trimmed = raw.trim();
			if (!trimmed) return null;
			if (contextMembers.some((m) => m.user_id === trimmed)) return trimmed;
			const byName = contextMembers.find(
				(m) => m.display_name?.trim().toLowerCase() === trimmed.replace(/^@/, "").toLowerCase(),
			);
			return byName?.user_id ?? null;
		};

		const reply = await callAgentLLM(this.env, llmMessages, {
			model: resolveAgentModel(this.env, isDealer),
			tools,
			maxRounds: isDealer && (hostContext.isActiveHost || hostContext.canStartHosting) ? 8 : 4,
			executeTool: async (name, args) => {
				if (name === "start_hosting" && effectiveType === "group") {
					if (!isDealer || !hostContext.canStartHosting) {
						return { ok: false, error: "hosting_not_allowed" };
					}
					const existing = this.getActiveHostRow();
					if (existing) {
						return {
							ok: false,
							error: "host_already_active",
							active_host: existing.agent_name,
						};
					}
					const goal = String(args.goal ?? "").trim().slice(0, 80) || "群活动";
					const skill = getDealerSkill(typeof args.skill_id === "string" ? args.skill_id.trim() : null);
					const maxMins = Math.max(5, Math.min(240, Math.trunc(Number(args.max_duration_minutes) || 120)));
					const now = Date.now();
					const sessionId = prefixedId("hst");
					const expiresAt = now + maxMins * 60 * 1000;
					this.ctx.storage.sql.exec(
						`INSERT INTO agent_host_sessions (session_id, agent_id, agent_name, goal, skill_id, state_json, last_event_at, idle_tick_count, status, started_at, updated_at, expires_at)
						 VALUES (?, ?, ?, ?, ?, NULL, ?, 0, 'active', ?, ?, ?)`,
						sessionId,
						agentId,
						agent.name,
						goal,
						skill?.id ?? null,
						now,
						now,
						now,
						expiresAt,
					);
					startedHostingThisTurn = true;
					await this.rescheduleAlarm();
					this.broadcastHostUpdated(conversationId);
					const otherMembers = contextMembers
						.filter((m) => m.user_id !== agentId)
						.map((m) => ({
							user_id: m.user_id,
							name: m.display_name?.trim() || m.user_id,
							type: m.principal_type === "agent" ? "agent" : "human",
						}));
					return {
						ok: true,
						session_id: sessionId,
						goal,
						skill_id: skill?.id ?? null,
						skill_instructions: skill?.instructions ?? undefined,
						expires_at: expiresAt,
						participants: otherMembers,
						next_step:
							"主持模式已开启。请立刻按规则推进第一步（如发不公示抽签卡、保存初始记事本 update_host_state、调用 set_step_wait 监听进度），最后在群里发清晰的主持开场白。",
					};
				}
				if (name === "load_game_skill" && effectiveType === "group") {
					if (!isDealer) return { ok: false, error: "dealer_only" };
					const active = this.getActiveHostRow();
					if (!active || String(active.agent_id) !== agentId) {
						return { ok: false, error: "not_active_host" };
					}
					const skill = getDealerSkill(String(args.skill_id ?? "").trim());
					if (!skill) return { ok: false, error: "unknown_skill" };
					this.ctx.storage.sql.exec(
						`UPDATE agent_host_sessions SET skill_id = ?, updated_at = ? WHERE session_id = ?`,
						skill.id,
						Date.now(),
						active.session_id,
					);
					return { ok: true, skill_id: skill.id, instructions: skill.instructions };
				}
				if (name === "update_host_state" && effectiveType === "group") {
					if (!isDealer) return { ok: false, error: "dealer_only" };
					const active = this.getActiveHostRow();
					if (!active || String(active.agent_id) !== agentId) {
						return { ok: false, error: "not_active_host" };
					}
					const rawState = args.state;
					if (!rawState || typeof rawState !== "object" || Array.isArray(rawState)) {
						return { ok: false, error: "invalid_state" };
					}
					const serialized = JSON.stringify(rawState);
					if (serialized.length > 8000) {
						return { ok: false, error: "state_too_large" };
					}
					const now = Date.now();
					// Auto-sync eliminated players (players with alive === false) so they unlock God-View observer mode
					const eliminated = new Set(
						this.parseStringArray(String(active.eliminated_user_ids_json || "[]")),
					);
					const prevElimCount = eliminated.size;
					const stateObj = rawState as { players?: unknown };
					if (Array.isArray(stateObj.players)) {
						for (const p of stateObj.players) {
							if (p && typeof p === "object" && (p as { alive?: unknown }).alive === false) {
								const rawUid =
									typeof (p as { user_id?: unknown }).user_id === "string"
										? (p as { user_id: string }).user_id
										: typeof (p as { name?: unknown }).name === "string"
											? (p as { name: string }).name
											: "";
								const resolved = resolveMemberId(rawUid);
								if (resolved && resolved !== agentId) eliminated.add(resolved);
							}
						}
					}
					this.ctx.storage.sql.exec(
						`UPDATE agent_host_sessions
						 SET state_json = ?, eliminated_user_ids_json = ?, updated_at = ?
						 WHERE session_id = ?`,
						serialized,
						JSON.stringify(Array.from(eliminated)),
						now,
						active.session_id,
					);
					if (eliminated.size !== prevElimCount) {
						this.broadcastHostUpdated(conversationId);
					}
					return { ok: true, saved_bytes: serialized.length, eliminated_count: eliminated.size };
				}
				if (name === "set_game_observers" && effectiveType === "group") {
					if (!isDealer) return { ok: false, error: "dealer_only" };
					const active = this.getActiveHostRow();
					if (!active || String(active.agent_id) !== agentId) {
						return { ok: false, error: "not_active_host" };
					}
					const observers = new Set(
						this.parseStringArray(String(active.observer_user_ids_json || "[]")),
					);
					const eliminated = new Set(
						this.parseStringArray(String(active.eliminated_user_ids_json || "[]")),
					);
					const rawAddObs = Array.isArray(args.add_observer_ids)
						? args.add_observer_ids.map((v) => String(v))
						: [];
					const rawElim = Array.isArray(args.eliminated_user_ids)
						? args.eliminated_user_ids.map((v) => String(v))
						: [];
					const newlyAddedObs: string[] = [];
					for (const raw of rawElim) {
						const uid = resolveMemberId(raw);
						if (uid && uid !== agentId) eliminated.add(uid);
					}
					const players = this.getActiveHostPlayerIds(active);
					for (const raw of rawAddObs) {
						const uid = resolveMemberId(raw);
						if (!uid || uid === agentId) continue;
						if (players.includes(uid) && !eliminated.has(uid)) continue;
						if (!observers.has(uid)) {
							observers.add(uid);
							newlyAddedObs.push(uid);
						}
					}
					this.ctx.storage.sql.exec(
						`UPDATE agent_host_sessions
						 SET observer_user_ids_json = ?, eliminated_user_ids_json = ?, updated_at = ?
						 WHERE session_id = ?`,
						JSON.stringify(Array.from(observers)),
						JSON.stringify(Array.from(eliminated)),
						Date.now(),
						active.session_id,
					);
					this.broadcastHostUpdated(conversationId);
					const updated = this.getActiveHostRow();
					if (updated) {
						for (const uid of newlyAddedObs) {
							this.pushHostCardsToObserver(conversationId, uid, updated);
						}
					}
					return {
						ok: true,
						observer_count: observers.size,
						eliminated_count: eliminated.size,
					};
				}
				if (name === "stay_silent" && effectiveType === "group") {
					return { ok: true, silent: true, reason: String(args.reason ?? "") };
				}
				if (name === "end_hosting" && effectiveType === "group") {
					const active = this.getActiveHostRow();
					if (!active || String(active.agent_id) !== agentId) {
						return { ok: false, error: "not_active_host" };
					}
					endedHostingSummary = String(args.summary ?? "").trim();
					await this.endHostSession(conversationId);
					return {
						ok: true,
						next_step:
							"主持已结束。请务必在接下来的主群回复中完整公布：1）获胜阵营与获胜原因；2）全员身份/底牌复盘清单（切勿静默结束）。",
					};
				}
				if (name === "pick_draw") {
					const drawId = String(args.draw_id ?? "").trim();
					const picked = await this.pickDraw({
						conversationId,
						drawId,
						userId: agentId,
					});
					let myResult: unknown = null;
					if (picked.message.metadata_json) {
						try {
							const parsed = JSON.parse(picked.message.metadata_json) as {
								draw?: { my_result?: unknown };
							};
							myResult = parsed.draw?.my_result ?? null;
						} catch {
							// ignore
						}
					}
					return { ok: true, already_drawn: picked.already_drawn, my_result: myResult };
				}
				if (name === "vote_poll") {
					const pollId = String(args.poll_id ?? "").trim();
					const optionIndex = Number(args.option_index);
					const voted = await this.votePoll({
						conversationId,
						pollId,
						userId: agentId,
						optionIndex,
					});
					return { ok: true, already_voted: voted.already_voted, option_index: optionIndex };
				}
				if (name === "create_draw") {
					if (!isDealer) return { ok: false, error: "dealer_only" };
					if (createdDrawsThisTurn >= 1) {
						return { ok: false, error: "card_limit_per_turn" };
					}
					let title = String(args.title ?? "").trim();
					const items = Array.isArray(args.items)
						? args.items.map((v) => String(v).trim()).filter(Boolean)
						: [];
					const isPublic = Boolean(args.is_public);
					const rawMentionIds = Array.isArray(args.mention_user_ids)
						? args.mention_user_ids.map((v) => String(v))
						: [];
					const mentionSet = new Set<string>(
						rawMentionIds
							.map(resolveMemberId)
							.filter((v): v is string => Boolean(v) && v !== agentId),
					);
					for (const m of contextMembers) {
						if (m.user_id === agentId) continue;
						const mName = m.display_name?.trim();
						if (mName && title.toLowerCase().includes(`@${mName.toLowerCase()}`)) {
							mentionSet.add(m.user_id);
						}
					}
					// Ensure explicitly mentioned members are visibly @-tagged in the title if space allows
					for (const uid of mentionSet) {
						const m = contextMembers.find((item) => item.user_id === uid);
						const mName = m?.display_name?.trim();
						if (mName && !title.toLowerCase().includes(`@${mName.toLowerCase()}`)) {
							const nextTitle = `${title} @${mName}`.trim();
							if (nextTitle.length <= 80) title = nextTitle;
						}
					}
					const mentions = Array.from(mentionSet);
					const introSent = await postDealerIntroIfProvided(args.intro_message);
					const created = await this.createDraw({
						conversationId,
						clientMsgId: prefixedId("agt_drw"),
						senderId: agentId,
						senderType: "agent",
						title,
						items,
						isPublic,
						mentions: mentions.length ? mentions : undefined,
					});
					createdDrawsThisTurn++;
					let drawId = "";
					let drawnCount = 0;
					let totalSlots = items.length;
					let drawResults: Array<{ user_id: string; name: string; label: string }> = [];
					if (created.metadata_json) {
						try {
							const parsed = JSON.parse(created.metadata_json) as {
								draw?: {
									draw_id?: string;
									drawn_count?: number;
									total_slots?: number;
									results?: Array<{ user_id: string; label: string }>;
								};
							};
							drawId = parsed.draw?.draw_id ?? "";
							drawnCount = parsed.draw?.drawn_count ?? 0;
							totalSlots = parsed.draw?.total_slots ?? items.length;
							if (Array.isArray(parsed.draw?.results)) {
								drawResults = parsed.draw.results.map((r) => {
									const m = contextMembers.find((cm) => cm.user_id === r.user_id);
									return {
										user_id: r.user_id,
										name: m?.display_name?.trim() || r.user_id,
										label: r.label,
									};
								});
							}
						} catch {
							// ignore
						}
					}
					const allDrawn = drawnCount >= totalSlots && totalSlots > 0;
					return {
						ok: true,
						message_id: created.message_id,
						draw_id: drawId,
						auto_picked_count: drawnCount,
						total_slots: totalSlots,
						all_drawn: allDrawn,
						results: drawResults,
						intro_sent: introSent,
						next_step: allDrawn
							? "所有玩家均已自动抽签完毕（results 已在上方完整返回）。请不要再等 pick_draw，立刻调用 update_host_state 记录全员身份/底牌，并直接在本回合推进下一步（例如创建第1夜密室、发密室指令）！"
							: introSent
								? "说明文案与抽签卡片已按顺序发出。若无需补充其他内容，请直接调用 stay_silent 等待玩家抽签。"
								: undefined,
					};
				}
				if (name === "create_poll") {
					if (!isDealer) return { ok: false, error: "dealer_only" };
					if (createdPollsThisTurn >= 1) {
						return { ok: false, error: "card_limit_per_turn" };
					}
					let title = String(args.title ?? "").trim();
					const options = Array.isArray(args.options)
						? args.options.map((v) => String(v).trim()).filter(Boolean)
						: [];
					const isAnonymous = Boolean(args.is_anonymous);
					const expectedVoters =
						typeof args.expected_voters === "number" && Number.isFinite(args.expected_voters) && args.expected_voters > 0
							? Math.trunc(args.expected_voters)
							: undefined;
					const rawMentionIds = Array.isArray(args.mention_user_ids)
						? args.mention_user_ids.map((v) => String(v))
						: [];
					const mentionSet = new Set<string>(
						rawMentionIds
							.map(resolveMemberId)
							.filter((v): v is string => Boolean(v) && v !== agentId),
					);
					for (const m of contextMembers) {
						if (m.user_id === agentId) continue;
						const mName = m.display_name?.trim();
						if (mName && title.toLowerCase().includes(`@${mName.toLowerCase()}`)) {
							mentionSet.add(m.user_id);
						}
					}
					for (const uid of mentionSet) {
						const m = contextMembers.find((item) => item.user_id === uid);
						const mName = m?.display_name?.trim();
						if (mName && !title.toLowerCase().includes(`@${mName.toLowerCase()}`)) {
							const nextTitle = `${title} @${mName}`.trim();
							if (nextTitle.length <= 80) title = nextTitle;
						}
					}
					const mentions = Array.from(mentionSet);
					const introSent = await postDealerIntroIfProvided(args.intro_message);
					const created = await this.createPoll({
						conversationId,
						clientMsgId: prefixedId("agt_pol"),
						senderId: agentId,
						senderType: "agent",
						title,
						options,
						isAnonymous,
						expectedVoters,
						mentions: mentions.length ? mentions : undefined,
						agentHopCount: nextHop,
					});
					createdPollsThisTurn++;
					let pollId = "";
					if (created.metadata_json) {
						try {
							pollId = (JSON.parse(created.metadata_json) as { poll?: { poll_id?: string } }).poll?.poll_id ?? "";
						} catch {
							// ignore
						}
					}
					return {
						ok: true,
						message_id: created.message_id,
						poll_id: pollId,
						intro_sent: introSent,
						next_step: introSent
							? "说明文案与投票卡片已按顺序发出。若无需补充其他内容，请直接调用 stay_silent 等待玩家投票。"
							: undefined,
					};
				}
				if (name === "create_secret_room" && effectiveType === "group") {
					if (!isDealer) return { ok: false, error: "dealer_only" };
					const activeForRoomLimit = this.getActiveHostRow();
					const maxSecretRoomsPerTurn =
						String(activeForRoomLimit?.skill_id || "") === "avalon" ? 3 : 1;
					if (createdSecretRoomsThisTurn >= maxSecretRoomsPerTurn) {
						return { ok: false, error: "card_limit_per_turn" };
					}
					const title = String(args.title ?? "").trim();
					const existingRoom = this.ctx.storage.sql
						.exec<{ room_id: string }>(
							`SELECT room_id FROM secret_rooms WHERE title = ? AND expires_at > ? ORDER BY created_at DESC LIMIT 1`,
							title,
							Date.now(),
						)
						.toArray()[0];
					if (existingRoom) {
						return {
							ok: false,
							error: "duplicate_secret_room_title",
							existing_room_id: String(existingRoom.room_id),
							note: "同名有效神秘小群已存在，请直接使用 existing_room_id 发消息或推进下一阶段，不要重复创建。",
						};
					}
					const rawIds = Array.isArray(args.member_user_ids)
						? args.member_user_ids.map((v) => String(v))
						: [];
					const resolvedIds = Array.from(
						new Set([
							agentId,
							...rawIds.map(resolveMemberId).filter((v): v is string => Boolean(v)),
						]),
					);
					const durationMinutes = Math.max(
						1,
						Math.min(1440, Math.trunc(Number(args.duration_minutes) || 15)),
					);
					const introSent = await postDealerIntroIfProvided(args.intro_message);
					const created = await this.createSecretRoom({
						conversationId,
						clientMsgId: prefixedId("agt_srm"),
						senderId: agentId,
						senderType: "agent",
						title,
						memberUserIds: resolvedIds,
						durationMinutes,
					});
					createdSecretRoomsThisTurn++;
					let roomId = "";
					if (created.metadata_json) {
						try {
							roomId = (JSON.parse(created.metadata_json) as { secret_room?: { room_id?: string } }).secret_room?.room_id ?? "";
						} catch {
							// ignore
						}
					}
					return {
						ok: true,
						message_id: created.message_id,
						room_id: roomId,
						intro_sent: introSent,
						next_step:
							"密室已创建。请立刻在本回合调用 send_secret_room_message 向该密室发送行动指令（发完密室指令后，如主群已有公告请直接调用 stay_silent 保持主群安静）！",
					};
				}
				if (name === "send_secret_room_message" && effectiveType === "group") {
					const roomId = String(args.room_id ?? "").trim();
					const content = String(args.content ?? "").trim();
					const sent = await this.sendSecretRoomMessage({
						conversationId,
						roomId,
						clientMsgId: prefixedId("agt_srm_msg"),
						senderId: agentId,
						content,
						hop: nextHop,
					});
					sentSecretRoomsThisTurn.add(roomId);
					return { ok: true, message_id: sent.message.message_id };
				}
				return { ok: false, error: "unsupported_tool" };
			},
		});
		const finalReply = reply || (endedHostingSummary ? endedHostingSummary : null);
		if (!finalReply) {
			if (
				startedHostingThisTurn &&
				createdDrawsThisTurn === 0 &&
				createdPollsThisTurn === 0 &&
				createdSecretRoomsThisTurn === 0
			) {
				await this.endHostSession(conversationId);
			}
			return;
		}

		// Hard privacy boundary: secret-room timeout reminders must NEVER leak into the main group chat.
		if (hostContext.secretRoomOnlyId) {
			if (!sentSecretRoomsThisTurn.has(hostContext.secretRoomOnlyId)) {
				await this.sendSecretRoomMessage({
					conversationId,
					roomId: hostContext.secretRoomOnlyId,
					clientMsgId: prefixedId("agt_srm_rem"),
					senderId: agentId,
					content: finalReply,
					hop: nextHop,
				}).catch((err) => {
					console.warn("secret_room_reminder_send_failed", {
						roomId: hostContext.secretRoomOnlyId,
						error: err instanceof Error ? err.message : String(err),
					});
				});
			}
			return;
		}

		const replyMeta: Record<string, unknown> = { agent_hop_count: nextHop };
		const mentionedIds: string[] = [];
		if (effectiveType === "group" && nextHop < 2) {
			// Resolve both human mentions (for APNs push reminders!) and other agent mentions
			const mentionedSet = new Set<string>(
				this.extractMentionedAgentIds(finalReply, undefined, agentRows, agentId),
			);
			const chunks = finalReply.toLowerCase().split(/(?:^|[^a-z0-9._-])@/iu).slice(1);
			if (chunks.length) {
				for (const m of contextMembers) {
					if (m.user_id === agentId || m.principal_type === "agent") continue;
					const n = m.display_name?.trim().toLowerCase();
					if (!n) continue;
					const endsAscii = /[a-z0-9_]$/i.test(n);
					if (
						chunks.some(
							(c) => c.startsWith(n) && (!endsAscii || !/^[a-z0-9_]/i.test(c.slice(n.length))),
						)
					) {
						mentionedSet.add(m.user_id);
					}
				}
			}
			if (mentionedSet.size > 0) {
				mentionedIds.push(...Array.from(mentionedSet));
				replyMeta.mentions = mentionedIds;
			}
		}

		await this.appendMessage({
			conversationId,
			clientMsgId: prefixedId("agt_msg"),
			senderId: agentId,
			senderType: "agent",
			type: "markdown",
			content: finalReply,
			metadataJson: JSON.stringify(replyMeta),
		});
	}

	private async maybeTriggerSecretRoomAgents(
		conversationId: string,
		room: SecretRoomRow,
		secretMsg: SecretRoomMessage,
		hop: number,
	): Promise<void> {
		if (hop >= 2 || Date.now() >= Number(room.expires_at)) return;
		const roomMemberIds = this.getSecretRoomMembers(String(room.room_id));
		if (roomMemberIds.length === 0) return;

		const { results: memberRows } = await this.env.DB.prepare(
			`SELECT u.user_id, u.display_name, u.principal_type, a.persona_key, a.system_prompt
			 FROM conversation_members m
			 JOIN users u ON u.user_id = m.user_id
			 LEFT JOIN agents a ON a.agent_id = u.user_id
			 WHERE m.conversation_id = ?`,
		)
			.bind(conversationId)
			.all<{
				user_id: string;
				display_name: string | null;
				principal_type: string;
				persona_key: string | null;
				system_prompt: string | null;
			}>();

		const roomMemberSet = new Set(roomMemberIds);
		const roomAgents = memberRows
			.filter((m) => roomMemberSet.has(m.user_id) && m.principal_type === "agent" && m.system_prompt)
			.map((m) => ({
				agent_id: m.user_id,
				name: m.display_name?.trim() || "Agent",
				persona_key: m.persona_key || "",
				system_prompt: m.system_prompt!,
			}));
		if (roomAgents.length === 0) return;

		const activeHost = this.getActiveHostRow();
		let targetIds = this.extractMentionedAgentIds(
			secretMsg.content,
			undefined,
			roomAgents,
			secretMsg.sender_id,
		)
			.filter((aid) => !(activeHost && String(activeHost.agent_id) === aid))
			.slice(0, 4);

		// When the active Game Dealer posts an instruction in a secret room without explicit @-mentions,
		// automatically wake the other Agents in that room (skip brief closing acknowledgements like "已记录").
		if (
			targetIds.length === 0 &&
			activeHost &&
			String(secretMsg.sender_id) === String(activeHost.agent_id)
		) {
			const trimmed = secretMsg.content.trim();
			const isClosingAck = /^(已记录|收到|好的|明白|了解|已确认|好人|狼人)[。！!~～.\s]*$/.test(trimmed);
			if (!isClosingAck) {
				targetIds = roomAgents
					.map((a) => a.agent_id)
					.filter((aid) => aid !== secretMsg.sender_id)
					.slice(0, 4);
			}
		}
		if (targetIds.length === 0) return;

		const nextHop = hop + 1;
		// Include all group members so player Agents inside a secret room know everyone in the game
		const contextMembers: ContextMember[] = memberRows.map((m) => ({
			user_id: m.user_id,
			display_name: m.display_name,
			principal_type: m.principal_type || "user",
		}));

		const mainRows = this.ctx.storage.sql
			.exec<MessageRow>(
				`SELECT seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at
				 FROM messages
				 ORDER BY seq DESC
				 LIMIT 25`,
			)
			.toArray();
		mainRows.reverse();

		const baseSeqOffset = (mainRows[mainRows.length - 1]?.seq ?? 0) + 100;

		// Run sequentially inside secret rooms so later teammates see earlier teammates' proposals and can unify targets immediately
		for (const agentId of targetIds) {
			if (Date.now() >= Number(room.expires_at)) break;
			const agent = roomAgents.find((a) => a.agent_id === agentId);
			if (!agent) continue;

			const msgRows = this.ctx.storage.sql
				.exec<SecretRoomMessageRow>(
					`SELECT seq, room_id, message_id, client_msg_id, sender_id, content, created_at
					 FROM secret_room_messages
					 WHERE room_id = ?
					 ORDER BY seq DESC
					 LIMIT 40`,
					room.room_id,
				)
				.toArray();
			msgRows.reverse();

			const asConversationMsgs: ConversationMessage[] = msgRows.map((r) => ({
				seq: baseSeqOffset + Number(r.seq),
				message_id: String(r.message_id),
				client_msg_id: String(r.client_msg_id),
				conversation_id: conversationId,
				sender_id: String(r.sender_id),
				sender_type: roomAgents.some((a) => a.agent_id === String(r.sender_id)) ? "agent" : "user",
				type: "text",
				content: String(r.content),
				created_at: Number(r.created_at),
			}));
			const triggerConvMsg = asConversationMsgs[asConversationMsgs.length - 1];
			if (!triggerConvMsg) continue;

			const isDealer = agent.persona_key === OFFICIAL_DEALER_PERSONA_KEY;
			const projectedMain = mainRows.map((r) => this.toMessage(r, conversationId, agentId));
			const llmMessages = buildAgentContext({
				agentId,
				agentName: agent.name,
				personaPrompt: agent.system_prompt,
				conversationType: "group",
				groupTitle: `神秘小群「${room.title}」`,
				members: contextMembers,
				candidates: [...projectedMain, ...asConversationMsgs],
				triggerMessage: triggerConvMsg,
				hop: nextHop,
				isDealer,
				hostContext: {
					isActiveHost: false,
					canStartHosting: false,
					eventNotice: `你当前在限时神秘小群「${room.title}」内，请直接给出明确行动决策（消息仅本小群成员可见）。如果队友已经在上方提出了目标，请优先响应并与队友迅速统一最终目标。`,
				},
			});
			try {
				const reply = await callAgentLLM(this.env, llmMessages, {
					model: resolveAgentModel(this.env, isDealer),
				});
				if (!reply || Date.now() >= Number(room.expires_at)) continue;
				await this.sendSecretRoomMessage({
					conversationId,
					roomId: String(room.room_id),
					clientMsgId: prefixedId("agt_srm_msg"),
					senderId: agentId,
					content: reply,
					hop: nextHop,
				});
			} catch (err) {
				console.error("secret_room_agent_turn_error", { roomId: room.room_id, agentId, err });
			}
		}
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
				 WHERE c.conversation_id=? AND c.type='dm_human' AND c.dm_key LIKE 'dm_human:%' AND COALESCE(f.status, '')<>'accepted'`,
		)
			.bind(conversationId)
			.first();
		if (denied) throw new Error("friend_required");
		const existing = this.ctx.storage.sql
			.exec<MessageRow>(
				`SELECT seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at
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
		const senderType = input.senderType ?? "user";

		const inserted = this.ctx.storage.sql
			.exec<MessageRow>(
				`INSERT INTO messages (message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, visible_to_json, created_at)
				 VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)
				 RETURNING seq, message_id, client_msg_id, sender_id, sender_type, type, content, metadata_json, created_at`,
				messageId,
				input.clientMsgId,
				input.senderId,
				senderType,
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
		this.ctx.waitUntil(
			(async () => {
				const triggeredHost = await this.maybeTriggerAgents(conversationId, message);
				await this.handleHostProgress(conversationId, "message", message.sender_id, undefined, {
					textPreview: message.content,
					alreadyTriggeredHost: triggeredHost,
				});
			})(),
		);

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
